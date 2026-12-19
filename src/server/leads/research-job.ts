import "server-only";
import { withSystem, type Queryable } from "@/server/db";
import { AppError } from "@/server/errors";
import { env } from "@/server/env";
import { assertWithinLimits, recordUsage } from "@/server/usage";
import { jobBlockCode, jobGate } from "@/server/automation/job-gate";
import { notifyOrgRoles } from "@/server/notifications";
import { buildRunInstructions, loadCompanyContext, loadConnection } from "@/server/workforce/service";
import {
  AgentRunNotReadyError,
  HermesError,
  assertNoToolRunScopeAvailable,
  startAgentRun,
  stopRun,
  streamRunEvents,
  type HermesConnection,
  type TokenUsage,
} from "@/server/integrations/hermes/client";
import {
  appendWorkEvent,
  finishWorkJob,
  getWorkJob,
  heartbeatWorkJob,
  lockActiveWorkJobLease,
  recordWorkProgress,
  recordWorkStage,
  type WorkJobRow,
} from "@/server/workforce/jobs";
import { targetingSchema, type Targeting } from "@/lib/leads-targeting";
import { workforceRoleShortName } from "@/lib/agents";
import { serverMarker } from "@/lib/evidence-class";
import {
  findLeadDuplicates,
  lockLeadIntake,
  normalizeDomain,
  normalizeScore,
  parseResearchOutput,
  progressForTool,
  qualifyCandidate,
  researchPrompt,
  stageForTool,
} from "@/server/leads/research-contract";
import {
  bindResearchOutputToSourceBundle,
  runApprovedResearchSources,
  type ResearchSourceBundle,
  type ResearchSourceRunnerDependencies,
} from "@/server/leads/research-source-runner";
import { getResearchSourceUsageForJob, hasApprovedDiscoverySource } from "@/server/leads/research-source-policy";

/**
 * The acquisition research handler.
 *
 * Real work only: every stage event is produced by a provider tool event or by server-side
 * qualification/duplicate work that actually ran. Counts are incremented from observed events and
 * persisted candidates. A failure, cancellation or missing capability is recorded as such; nothing
 * is inferred from the fact that a page is open or a timer elapsed.
 */

const STAGE_COPY: Record<string, string> = {
  searching: "Searching approved business sources…",
  reviewing: "Reviewing evidence from approved sources…",
  extracting: "Extracting prospect details from the collected evidence…",
  verifying: "Verifying information against the cited sources…",
  qualifying: "Qualifying candidates against your criteria…",
  checking_duplicates: "Checking candidate companies against existing CRM records…",
  preparing_results: "Research completed. Preparing results for review.",
};

interface ResearchSetup {
  requestId: string;
  sourcePlatform: "lead_hunter" | "growth_partner";
  conn: HermesConnection;
  instructions: string;
  configVersionId: string | null;
  memoryScope: string;
  input: string;
  targeting: Targeting;
  agentRunId: string;
  hermesRunId: string | null;
}

class ResearchBlocked extends Error {
  constructor(message: string, readonly code = "agent_unavailable") {
    super(message);
    this.name = "ResearchBlocked";
  }
}

async function checkResearchAutomation(db: Queryable, job: WorkJobRow) {
  const gate = await jobGate(db, { orgId: job.org_id, agentId: job.agent_instance_id });
  if (!gate.allowed) throw new ResearchBlocked(gate.detail, jobBlockCode(gate.reason));
}

function missingGrowthPartnerDiscoverySource() {
  return new ResearchBlocked(
    "No approved discovery source is enabled in AI Growth Partner settings. Enable and budget an approved source before running prospect research. No external source or AI research run was started.",
    "source_policy_required",
  );
}

const counter = (progress: Record<string, unknown>, key: string) => {
  const value = Number(progress[key]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
};

async function requestCancelled(jobId: string, orgId: string): Promise<boolean> {
  try {
    const { rows } = await withSystem((db) =>
      db.query<{ cancel_requested_at: Date | null }>("select cancel_requested_at from ai_work_jobs where id = $1 and org_id = $2", [jobId, orgId]),
    );
    return Boolean(rows[0]?.cancel_requested_at);
  } catch {
    return false;
  }
}

async function updateRequest(db: Queryable, orgId: string, requestId: string, status: string, failureReason: string | null, resultCount?: number) {
  await db.query(
    `update lead_research_requests
        set status = $3, failure_reason = $4, completed_at = case when $3 in ('completed','failed','cancelled') then now() else completed_at end
            ${resultCount === undefined ? "" : ", result_count = $5"}
      where id = $1 and org_id = $2`,
    resultCount === undefined ? [requestId, orgId, status, failureReason] : [requestId, orgId, status, failureReason, resultCount],
  );
}

/** Adds an application-generated result summary to the existing canonical partner thread only. */
async function appendGrowthPartnerResearchReport(
  db: Queryable,
  input: { orgId: string; agentId: string; jobId: string; conversationId: string | null; content: string },
) {
  const { rows } = await db.query<{ id: string }>(
    `select c.id
       from ai_growth_partners p
       join chat_conversations c on c.growth_partner_id = p.id and c.org_id = p.org_id
       join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id
      where p.org_id = $1 and p.runtime_agent_instance_id = $2
        and c.agent_instance_id = $2 and c.deleted_at is null and a.role_key = 'growth_partner'
        and ($3::uuid is null or c.id = $3::uuid)
      limit 1`,
    [input.orgId, input.agentId, input.conversationId],
  );
  const conversationId = rows[0]?.id;
  if (!conversationId) return;

  const clientMessageId = `research-report:${input.jobId}`;
  const existing = await db.query<{ id: string }>(
    "select id from chat_messages where org_id = $1 and conversation_id = $2 and client_message_id = $3 limit 1",
    [input.orgId, conversationId, clientMessageId],
  );
  if (existing.rows[0]) return;

  await db.query(
    `insert into chat_messages (conversation_id, org_id, role, content, status, work_job_id, client_message_id, evidence)
     values ($1, $2, 'notice', $3, 'complete', $4, $5, $6::jsonb)`,
    [conversationId, input.orgId, input.content, input.jobId, clientMessageId, JSON.stringify(serverMarker("record_retrieval", { kind: "work_job", id: input.jobId }))],
  );
  await db.query("update chat_conversations set last_message_at = now() where id = $1 and org_id = $2", [conversationId, input.orgId]);
}

async function updateAgentRun(
  db: Queryable,
  runId: string,
  status: "completed" | "failed" | "cancelled" | "timeout" | "interrupted",
  usage?: TokenUsage | null,
  errorCode?: string | null,
) {
  await db.query(
    `update agent_runs set status = $2, finished_at = now(),
            input_tokens = coalesce($3, input_tokens), output_tokens = coalesce($4, output_tokens),
            total_tokens = coalesce($5, total_tokens), error_code = coalesce($6, error_code)
      where id = $1 and status = 'running'`,
    [runId, status, usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.totalTokens ?? null, errorCode ?? null],
  );
}

async function markRequestFailed(
  job: WorkJobRow,
  workerId: string,
  input: {
    status: "failed" | "blocked" | "cancelled";
    code: string;
    message: string;
    requestId: string | null;
    agentRunId: string | null;
    agentRunStatus?: "completed" | "failed" | "cancelled" | "timeout" | "interrupted";
    degradeAgentDetail?: string;
    usage?: TokenUsage | null;
  },
) {
  await withSystem(async (db) => {
    if (!await lockActiveWorkJobLease(db, { jobId: job.id, orgId: job.org_id, workerId, allowCancelRequested: true })) return;
    const current = await getWorkJob(db, job.org_id, job.id);
    const effective = current?.status === "cancelled" || current?.cancel_requested_at ? "cancelled" : input.status;
    const stage = effective === "cancelled" ? "cancelled" : effective === "blocked" ? "blocked" : "failed";
    if (input.requestId) {
      await updateRequest(db, job.org_id, input.requestId, effective === "cancelled" ? "cancelled" : "failed", input.message);
    }
    if (input.agentRunId) {
      await updateAgentRun(db, input.agentRunId, input.agentRunStatus ?? (effective === "cancelled" ? "cancelled" : "failed"), input.usage, input.code);
    }
    if (input.degradeAgentDetail) {
      await db.query(
        "update agent_instances set status = 'offline', last_health_ok = false, last_health_detail = $2, last_health_check_at = now() where id = $1 and status in ('online', 'busy')",
        [job.agent_instance_id, input.degradeAgentDetail.slice(0, 500)],
      );
    }
    await finishWorkJob(db, {
      jobId: job.id,
      orgId: job.org_id,
      workerId,
      status: effective,
      stage,
      failureCode: input.code,
      failureMessage: input.message,
      event: {
        kind: effective === "cancelled" ? "notice" : "error",
        stage,
        message: input.message,
        data: { code: input.code },
      },
    });
  }).catch(() => undefined);
}

async function noteStage(job: WorkJobRow, workerId: string, stage: keyof typeof STAGE_COPY, progress?: Record<string, unknown>) {
  await withSystem((db) =>
    recordWorkStage(db, {
      jobId: job.id,
      orgId: job.org_id,
      workerId,
      stage: stage as never,
      message: STAGE_COPY[stage] ?? "Working…",
      progress,
    }),
  ).catch(async () => {
    if (await requestCancelled(job.id, job.org_id)) throw new Error("work_cancelled");
    throw new Error("work_lease_or_progress_write_failed");
  });
}

async function noteProgress(job: WorkJobRow, workerId: string, counters: Record<string, number>, stage?: string) {
  const message = [
    counters.searches ? `${counters.searches} search ${counters.searches === 1 ? "query" : "queries"} completed` : null,
    counters.pagesReviewed ? `${counters.pagesReviewed} source ${counters.pagesReviewed === 1 ? "page" : "pages"} reviewed` : null,
  ].filter(Boolean).join(" · ");
  if (!message) return;
  await withSystem((db) =>
    recordWorkProgress(db, {
      jobId: job.id,
      orgId: job.org_id,
      workerId,
      message,
      progress: counters,
      data: stage ? { stage } : undefined,
    }),
  ).catch(async () => {
    if (await requestCancelled(job.id, job.org_id)) throw new Error("work_cancelled");
    throw new Error("work_lease_or_progress_write_failed");
  });
}

export async function runLeadResearchJob(
  job: WorkJobRow,
  context: { workerId: string; controller: AbortController },
  dependencies: { researchSources?: ResearchSourceRunnerDependencies } = {},
): Promise<void> {
  const requestId = typeof job.input.requestId === "string" ? job.input.requestId : null;
  if (!requestId) {
    await markRequestFailed(job, context.workerId, {
      status: "blocked",
      code: "invalid_job",
      message: "This research job has no linked request, so it cannot run.",
      requestId: null,
      agentRunId: null,
    });
    return;
  }

  const employeeName = await withSystem(async (db) => {
    const { rows } = await db.query<{ role_key: string }>(
      "select role_key from agent_instances where id = $1 and org_id = $2",
      [job.agent_instance_id, job.org_id],
    );
    return rows[0]?.role_key === "growth_partner" ? workforceRoleShortName("growth_partner") : "Research runtime";
  });

  let setup: ResearchSetup & { runId: string };
  let agentRunId: string | null = null;
  try {
    setup = await withSystem(async (db) => {
      if (!await lockActiveWorkJobLease(db, { jobId: job.id, orgId: job.org_id, workerId: context.workerId })) {
        throw new Error("work_lease_lost");
      }
      const { rows } = await db.query<{
        prompt: string; criteria: unknown; campaign_type: "business" | "influencer"; status: string; work_job_id: string | null;
      }>(
        "select prompt, criteria, campaign_type, status, work_job_id from lead_research_requests where id = $1 and org_id = $2",
        [requestId, job.org_id],
      );
      const request = rows[0];
      if (!request) throw new AppError("not_found", "Research request not found.");
      if (request.work_job_id !== job.id) throw new AppError("conflict", "This research request is linked to a different work job.");
      // `waiting_for_agent` is included so a direct retry still reaches the shared run gate: the
      // gate itself refuses with the precise readiness reason and closes the stranded run row.
      if (!["queued", "waiting_for_agent", "running", "failed"].includes(request.status)) {
        throw new ResearchBlocked("This research request is no longer queued for work.");
      }
      const conn = await loadConnection(db, job.agent_instance_id);
      if (!conn) throw new ResearchBlocked(employeeName + " is not connected, so no research was started.");
      if (conn.roleKey === "growth_partner" && !await hasApprovedDiscoverySource(db, job.org_id)) throw missingGrowthPartnerDiscoverySource();
      const savedTargeting = targetingSchema.safeParse(request.criteria);
      const targeting = savedTargeting.success ? savedTargeting.data : targetingSchema.parse({});
      const brainQuery = [request.prompt, savedTargeting.success ? JSON.stringify(targeting) : ""].filter(Boolean).join("\n");
      const runInstructions = await buildRunInstructions(db, job.org_id, job.agent_instance_id, brainQuery);
      if (!runInstructions.versionId) throw new ResearchBlocked(employeeName + " has no applied configuration, so no research was started.");
      const company = await loadCompanyContext(db, job.org_id);
      // A client with no confirmed business facts must not inherit another tenant's profile. Stop
      // before the provider run and let the job record the exact clarification instead.
      if (company.orgKind === "client" && !company.description?.trim() && !company.services?.trim()) {
        throw new ResearchBlocked("This workspace has not confirmed its business description or products/services. Add them in Settings → Business profile, then run the research again. No profile was assumed.");
      }
      const input = researchPrompt(
        request.prompt,
        targeting,
        request.campaign_type,
        company,
      );
      // Another job can consume the last daily slot after enqueue. Serialize the check and
      // usage record for this workspace in the setup transaction, before discovery starts.
      await db.query("select pg_advisory_xact_lock(hashtextextended('lead-research-usage:' || $1::text, 0))", [job.org_id]);
      // A pause can land while waiting for the quota lock or between discovery and inference.
      await checkResearchAutomation(db, job);
      await assertWithinLimits(job.org_id, "lead_research", db);
      const idempotencyKey = `research:${requestId}:${job.id}:${job.attempts}`;
      const { rows: run } = await db.query<{ id: string }>(
        `insert into agent_runs (org_id, agent_instance_id, user_id, purpose, idempotency_key, status, config_version_id)
         values ($1, $2, $3, 'lead_research', $4, 'running', $5) returning id`,
        [job.org_id, job.agent_instance_id, job.requested_by, idempotencyKey, runInstructions.versionId],
      );
      await updateRequest(db, job.org_id, requestId, "running", null);
      await db.query("update lead_research_requests set agent_run_id = $3 where id = $1 and org_id = $2", [requestId, job.org_id, run[0].id]);
      await recordUsage(db, { orgId: job.org_id, userId: job.requested_by, agentId: job.agent_instance_id, kind: "lead_research" });
      await appendWorkEvent(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        kind: "notice",
        stage: "preparing",
        message: "Research started. " + employeeName + " is preparing the assignment.",
      });
      return {
        requestId,
        sourcePlatform: conn.roleKey === "growth_partner" ? "growth_partner" : "lead_hunter",
        conn,
        instructions: runInstructions.instructions,
        configVersionId: runInstructions.versionId,
        memoryScope: ["iaq", job.org_id, conn.roleKey].join(":"),
        input,
        targeting,
        runId: run[0].id,
        agentRunId: run[0].id,
        hermesRunId: null,
      };
    });
    agentRunId = setup.runId;
  } catch (err) {
    const blocked = err instanceof ResearchBlocked || (err instanceof AppError && err.code === "usage_limit") ? err : null;
    await markRequestFailed(job, context.workerId, {
      status: blocked ? "blocked" : "failed",
      code: blocked?.code ?? "setup_failed",
      message: blocked?.message ?? "The research could not be prepared. No provider run was started.",
      requestId,
      agentRunId,
      degradeAgentDetail: err instanceof HermesError && (err.kind === "unreachable" || err.kind === "auth_failed") ? err.message : undefined,
    });
    return;
  }

  let hermesRunId = "";
  let sourceBundle: ResearchSourceBundle | null = null;
  const counters = {
    searches: counter(job.progress, "searches"),
    pagesReviewed: counter(job.progress, "pagesReviewed"),
  };
  let leaseLost = false;
  let heartbeatInFlight: Promise<boolean> | null = null;
  const renewLease = async () => {
    const renewed = await withSystem((db) => heartbeatWorkJob(db, {
      jobId: job.id,
      workerId: context.workerId,
      leaseSeconds: 180,
    })).catch(() => false);
    if (renewed) return true;
    leaseLost = true;
    context.controller.abort();
    if (hermesRunId) await stopRun(setup.conn, hermesRunId).catch(() => undefined);
    return false;
  };
  if (!await renewLease()) {
    await withSystem((db) => updateAgentRun(db, setup.runId, "interrupted", null, "work_lease_lost")).catch(() => undefined);
    return;
  }
  const heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight || leaseLost) return;
    heartbeatInFlight = renewLease().finally(() => { heartbeatInFlight = null; });
  }, 20000);
  try {
    const collected = await runApprovedResearchSources({
      orgId: job.org_id,
      jobId: job.id,
      requestId,
      targeting: setup.targeting,
      workerId: context.workerId,
      beforeProviderRequest: async () => {
        await withSystem((db) => checkResearchAutomation(db, job));
        await assertNoToolRunScopeAvailable(setup.conn);
      },
      dependencies: dependencies.researchSources,
      onProgress: async (stage) => {
        await noteStage(job, context.workerId, stage, counters);
      },
    });
    if (collected) {
      sourceBundle = collected.bundle;
      setup.input = `${setup.input}\n\n${collected.promptContext}`;
      counters.searches += sourceBundle.discoveryRequests;
      counters.pagesReviewed += sourceBundle.pagesReviewed;
      await noteProgress(job, context.workerId, counters, "extracting");
    } else if (setup.sourcePlatform === "growth_partner") {
      // Recheck after collection so a concurrent source-policy disable cannot fall through to an
      // ordinary Hermes run with web tools available.
      throw missingGrowthPartnerDiscoverySource();
    }
    if (context.controller.signal.aborted || await requestCancelled(job.id, job.org_id)) throw new Error("work_cancelled");
    await withSystem((db) => checkResearchAutomation(db, job));
    const started = await startAgentRun(job.agent_instance_id, job.org_id, setup.conn, {
      input: setup.input,
      instructions: setup.instructions,
      idempotencyKey: `research:${requestId}:${job.id}:${job.attempts}`,
      // The work result belongs in the app's permanent thread. Source content stays out of native shared memory.
      memoryScope: sourceBundle ? undefined : setup.memoryScope,
    }, sourceBundle ? { toolScope: "no_tools" as const } : {});
    hermesRunId = started.runId;
    const runRegistered = !leaseLost && await withSystem(async (db) => {
      if (!await lockActiveWorkJobLease(db, { jobId: job.id, orgId: job.org_id, workerId: context.workerId })) return false;
      await db.query("update agent_runs set hermes_run_id = $2 where id = $1 and status = 'running'", [setup.runId, hermesRunId]);
      return true;
    });
    if (!runRegistered) {
      clearInterval(heartbeatTimer);
      if (heartbeatInFlight) await heartbeatInFlight;
      await stopRun(setup.conn, hermesRunId).catch(() => undefined);
      if (await requestCancelled(job.id, job.org_id)) {
        await markRequestFailed(job, context.workerId, {
          status: "cancelled",
          code: "cancelled",
          message: "The research was stopped. No further provider work was requested.",
          requestId,
          agentRunId: setup.runId,
          agentRunStatus: "cancelled",
        });
      } else {
        await withSystem((db) => updateAgentRun(db, setup.runId, "interrupted", null, "work_lease_lost")).catch(() => undefined);
      }
      return;
    }
  } catch (err) {
    clearInterval(heartbeatTimer);
    if (heartbeatInFlight) await heartbeatInFlight;
    if (leaseLost) {
      await withSystem((db) => updateAgentRun(db, setup.runId, "interrupted", null, "work_lease_lost")).catch(() => undefined);
      return;
    }
    if (context.controller.signal.aborted || await requestCancelled(job.id, job.org_id)) {
      await markRequestFailed(job, context.workerId, {
        status: "cancelled", code: "cancelled", requestId, agentRunId,
        message: "The research was stopped. No further provider work was requested.",
      });
      return;
    }
    const blocked = err instanceof ResearchBlocked || err instanceof AgentRunNotReadyError;
    const message = err instanceof ResearchBlocked
      ? err.message
      : err instanceof AppError
      ? `The approved research source could not be used: ${err.message} No alternate source was tried.`
      : err instanceof AgentRunNotReadyError
      ? err.message
      : err instanceof HermesError && (err.kind === "unreachable" || err.kind === "auth_failed")
        ? employeeName + "'s Hermes connection is unavailable, so no research was started."
        : "The research run could not be started. No provider run was accepted.";
    await markRequestFailed(job, context.workerId, {
      status: blocked ? "blocked" : "failed",
      code: err instanceof ResearchBlocked ? err.code : err instanceof AppError ? "source_failed" : err instanceof AgentRunNotReadyError ? "agent_not_ready" : "run_not_started",
      message,
      requestId,
      agentRunId,
      degradeAgentDetail: err instanceof HermesError && (err.kind === "unreachable" || err.kind === "auth_failed") ? err.message : undefined,
    });
    return;
  }

  let lastStage: string = job.stage ?? "preparing";
  let output = "";
  let streamed = "";
  let failure: string | null = null;
  let cancelled = false;
  let timedOut = false;
  let usage: TokenUsage | null = null;
  let approvalRequested = false;
  let sourcePolicyToolAttempt: string | null = null;
  let lastCancelCheck = 0;

  const timer = setTimeout(() => {
    timedOut = true;
    context.controller.abort();
  }, env().HERMES_RUN_TIMEOUT_MS);

  try {
    for await (const event of streamRunEvents(setup.conn, hermesRunId, context.controller.signal)) {
      if (event.type === "delta") {
        streamed += event.text;
      } else if (event.type === "tool_started" || event.type === "tool_completed") {
        if (sourceBundle && event.type === "tool_started" && /web[._-]?(search|extract)|browser|crawl|scrape/i.test(event.tool)) {
          sourcePolicyToolAttempt = event.tool;
          failure = "The research runtime requested a discovery tool outside the approved source bundle. The result was discarded.";
          await stopRun(setup.conn, hermesRunId).catch(() => undefined);
          context.controller.abort();
          break;
        }
        const phase = event.type === "tool_started" ? "started" : "completed";
        const stage = stageForTool(event.tool, phase);
        if (stage && stage !== lastStage) {
          lastStage = stage;
          await noteStage(job, context.workerId, stage as keyof typeof STAGE_COPY, counters);
        }
        const increment = progressForTool(event.tool, phase, event.type === "tool_completed" ? event.error : false);
        if (increment) {
          for (const [key, value] of Object.entries(increment)) counters[key as keyof typeof counters] += value;
          await noteProgress(job, context.workerId, counters, stage ?? undefined);
        }
      } else if (event.type === "approval_request") {
        // The research workflow has no human present to grant a shell approval. Stop rather than
        // auto-approving; the tool inventory should never expose an approval-gated tool anyway.
        approvalRequested = true;
        await stopRun(setup.conn, hermesRunId).catch(() => undefined);
        break;
      } else if (event.type === "completed") {
        output = event.output ?? streamed;
        usage = event.usage;
        break;
      } else if (event.type === "failed" || event.type === "interrupted") {
        failure = employeeName + " couldn't complete this research.";
        usage = "usage" in event ? event.usage ?? null : null;
        break;
      } else if (event.type === "cancelled") {
        failure = "The research was stopped.";
        break;
      }

      const now = Date.now();
      if (now - lastCancelCheck > 1500) {
        lastCancelCheck = now;
        if (await requestCancelled(job.id, job.org_id)) {
          cancelled = true;
          await stopRun(setup.conn, hermesRunId).catch(() => undefined);
          context.controller.abort();
          break;
        }
      }
    }
  } catch (err) {
    if (cancelled || await requestCancelled(job.id, job.org_id)) cancelled = true;
    else if (leaseLost || (err instanceof Error && err.message === "work_lease_lost")) {
      await stopRun(setup.conn, hermesRunId).catch(() => undefined);
      context.controller.abort();
      failure = "The research worker lost its lease. The run was stopped before it could save a result.";
    }
    else failure = timedOut
      ? "The research took longer than the allowed run time and was stopped."
      : "The connection to " + employeeName + " dropped before the research finished.";
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeatTimer);
  }

  if (heartbeatInFlight) await heartbeatInFlight;
  if (leaseLost) {
    await withSystem((db) => updateAgentRun(db, setup.runId, "interrupted", usage, "work_lease_lost")).catch(() => undefined);
    return;
  }
  if (cancelled) {
    await markRequestFailed(job, context.workerId, {
      status: "cancelled",
      code: "cancelled",
      message: "The research was stopped. No further provider work was requested.",
      requestId,
      agentRunId: setup.runId,
      usage,
    });
    return;
  }
  if (approvalRequested) {
    await markRequestFailed(job, context.workerId, {
      status: "blocked",
      code: "approval_required",
      message: employeeName + " requested a tool approval that this research workflow cannot grant. No action was taken.",
      requestId,
      agentRunId: setup.runId,
      usage,
    });
    return;
  }
  if (failure || !output) {
    const message = timedOut
      ? "The research took longer than the allowed run time and was stopped."
      : failure ?? "The research ended without a result.";
    await markRequestFailed(job, context.workerId, {
      status: "failed",
      message,
      requestId,
      agentRunId: setup.runId,
      agentRunStatus: timedOut ? "timeout" : "failed",
      code: sourcePolicyToolAttempt ? "source_policy_violation" : timedOut ? "timeout" : "run_failed",
      usage,
    });
    return;
  }

  const parsed = parseResearchOutput(output);
  if (parsed.error) {
    await markRequestFailed(job, context.workerId, {
      status: "failed",
      code: "invalid_output",
      message: parsed.error,
      requestId,
      agentRunId: setup.runId,
      agentRunStatus: "completed",
      usage,
    });
    return;
  }
  if (sourceBundle) {
    const sourceBound = bindResearchOutputToSourceBundle(parsed.leads, sourceBundle);
    parsed.leads = sourceBound.leads;
    parsed.rejected += sourceBound.rejected;
  }

  try {
    await withSystem(async (db) => {
      if (!await lockActiveWorkJobLease(db, { jobId: job.id, orgId: job.org_id, workerId: context.workerId })) {
        throw new Error("work_lease_lost");
      }
      await updateAgentRun(db, setup.runId, "completed", usage);
      await recordWorkStage(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        stage: "qualifying",
        message: STAGE_COPY.qualifying,
        progress: counters,
      });

      await recordWorkStage(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        stage: "checking_duplicates",
        message: STAGE_COPY.checking_duplicates,
        progress: { ...counters, candidates: parsed.leads.length },
      });
      await lockLeadIntake(db, job.org_id);
      const leadIds: string[] = [];
      let evidenceBacked = 0;
      let needsEvidence = 0;
      let duplicates = 0;
      let disqualified = 0;
      const countOutcome = (state: ReturnType<typeof qualifyCandidate>["state"]) => {
        if (state === "evidence_backed") evidenceBacked += 1;
        else if (state === "needs_evidence") needsEvidence += 1;
        else if (state === "disqualified") disqualified += 1;
        else duplicates += 1;
      };
      for (const lead of parsed.leads) {
        const duplicate = await findLeadDuplicates(db, job.org_id, lead);
        const qualification = qualifyCandidate(lead, duplicate);
        const domain = normalizeDomain(lead.website);
        const normalizedScore = normalizeScore(lead.score, lead.evidence.length);
        const breakdown = qualification.state === "disqualified"
          ? { service_fit: 0, problem_evidence: 0, buying_intent: 0, market_fit: 0, source_quality: 0 }
          : normalizedScore.breakdown;
        const total = qualification.state === "disqualified" ? 0 : normalizedScore.total;
        const recordedAt = new Date().toISOString();
        const signalRecords = lead.signal_records.map((signal) => ({ ...signal, recorded_at: recordedAt }));
        // A retry after a crash must not create a second lead for a candidate this request already
        // persisted. Reuse the existing row and keep the same evidence/count semantics.
        const existingLead = await db.query<{ id: string }>(
          `select id from leads
            where org_id = $1 and research_request_id = $2 and lower(business_name) = lower($3)
              and coalesce(domain, '') = coalesce($4, '')
            limit 1`,
          [job.org_id, requestId, lead.business_name, domain],
        );
        if (existingLead.rows[0]) {
          leadIds.push(existingLead.rows[0].id);
          countOutcome(qualification.state);
          continue;
        }
        const { rows } = await db.query<{ id: string }>(
          `insert into leads (org_id, research_request_id, business_name, website, domain, industry, location, source_platform,
             evidence, score, score_breakdown, qualification_summary, buying_signals, duplicate_status, duplicate_matches, public_contact,
             signal_records, qualification_state, qualification_reasons, recommended_next_action)
           values ($1, $2, $3, $4, $5, $6, $7, $16, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb,
                   $17::jsonb, $18, $19, $20)
           returning id`,
          [
            job.org_id,
            requestId,
            lead.business_name,
            lead.website ?? null,
            domain,
            lead.industry ?? null,
            lead.location ?? null,
            JSON.stringify(lead.evidence),
            total,
            JSON.stringify(breakdown),
            lead.qualification_summary ?? null,
            lead.buying_signals,
            duplicate.status,
            JSON.stringify(duplicate.matches),
            JSON.stringify(lead.public_contact ?? {}),
            sourceBundle ? (sourceBundle.synthetic ? "synthetic_fixture" : "approved_source") : setup.sourcePlatform,
            JSON.stringify(signalRecords),
            qualification.state,
            qualification.reasons,
            qualification.recommended_next_action,
          ],
        );
        leadIds.push(rows[0].id);
        countOutcome(qualification.state);
      }

      const outcomeSummary = `${evidenceBacked} evidence-backed, ${disqualified} disqualified, ${duplicates} duplicate${duplicates === 1 ? "" : "s"}, and ${needsEvidence} needing more evidence`;
      const sourceUsage = sourceBundle
        ? await getResearchSourceUsageForJob(db, job.org_id, job.id)
        : [];
      const sourceReport = sourceBundle
        ? ` Sources: ${sourceBundle.sourceNames.join(" and ")} (${sourceBundle.requests} request${sourceBundle.requests === 1 ? "" : "s"}, $${sourceBundle.providerFeeUsd.toFixed(2)} provider spend).`
        : "";
      const sourceWarningReport = sourceBundle?.warnings.length
        ? ` Source limitations: ${sourceBundle.warnings.join(" ")}`
        : "";

      const rejectedNote = parsed.rejected
        ? `${parsed.rejected} result(s) were discarded because they didn't meet the evidence format.`
        : null;
      await recordWorkProgress(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        message: `${parsed.leads.length} candidate${parsed.leads.length === 1 ? "" : "s"} extracted: ${outcomeSummary}.`,
        progress: { candidates: parsed.leads.length, evidenceBacked, needsEvidence, duplicates, disqualified, rejected: parsed.rejected, ...counters },
      });
      await recordWorkStage(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        stage: "preparing_results",
        message: STAGE_COPY.preparing_results,
      });
      const finished = await finishWorkJob(db, {
        jobId: job.id,
        orgId: job.org_id,
        workerId: context.workerId,
        status: "completed",
        stage: "completed",
        resultCount: leadIds.length,
        resultSummary: leadIds.length
          ? `Research completed. ${leadIds.length} candidate records saved: ${outcomeSummary}.`
          : "Research completed without evidence-backed candidates. No leads were invented to fill the request.",
        result: {
          requestId,
          leadIds,
          evidenceBacked,
          needsEvidence,
          duplicates,
          disqualified,
          rejected: parsed.rejected,
          searches: counters.searches,
          pagesReviewed: counters.pagesReviewed,
          sourceUsage,
          sourceTransport: sourceBundle ? (sourceBundle.synthetic ? "synthetic_fixture" : "approved_source") : null,
          sourceWarnings: sourceBundle?.warnings ?? [],
          limitation: leadIds.length < parsed.leads.length ? "Some candidates were flagged as duplicates or lacked evidence." : null,
        },
        event: {
          kind: "notice",
          stage: "completed",
          message: leadIds.length
            ? `Research completed: ${leadIds.length} lead${leadIds.length === 1 ? "" : "s"} prepared for human review.`
            : "Research completed without candidates that met the evidence requirements.",
          data: { leadIds },
        },
      });
      // If a cancellation won the race, do not persist a "completed" request or any success claim.
      if (!finished) throw new Error("work_finished_elsewhere");
      if (setup.sourcePlatform === "growth_partner") {
        await appendGrowthPartnerResearchReport(db, {
          orgId: job.org_id,
          agentId: job.agent_instance_id,
          jobId: job.id,
          conversationId: job.conversation_id,
          content: `Research finished. ${leadIds.length} candidate records were saved: ${outcomeSummary}.${sourceReport}${sourceWarningReport} No outreach was sent.`,
        });
      }
      await updateRequest(db, job.org_id, requestId, "completed", rejectedNote, leadIds.length);
      if (leadIds.length) {
        await notifyOrgRoles(db, job.org_id, ["owner", "admin"], {
          kind: "lead_awaiting_approval",
          severity: "info",
          title: `${leadIds.length} researched lead${leadIds.length === 1 ? "" : "s"} ready for review`,
          link: "/leads?tab=review",
        });
      }
    });
  } catch (err) {
    console.error(`[iacquire] research persistence failed: ${err instanceof Error ? err.name : "unknown"}`);
    await markRequestFailed(job, context.workerId, {
      status: "failed",
      code: "persistence_failed",
      message: "The research finished but its results could not be saved, so no success was claimed.",
      requestId,
      agentRunId: setup.runId,
      usage,
    });
  }
}

/** Exposed for the worker's capability registry and unit tests. */
export const LEAD_RESEARCH_CAPABILITY = "lead_research";
