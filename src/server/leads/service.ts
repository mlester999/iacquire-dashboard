import "server-only";
import crypto from "node:crypto";
import { isIP } from "node:net";
import { withSystem, withUser, type Queryable } from "@/server/db";
import { AppError } from "@/server/errors";
import { recordAudit } from "@/server/audit";
import { consumeRateLimit, RATE_LIMITS } from "@/server/security/rate-limit";
import { assertWithinLimits } from "@/server/usage";
import { assertJobAllowed, jobGate } from "@/server/automation/job-gate";
import { createApproval } from "@/server/approvals/service";
import { appendWorkEvent, createWorkJob, getWorkJob, retryWorkJob, workJobStageLabel } from "@/server/workforce/jobs";
import { runWorkJob } from "@/server/workforce/work-runner";
import { kickWorkJob } from "@/server/workforce/work-kick";
import { canChat, isWorkforceRoleKey, type AgentStatus, type WorkforceRoleKey, workforceRoleShortName } from "@/lib/agents";
import { TARGETING_CHANGED, targetingSchema, type Targeting } from "@/lib/leads-targeting";
import { LEAD_EXPORT_LIMIT, LEAD_IMPORT_LIMIT, LEAD_PAGE_SIZE, LEAD_REVIEW_LIMIT, type LeadCounts, type LeadStatus, type LeadView } from "@/lib/lead-view";
import { isResearchSourceKey } from "@/lib/lead-research-sources";
import { roleMayUseCapability } from "@/lib/workforce-capabilities";
import { findLeadDuplicates, lockLeadIntake, normalizeDomain, sanitizeQualificationSummary, type LeadSignalRecord, type LeadSourceEvidence } from "@/server/leads/research-contract";
import { parsePublicUrl } from "@/server/onboarding/website";
import type { OrgContext } from "@/server/tenancy/context";
import { resolveActorAgent } from "@/server/workforce/partner-runtime";
import { getGrowthPartnerAvailability } from "@/server/workforce/service";

export { targetingSchema };
export type { Targeting };
export { normalizeScore, normalizeDomain, parseResearchOutput, SCORE_MAX } from "@/server/leads/research-contract";

export async function getTargeting(ctx: OrgContext): Promise<Targeting> {
  return withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<{ criteria: unknown }>("select criteria from lead_targeting_profiles where org_id = $1", [ctx.org.orgId]);
    const parsed = targetingSchema.safeParse(rows[0]?.criteria ?? {});
    return parsed.success ? parsed.data : targetingSchema.parse({});
  });
}

/** The targeting keys whose value differs, each with its value before and after. Business descriptions only (industries, regions, keywords); the audit bounds their length and count. */
function targetingChanges(before: Targeting, after: Targeting): Record<string, { before: unknown; after: unknown }> {
  const out: Record<string, { before: unknown; after: unknown }> = {};
  for (const key of Object.keys(after) as Array<keyof Targeting>) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) out[key] = { before: before[key], after: after[key] };
  }
  return out;
}

export async function saveTargeting(ctx: OrgContext, input: unknown, displayed?: Targeting) {
  if (!ctx.can("leads.research")) throw new AppError("forbidden", "Only owners and admins can change targeting rules.");
  const draft = targetingSchema.safeParse(input);
  if (!draft.success) throw new AppError("invalid_input", "Check the number and length of your targeting rules, then try again.");
  const data = draft.data;
  const expected = displayed === undefined ? undefined : targetingSchema.safeParse(displayed);
  if (expected && !expected.success) throw new AppError("conflict", TARGETING_CHANGED);
  // Trusted code after the permission check above (every query names the workspace): the audit row needs the system role, and it commits with the change.
  await withSystem(async (db) => {
    const prior = await db.query<{ criteria: unknown }>("select criteria from lead_targeting_profiles where org_id = $1 for update", [ctx.org.orgId]);
    const parsed = prior.rows[0] ? targetingSchema.safeParse(prior.rows[0].criteria ?? {}) : null;
    if (parsed && !parsed.success && expected) throw new AppError("conflict", TARGETING_CHANGED);
    const before = parsed?.success ? parsed.data : targetingSchema.parse({});
    const changes = targetingChanges(before, data);
    // Saving the same rules again changes nothing: no write and nothing in the trail.
    if (prior.rows[0] && parsed?.success && !Object.keys(changes).length) return;
    if (expected?.success && Object.keys(targetingChanges(before, expected.data)).length) throw new AppError("conflict", TARGETING_CHANGED);
    // FOR UPDATE cannot lock a missing row. The unique workspace key serializes
    // first saves, including an onboarding draft that arrives between reads.
    const write = await db.query(
      prior.rows[0]
        ? "update lead_targeting_profiles set criteria = $2, updated_by = $3, updated_at = now() where org_id = $1"
        : "insert into lead_targeting_profiles (org_id, criteria, updated_by) values ($1, $2, $3) on conflict (org_id) do nothing",
      [ctx.org.orgId, JSON.stringify(data), ctx.user.id],
    );
    if (write.rowCount !== 1) throw new AppError("conflict", TARGETING_CHANGED);
    // The previous rules are kept (bounded) so the change can be undone by hand; no contact details live in targeting.
    await recordAudit({
      orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: "leads.targeting_saved", targetType: "lead_targeting_profile", result: "success",
      metadata: { first: !prior.rows[0], changedKeys: Object.keys(changes), changed: changes },
    }, db);
  });
  return data;
}

// ---------------------------------------------------------------------------
// Requests and jobs
// ---------------------------------------------------------------------------

async function researchAgent(db: Queryable, orgId: string, role: WorkforceRoleKey) {
  const { rows } = await db.query<{ id: string; status: AgentStatus; enabled: boolean }>(
    "select id, status, enabled from agent_instances where org_id = $1 and role_key = $2",
    [orgId, role],
  );
  return rows[0] ?? null;
}

async function growthPartnerConversationId(db: Queryable, orgId: string, agentId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `select c.id
       from ai_growth_partners p
       join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id and a.role_key = 'growth_partner'
       join chat_conversations c on c.growth_partner_id = p.id and c.agent_instance_id = a.id and c.org_id = p.org_id and c.deleted_at is null
      where p.org_id = $1 and p.runtime_agent_instance_id = $2
      limit 2`,
    [orgId, agentId],
  );
  if (rows.length > 1) throw new AppError("conflict", "This workspace has more than one active Growth Partner conversation. Research was not started.");
  return rows[0]?.id ?? null;
}

/**
 * Creates the research request and its durable work job. The job is the unit of execution and
 * evidence; the request keeps the existing review-queue contract. If the selected runtime is not ready,
 * the request is saved honestly as `waiting_for_agent` and no job pretends to run.
 */
export async function createResearchRequest(
  ctx: OrgContext,
  input: { prompt: string; campaignType: "business" | "influencer" },
  options: { conversationId?: string | null; deferKick?: boolean; agentRole?: WorkforceRoleKey; portalIntent?: "save" | "run" } = {},
) {
  if (!ctx.can("leads.research")) throw new AppError("forbidden", "Only owners and admins can request lead research.");
  if (options.portalIntent === "run" && !ctx.can("agents.use")) throw new AppError("forbidden", "You don't have access to run AI research.");
  const selection = await withSystem(async (db) => {
    const resolved = options.agentRole ? null : await resolveActorAgent(db, ctx.org.orgId, "lead_hunter");
    const role = options.agentRole ?? (resolved?.viaPartner ? resolved.roleKey : "lead_hunter");
    return { role, agent: await researchAgent(db, ctx.org.orgId, role) };
  });
  const agentRole = selection.role;
  // The reviewed capability allowlist is the same one the generic dispatcher and work board use.
  if (!roleMayUseCapability(agentRole, "lead_research")) {
    throw new AppError("forbidden", "Lead research is unavailable under this workspace’s capability settings.");
  }
  const prompt = input.prompt.trim();
  if (prompt.length < 3 || prompt.length > 1000) throw new AppError("invalid_input", "Describe who you'd like to find in up to 1,000 characters.");
  // Saving a request still creates a request and audit record while the runtime is unavailable.
  const limit = await consumeRateLimit(RATE_LIMITS.researchByOrg, ctx.org.orgId);
  if (!limit.allowed) throw new AppError("rate_limited", "Too many research requests this hour.");
  const targeting = await getTargeting(ctx);
  const agent = selection.agent;
  const partnerConversationId = agent && agentRole === "growth_partner"
    ? await withSystem((db) => growthPartnerConversationId(db, ctx.org.orgId, agent.id))
    : null;
  if (agentRole === "growth_partner" && options.conversationId && options.conversationId !== partnerConversationId) {
    throw new AppError("forbidden", "Research must stay in this workspace's permanent AI Growth Partner conversation.");
  }
  const hasRequiredConversation = agentRole !== "growth_partner" || Boolean(partnerConversationId);
  const connected = Boolean(agent?.enabled && canChat(agent.status) && hasRequiredConversation);
  // Pauses and unavailable employees keep the request honestly waiting; nothing starts in that state.
  const gate = connected && agent
    ? await withSystem((db) => jobGate(db, { orgId: ctx.org.orgId, agentId: agent.id }))
    : null;
  // A save is never an authorization to run, even if setup finished after the page loaded.
  // Internal callers keep their existing runtime-specific gates. The portal only offers the bound Partner.
  const ready = connected && gate?.allowed === true && (options.portalIntent === undefined
    || (options.portalIntent === "run" && agentRole === "growth_partner" && (await getGrowthPartnerAvailability(ctx, "lead_research")).ready));
  const waitingReason = options.portalIntent === "save"
    ? "Saved without starting research. Choose Run now when you're ready."
    : agentRole === "growth_partner" && !partnerConversationId
    ? "The permanent AI Growth Partner conversation is not available yet, so no research has run."
    : gate && !gate.allowed
    ? gate.detail
    : options.portalIntent === "run"
    ? "AI Growth Partner is not ready for research. Check setup and allowed actions before trying again."
    : workforceRoleShortName(agentRole) + " isn't connected yet, so no research has run.";
  if (ready) await assertWithinLimits(ctx.org.orgId, "lead_research");

  const created = await withSystem(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into lead_research_requests (org_id, requested_by, prompt, campaign_type, criteria, status, failure_reason, agent_role)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [
        ctx.org.orgId, ctx.user.id, prompt, input.campaignType, JSON.stringify(targeting),
        ready ? "queued" : "waiting_for_agent",
        ready ? null : waitingReason,
        agentRole,
      ],
    );
    const requestId = rows[0].id;
    let jobId: string | null = null;
    if (ready && agent) {
      const job = await createWorkJob(db, {
        orgId: ctx.org.orgId,
        agentId: agent.id,
        requestedBy: ctx.user.id,
        capability: "lead_research",
        title: prompt.replace(/\s+/g, " ").slice(0, 200),
        idempotencyKey: `lead-research:${requestId}`,
        input: { requestId, prompt, campaignType: input.campaignType, criteria: targeting, origin: options.conversationId ? "chat" : "leads" },
        conversationId: agentRole === "growth_partner" ? partnerConversationId : options.conversationId ?? null,
      });
      jobId = job.id;
      await db.query("update lead_research_requests set work_job_id = $3 where id = $1 and org_id = $2", [requestId, ctx.org.orgId, job.id]);
    }
    await recordAudit({ orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: "leads.research_requested", targetType: "lead_research_request", targetId: requestId, result: "success", metadata: { ready, jobId, agentRole } }, db);
    return { requestId, jobId };
  });
  if (ready && created.jobId && !options.deferKick) kickWorkJob(created.jobId);
  return { requestId: created.requestId, jobId: created.jobId, status: ready ? "queued" : "waiting_for_agent" };
}

/** Re-runs a saved research request after its assigned runtime becomes available. Never automatic. */
export async function retryResearchRequest(ctx: OrgContext, requestId: string, options: { fromPortal?: boolean } = {}) {
  if (!ctx.can("leads.research")) throw new AppError("forbidden", "Only owners and admins can run lead research.");
  if (options.fromPortal && !ctx.can("agents.use")) throw new AppError("forbidden", "You don't have access to run AI research.");
  const selection = await withSystem(async (db) => {
    const roleRow = (await db.query<{ agent_role: string }>(
      "select agent_role from lead_research_requests where id = $1 and org_id = $2",
      [requestId, ctx.org.orgId],
    )).rows[0] ?? null;
    if (!roleRow || !isWorkforceRoleKey(roleRow.agent_role) || !roleMayUseCapability(roleRow.agent_role, "lead_research")) {
      return { role: null, agent: null };
    }
    const storedRole = roleRow.agent_role;
    const storedAgent = await researchAgent(db, ctx.org.orgId, storedRole);
    if (storedAgent) return { role: storedRole, agent: storedAgent };

    // Older Partner-only requests were saved with the default legacy role and no job. Recover that
    // saved request through the bound runtime; a bound but unavailable Partner still wins over any
    // legacy fallback by design.
    const resolved = await resolveActorAgent(db, ctx.org.orgId, "lead_hunter");
    if (!resolved?.viaPartner) return { role: storedRole, agent: null };
    return {
      role: resolved.roleKey,
      agent: { id: resolved.agentId, status: resolved.status as AgentStatus, enabled: resolved.enabled },
    };
  });
  if (!selection.role) {
    throw new AppError("not_found", "Research request not found.");
  }
  const agentRole = selection.role;
  const agent = selection.agent;
  if (options.fromPortal && agentRole !== "growth_partner") {
    throw new AppError("conflict", "This request belongs to a previous profile. Create a new request to use AI Growth Partner.");
  }
  if (options.fromPortal && !(await getGrowthPartnerAvailability(ctx, "lead_research")).ready) {
    throw new AppError("agent_unavailable", "AI Growth Partner is not ready for research. Check setup and allowed actions before trying again.");
  }
  if (!agent?.enabled || !canChat(agent.status)) throw new AppError("agent_unavailable", workforceRoleShortName(agentRole) + " isn't connected yet.");
  const partnerConversationId = agentRole === "growth_partner"
    ? await withSystem((db) => growthPartnerConversationId(db, ctx.org.orgId, agent.id))
    : null;
  if (agentRole === "growth_partner" && !partnerConversationId) {
    throw new AppError("conflict", "Set up the permanent AI Growth Partner conversation before retrying this research.");
  }
  await withSystem((db) => assertJobAllowed(db, { orgId: ctx.org.orgId, agentId: agent.id }));
  await assertWithinLimits(ctx.org.orgId, "lead_research");
  const jobId = await withSystem(async (db) => {
    const { rows } = await db.query<{ status: string; work_job_id: string | null; prompt: string; campaign_type: "business" | "influencer"; criteria: unknown }>(
      "select status, work_job_id, prompt, campaign_type, criteria from lead_research_requests where id = $1 and org_id = $2",
      [requestId, ctx.org.orgId],
    );
    const request = rows[0];
    if (!request) throw new AppError("not_found", "Request not found.");
    if (!["waiting_for_agent", "failed", "cancelled"].includes(request.status)) throw new AppError("conflict", "This request is already running or finished.");
    if (request.work_job_id) {
      // The Work Board and worker lock the job before touching its linked research request.
      const job = await db.query(
        "select id from ai_work_jobs where id = $1 and org_id = $2 and capability = 'lead_research' for update",
        [request.work_job_id, ctx.org.orgId],
      );
      if (!job.rows.length) throw new AppError("conflict", "The associated work job is no longer eligible to retry.");
    }
    const { rows: updated } = await db.query(
      `update lead_research_requests set status = 'queued', agent_role = $3, failure_reason = null, completed_at = null
        where id = $1 and org_id = $2 and work_job_id is not distinct from $4::uuid
          and status in ('waiting_for_agent', 'failed', 'cancelled') returning id`,
      [requestId, ctx.org.orgId, agentRole, request.work_job_id],
    );
    if (!updated.length) throw new AppError("conflict", "This request is already running or finished.");
    if (request.work_job_id) {
      const retried = await retryWorkJob(db, { jobId: request.work_job_id, orgId: ctx.org.orgId });
      if (!retried) throw new AppError("conflict", "The associated work job is no longer eligible to retry.");
      if (agentRole === "growth_partner") {
        const bound = await db.query(
          `update ai_work_jobs set conversation_id = $3
            where id = $1 and org_id = $2 and agent_instance_id = $4 and capability = 'lead_research'
            returning id`,
          [request.work_job_id, ctx.org.orgId, partnerConversationId, agent.id],
        );
        if (!bound.rows.length) throw new AppError("conflict", "The associated research job no longer belongs to this Growth Partner.");
      }
      return request.work_job_id;
    }
    const job = await createWorkJob(db, {
      orgId: ctx.org.orgId,
      agentId: agent.id,
      requestedBy: ctx.user.id,
      capability: "lead_research",
      title: request.prompt.replace(/\s+/g, " ").slice(0, 200),
      idempotencyKey: `lead-research:${requestId}`,
      input: { requestId, prompt: request.prompt, campaignType: request.campaign_type, criteria: request.criteria },
      conversationId: agentRole === "growth_partner" ? partnerConversationId : null,
    });
    await db.query("update lead_research_requests set work_job_id = $3 where id = $1 and org_id = $2", [requestId, ctx.org.orgId, job.id]);
    return job.id;
  });
  kickWorkJob(jobId);
}

/** Compatibility entry point for tests and existing callers: runs the request's durable job. */
export async function runResearch(orgId: string, requestId: string, agentId: string, userId: string) {
  const jobId = await withSystem(async (db) => {
    const { rows } = await db.query<{ work_job_id: string | null; prompt: string; campaign_type: "business" | "influencer"; criteria: unknown }>(
      "select work_job_id, prompt, campaign_type, criteria from lead_research_requests where id = $1 and org_id = $2",
      [requestId, orgId],
    );
    const request = rows[0];
    if (!request) throw new AppError("not_found", "Request not found.");
    if (request.work_job_id) {
      const job = await getWorkJob(db, orgId, request.work_job_id);
      if (job && ["failed", "blocked", "cancelled"].includes(job.status)) await retryWorkJob(db, { jobId: job.id, orgId });
      return request.work_job_id;
    }
    const job = await createWorkJob(db, {
      orgId,
      agentId,
      requestedBy: userId,
      capability: "lead_research",
      title: request.prompt.replace(/\s+/g, " ").slice(0, 200),
      idempotencyKey: `lead-research:${requestId}`,
      input: { requestId, prompt: request.prompt, campaignType: request.campaign_type, criteria: request.criteria },
    });
    await db.query("update lead_research_requests set work_job_id = $3 where id = $1 and org_id = $2", [requestId, orgId, job.id]);
    return job.id;
  });
  await runWorkJob(jobId);
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

export interface LeadRow {
  id: string;
  business_name: string;
  website: string | null;
  domain: string | null;
  industry: string | null;
  location: string | null;
  source_platform?: string;
  score: number | null;
  score_breakdown: Record<string, number>;
  qualification_summary: string | null;
  qualification_state: "evidence_backed" | "needs_evidence" | "duplicate" | "possible_duplicate" | "disqualified";
  qualification_reasons: string[];
  recommended_next_action: string;
  buying_signals: string[];
  signal_records: LeadSignalRecord[];
  evidence: LeadSourceEvidence[];
  duplicate_status: string;
  duplicate_matches: Array<{ kind: "lead" | "crm_company"; id: string; label: string; domain: string | null }>;
  public_contact: { name?: string | null; role?: string | null; email?: string | null; phone?: string | null; source_url?: string | null } | null;
  review_status: "pending" | "approved" | "rejected";
  crm_sync_status: string;
  crm_company_id?: string | null;
  created_at: Date;
}

type StoredLeadRow = Omit<LeadRow, "qualification_state" | "qualification_reasons" | "recommended_next_action" | "evidence"> & {
  qualification_state: LeadRow["qualification_state"] | null;
  qualification_reasons: string[] | null;
  recommended_next_action: string | null;
  evidence: unknown;
};

function readLeadEvidence(value: unknown, sourcePlatform: string | undefined): LeadSourceEvidence | null {
  if (value === null || typeof value !== "object" || !("url" in value) || typeof value.url !== "string" || !value.url.trim()) return null;
  const origin = "source" in value ? value.source : null;
  const approvedDiscovery = sourcePlatform === "approved_source" || sourcePlatform === "synthetic_fixture";
  const directoryEvidence = origin === "fsa_directory" && approvedDiscovery
    && /^https:\/\/ratings\.food\.gov\.uk\/business\/[1-9][0-9]*$/.test(value.url);
  const reviewerEvidence = origin === "reviewer_company_website" && approvedDiscovery;
  const source: LeadSourceEvidence["source"] =
    origin === "openstreetmap" || origin === "company_website" || directoryEvidence || reviewerEvidence || (origin === "tenant_upload" && sourcePlatform === "tenant_upload")
      ? origin : null;
  const observation = "observed_at" in value ? value.observed_at : null;
  const timestamp = isResearchSourceKey(source) && typeof observation === "string"
    ? Date.parse(observation) : NaN;
  const reviewedAt = reviewerEvidence && "reviewed_at" in value && typeof value.reviewed_at === "string" ? Date.parse(value.reviewed_at) : NaN;
  return {
    url: value.url,
    source,
    observed_at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
    ...(Number.isFinite(reviewedAt) ? { reviewed_at: new Date(reviewedAt).toISOString() } : {}),
    summary: "summary" in value && typeof value.summary === "string" ? value.summary : null,
  };
}

function legacyQualification(row: StoredLeadRow, evidenceCount: number, summary: string | null) {
  if (row.duplicate_status === "duplicate") {
    return {
      state: "duplicate" as const,
      reasons: ["An existing lead or CRM company has the same domain."],
      nextAction: "Review the matching CRM or lead record; do not create a second record.",
    };
  }
  if (row.duplicate_status === "possible_duplicate") {
    return {
      state: "possible_duplicate" as const,
      reasons: ["A lead or CRM company has the same name but no matching domain; a person must resolve it."],
      nextAction: "Compare the possible match with this business before approving it.",
    };
  }
  const reasons = [
    evidenceCount ? null : "No source URL supports this candidate yet.",
    row.website ? null : "No website was verified.",
    summary ? null : "No qualification reasoning was provided.",
  ].filter((reason): reason is string => Boolean(reason));
  return reasons.length
    ? { state: "needs_evidence" as const, reasons, nextAction: "Find and review first-party evidence before approving this lead." }
    : {
        state: "evidence_backed" as const,
        reasons: ["At least one cited source, a website and a qualification explanation are present."],
        nextAction: "Review the cited evidence and decide whether this lead fits.",
      };
}

const leadMatch = `($2 = 'all' or review_status = $2)
  and ($3 = '' or strpos(lower(business_name || ' ' || coalesce(industry, '') || ' ' || coalesce(location, '')), lower($3)) > 0)
  and (not $4::boolean or crm_sync_status in ('not_synced','blocked','failed'))`;

async function readLeadRows(db: Queryable, ctx: OrgContext, view: Pick<LeadView, "status" | "q" | "sort" | "handoff">, limit: number, offset: number): Promise<LeadRow[]> {
    const order = view.sort === "score" ? "score desc nulls last, created_at desc" : view.sort === "name" ? "lower(business_name), created_at desc" : "created_at desc";
    const { rows } = await db.query<StoredLeadRow>(
      `select id, business_name, website, domain, industry, location, source_platform, score, score_breakdown, qualification_summary,
              qualification_state, qualification_reasons, recommended_next_action, buying_signals, signal_records,
              evidence, duplicate_status, duplicate_matches, public_contact, review_status, crm_sync_status,
              case when $5::boolean then crm_company_id end as crm_company_id, created_at
       from leads where org_id = $1 and ${leadMatch}
       order by ${order}, id desc limit $6 offset $7`,
      [ctx.org.orgId, view.status, view.q, view.handoff, ctx.can("companies.view"), limit, offset],
    );
    // Older rows may contain model-authored claims about CRM checks, queue persistence, or page
    // observation times. Those are application-owned facts, so suppress unsupported claims at
    // read time as well as when new research is saved; the underlying evidence rows stay intact.
    return rows.map((row) => {
      const summary = sanitizeQualificationSummary(row.qualification_summary);
      const evidence = Array.isArray(row.evidence)
        ? row.evidence.map((item) => readLeadEvidence(item, row.source_platform)).filter((item) => item !== null)
        : [];
      const evidenceUrls = new Set(evidence.map((item) => item.url));
      const publicContact = row.source_platform !== "tenant_upload" && row.public_contact && typeof row.public_contact.source_url === "string"
        && evidenceUrls.has(row.public_contact.source_url)
        ? row.public_contact
        : null;
      const legacy = legacyQualification(row, evidence.length, summary);
      return {
        ...row,
        qualification_summary: summary,
        qualification_state: row.qualification_state ?? legacy.state,
        qualification_reasons: row.qualification_reasons ?? legacy.reasons,
        recommended_next_action: row.recommended_next_action ?? legacy.nextAction,
        signal_records: Array.isArray(row.signal_records) ? row.signal_records.slice(0, 10) : [],
        evidence,
        public_contact: publicContact,
      };
    });
}

export function listLeads(ctx: OrgContext, status: LeadStatus = "all", options: Pick<LeadView, "q" | "sort" | "handoff"> = { q: "", sort: "newest", handoff: false }): Promise<LeadRow[]> {
  return withUser(ctx.user.id, (db) => readLeadRows(db, ctx, { ...options, status }, LEAD_EXPORT_LIMIT, 0));
}

/** Count the whole pipeline, then apply the queue and search before paging. */
export function getLeadsPage(ctx: OrgContext, requested: LeadView) {
  return withUser(ctx.user.id, async (db) => {
    const { rows: [counts] } = await db.query<LeadCounts>(
      `select count(*)::int as total,
              count(*) filter (where review_status = 'pending')::int as pending,
              count(*) filter (where review_status = 'approved')::int as approved,
              count(*) filter (where ${leadMatch})::int as matching
       from leads where org_id = $1`,
      [ctx.org.orgId, requested.status, requested.q, requested.handoff],
    );
    const page = Math.min(requested.page, Math.max(1, Math.ceil(counts.matching / LEAD_PAGE_SIZE)));
    const view = { ...requested, page };
    const leads = (view.tab === "review" || view.tab === "all") && counts.matching
      ? await readLeadRows(db, ctx, view, LEAD_PAGE_SIZE, (page - 1) * LEAD_PAGE_SIZE)
      : [];
    return { leads, counts, view };
  });
}

export async function listResearchRequests(ctx: OrgContext) {
  return withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<{
      id: string; prompt: string; campaign_type: string; status: string; result_count: number; failure_reason: string | null;
      created_at: Date; completed_at: Date | null; requested_by_name: string | null; retained_profile: boolean;
      work_job_id: string | null; job_status: string | null; job_stage: string | null; job_stage_label: string | null; job_progress: Record<string, unknown> | null;
    }>(
      `select r.id, r.prompt, r.campaign_type, r.status, r.result_count, r.failure_reason, r.created_at, r.completed_at, u.full_name as requested_by_name,
              (r.agent_role <> 'growth_partner' and exists (
                select 1 from agent_instances a where a.org_id = r.org_id and a.role_key = r.agent_role
              )) as retained_profile,
              r.work_job_id, j.status as job_status, j.stage as job_stage, j.progress as job_progress
       from lead_research_requests r
       left join users u on u.id = r.requested_by
       left join ai_work_jobs j on j.id = r.work_job_id and j.org_id = r.org_id
       where r.org_id = $1 order by r.created_at desc limit 50`,
      [ctx.org.orgId],
    );
    return rows.map((row) => ({
      ...row,
      job_stage_label: row.job_stage ? workJobStageLabel(row.job_stage) : null,
    }));
  });
}

/** Records a workspace reviewer's first-party citation without contacting the site or using the model. */
export async function addLeadCompanyEvidence(ctx: OrgContext, input: { leadId: string; url: string; summary: string; confirmed: boolean }) {
  if (!ctx.can("leads.review") || ctx.org.isDemo) throw new AppError("forbidden", "Only workspace owners and admins can add first-party lead evidence.");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.leadId)) throw new AppError("invalid_input", "Choose a valid lead.");
  if (input.confirmed !== true) throw new AppError("invalid_input", "Confirm that you checked a public page published by this business.");
  const rawUrl = input.url.trim();
  if (rawUrl.length > 500 || !/^https:\/\//i.test(rawUrl) || /[\s\\\p{Cc}]/u.test(rawUrl)) throw new AppError("invalid_input", "Enter a public HTTPS link to the company's page.");
  const url = parsePublicUrl(rawUrl);
  if (url.protocol !== "https:" || url.port || url.hostname.endsWith(".") || isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw new AppError("invalid_input", "Enter a company website link with a public HTTPS domain.");
  const summary = input.summary.replace(/\p{Cc}|\s/gu, " ").replace(/ +/g, " ").trim();
  if (!summary || summary.length > 500) throw new AppError("invalid_input", "Record what the company's page shows in up to 500 characters.");
  const domain = normalizeDomain(url.origin);
  if (!domain) throw new AppError("invalid_input", "Enter a valid company website domain.");
  const reviewedAt = new Date().toISOString();
  const origin = url.origin;
  url.hash = "";
  return withSystem(async (db) => {
    await lockLeadIntake(db, ctx.org.orgId);
    const { rows: [lead] } = await db.query<{
      business_name: string; evidence: unknown; source_platform: string;
      qualification_state: LeadRow["qualification_state"]; review_status: LeadRow["review_status"]; crm_sync_status: string;
    }>(
      `select business_name, evidence, source_platform, qualification_state, review_status, crm_sync_status
         from leads where org_id = $1 and id = $2 for update`,
      [ctx.org.orgId, input.leadId],
    );
    if (!lead) throw new AppError("not_found", "Lead not found.");
    const evidence: unknown[] = Array.isArray(lead.evidence) ? lead.evidence : [];
    const discovery = evidence.map((item) => readLeadEvidence(item, lead.source_platform)).filter((item) => item?.source === "openstreetmap" || item?.source === "fsa_directory");
    if (!["approved_source", "synthetic_fixture"].includes(lead.source_platform) || !discovery.length
      || lead.qualification_state !== "needs_evidence" || lead.review_status === "rejected" || lead.crm_sync_status !== "not_synced") {
      throw new AppError("conflict", "This lead no longer needs first-party evidence in the review queue.");
    }
    if (discovery.some((item) => normalizeDomain(item?.url) === domain)) {
      throw new AppError("invalid_input", "Use a page published by the company rather than its directory or map listing.");
    }
    const duplicate = await findLeadDuplicates(db, ctx.org.orgId, { business_name: lead.business_name, website: origin }, input.leadId);
    const duplicateReasons = duplicate.status === "duplicate"
      ? ["An existing lead or CRM company has the same domain."]
      : ["An existing lead or CRM company has the same business name."];
    const qualificationState = duplicate.status === "no_match" ? "evidence_backed" : duplicate.status;
    const nextAction = duplicate.status === "no_match"
      ? "Review the cited company page and decide whether the business fits."
      : "Compare the existing record before adding this business to the CRM.";
    const reasons = duplicate.status === "no_match" ? ["A workspace reviewer checked a page published by this business and provided a source link."] : duplicateReasons;
    const citation = { source: "reviewer_company_website", url: url.href, summary, reviewed_at: reviewedAt };
    await db.query(
      `update leads set website = $3, domain = $4, evidence = $5::jsonb, qualification_state = $6,
         qualification_reasons = $7, recommended_next_action = $8, duplicate_status = $9, duplicate_matches = $10::jsonb,
         qualification_summary = $11, public_contact = '{}'::jsonb, review_status = 'pending', reviewed_at = null, reviewed_by = null
       where org_id = $1 and id = $2`,
      [ctx.org.orgId, input.leadId, origin, domain, JSON.stringify([...evidence, citation]), qualificationState, reasons, nextAction, duplicate.status, JSON.stringify(duplicate.matches), summary],
    );
    await recordAudit({
      orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: "leads.company_evidence_added",
      targetType: "lead", targetId: input.leadId, result: "success", metadata: { qualificationState, priorReviewStatus: lead.review_status },
    }, db);
    return { qualificationState };
  });
}

export async function reviewLeads(ctx: OrgContext, leadIds: string[], decision: "approve" | "reject") {
  if (!ctx.can("leads.review")) throw new AppError("forbidden", "Only owners and admins can review leads.");
  if (decision !== "approve" && decision !== "reject") throw new AppError("invalid_input", "Choose whether to approve or reject the leads.");
  if (!Array.isArray(leadIds) || !leadIds.length || leadIds.length > LEAD_REVIEW_LIMIT
    || leadIds.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    throw new AppError("invalid_input", `Select between 1 and ${LEAD_REVIEW_LIMIT} valid leads to review.`);
  }
  const ids = [...new Set(leadIds)];
  const res = await withSystem(async (db) => {
    if (decision === "approve") {
      const { rows: pending } = await db.query<{ business_name: string; qualification_state: string; needs_company_evidence: boolean }>(
        `select business_name, qualification_state,
                (source_platform in ('approved_source', 'synthetic_fixture') and qualification_state = 'needs_evidence'
                 and (evidence @> '[{"source":"openstreetmap"}]' or evidence @> '[{"source":"fsa_directory"}]')) as needs_company_evidence
           from leads
          where org_id = $1 and id = any($2::uuid[]) and review_status = 'pending'
          order by id for update`,
        [ctx.org.orgId, ids],
      );
      const disqualified = pending.find((lead) => lead.qualification_state === "disqualified");
      if (disqualified) {
        throw new AppError("invalid_input", `${disqualified.business_name} was disqualified under the current targeting rules and cannot be approved for CRM import.`);
      }
      const needsEvidence = pending.find((lead) => lead.needs_company_evidence);
      if (needsEvidence) {
        throw new AppError("invalid_input", `Add first-party company evidence for ${needsEvidence.business_name} before approving it.`);
      }
    }
    const r = await db.query(
      `update leads set review_status = $3, reviewed_by = $4, reviewed_at = now()
       where org_id = $1 and id = any($2::uuid[]) and review_status = 'pending'`,
      [ctx.org.orgId, ids, decision === "approve" ? "approved" : "rejected", ctx.user.id],
    );
    if (r.rowCount !== ids.length) throw new AppError("conflict", "The review queue changed. Refresh and select the leads again.");
    await recordAudit({ orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: `leads.${decision === "approve" ? "approved" : "rejected"}`, result: "success", metadata: { count: r.rowCount } }, db);
    return r.rowCount;
  });
  return res;
}

/** Creates an Approval Center request to import approved leads into the CRM. */
export async function requestCrmImport(ctx: OrgContext, leadIds: string[]) {
  if (!ctx.can("leads.review")) throw new AppError("forbidden", "Only owners and admins can send leads to the CRM.");
  if (!Array.isArray(leadIds) || !leadIds.length || leadIds.length > LEAD_IMPORT_LIMIT
    || leadIds.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    throw new AppError("invalid_input", "Choose up to 100 valid leads for review.");
  }
  const ids = [...new Set(leadIds)];
  return withSystem(async (db) => {
    const { rows } = await db.query<{
      id: string; business_name: string; review_status: string; qualification_state: string; duplicate_status: string; crm_sync_status: string;
    }>(
      `select id, business_name, review_status, qualification_state, duplicate_status, crm_sync_status
         from leads where org_id = $1 and id = any($2::uuid[]) order by id for update`,
      [ctx.org.orgId, ids],
    );
    if (rows.length !== ids.length || rows.some((row) => row.review_status !== "approved"
      || row.qualification_state !== "evidence_backed" || row.duplicate_status !== "no_match"
      || !["not_synced", "blocked", "failed"].includes(row.crm_sync_status))) {
      throw new AppError("invalid_input", "Only approved leads with source evidence, no duplicate match, and no prior CRM import can be requested.");
    }

    const { rows: partnerRows } = await db.query<{ agent_id: string; conversation_id: string }>(
      `select a.id as agent_id, c.id as conversation_id
         from ai_growth_partners p
         join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id and a.role_key = 'growth_partner' and a.enabled and a.mode <> 'paused'
         join chat_conversations c on c.growth_partner_id = p.id and c.agent_instance_id = a.id and c.org_id = p.org_id and c.deleted_at is null
        where p.org_id = $1 and p.status not in ('paused', 'migration_required')
        limit 1`,
      [ctx.org.orgId],
    );
    const partner = partnerRows[0];
    if (!partner) throw new AppError("conflict", "Set up or resume the AI Growth Partner and its permanent conversation before requesting a CRM import.");

    const leadIdList = rows.map((row) => row.id).sort();
    const serializedIds = JSON.stringify(leadIdList);
    const pending = await db.query(
      `select id from approval_requests
        where org_id = $1 and kind = 'lead_import' and status = 'pending' and action -> 'leadIds' = $2::jsonb
        limit 1`,
      [ctx.org.orgId, serializedIds],
    );
    if (pending.rows.length) throw new AppError("conflict", "A CRM import approval is already waiting for these leads.");
    const attempts = await db.query<{ count: number }>(
      `select count(*)::int as count from approval_requests
        where org_id = $1 and kind = 'lead_import' and action -> 'leadIds' = $2::jsonb`,
      [ctx.org.orgId, serializedIds],
    );
    const attempt = Number(attempts.rows[0]?.count ?? 0) + 1;
    const keyDigest = crypto.createHash("sha256").update(`${ctx.org.orgId}:${serializedIds}`).digest("hex").slice(0, 32);
    const requestKey = `lead-import:${keyDigest}:${attempt}`;
    const workJob = await createWorkJob(db, {
      orgId: ctx.org.orgId,
      agentId: partner.agent_id,
      requestedBy: ctx.user.id,
      capability: "crm_lead_import",
      title: `Import ${rows.length} approved lead${rows.length === 1 ? "" : "s"} into the CRM`,
      idempotencyKey: `crm-lead-import:${keyDigest}:${attempt}`,
      conversationId: partner.conversation_id,
      input: { leadIds: leadIdList },
      maxAttempts: 1,
    });
    if (!workJob.created) throw new AppError("conflict", "A Work Board item already exists for this CRM import attempt.");
    await db.query(
      `update ai_work_jobs set status = 'waiting_for_approval', stage = 'waiting_for_approval', result_summary = 'Waiting for CRM import approval.'
        where id = $1 and org_id = $2`,
      [workJob.id, ctx.org.orgId],
    );
    await appendWorkEvent(db, {
      jobId: workJob.id,
      orgId: ctx.org.orgId,
      kind: "approval",
      stage: "waiting_for_approval",
      message: "Waiting for an authorized workspace approver before creating native CRM records.",
    });

    const approvalId = await createApproval(db, {
      orgId: ctx.org.orgId,
      agentId: partner.agent_id,
      requestedBy: ctx.user.id,
      kind: "lead_import",
      title: `Import ${rows.length} reviewed lead${rows.length === 1 ? "" : "s"} into the CRM`,
      action: { leadIds: leadIdList, workJobId: workJob.id },
      targetType: "leads",
      targetLabel: rows.slice(0, 3).map((r) => r.business_name).join(", ") + (rows.length > 3 ? ` +${rows.length - 3} more` : ""),
      reason: "These businesses were reviewed and approved as good fits.",
      expectedEffect: "Creates or reuses native CRM company records. Workspace CSV entries create companies only. Researched contacts require a public contact URL in the saved lead evidence. No customer message is sent and no marketing consent is inferred.",
      risk: "medium",
      idempotencyKey: requestKey,
    });
    if (!approvalId) throw new AppError("conflict", "An import request for these leads already exists.");
    await db.query("update leads set crm_sync_status = 'awaiting_approval' where org_id = $1 and id = any($2::uuid[])", [ctx.org.orgId, leadIdList]);
    return approvalId;
  });
}

export function leadsToCsv(rows: LeadRow[]): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    // Neutralise spreadsheet formula injection.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const header = ["Business", "Website", "Industry", "Location", "Score", "Review status", "Qualification", "Qualification reasons", "Next action", "Duplicate status", "CRM sync", "Signals", "Sources", "Researched at"];
  const lines = rows.map((r) =>
    [
      r.business_name,
      r.website,
      r.industry,
      r.location,
      r.score,
      r.review_status,
      r.qualification_state,
      r.qualification_reasons.join("; "),
      r.recommended_next_action,
      r.duplicate_status,
      r.crm_sync_status,
      JSON.stringify(r.signal_records),
      r.evidence.map((e) => e.url).join(" "),
      new Date(r.created_at).toISOString(),
    ]
      .map(esc)
      .join(","),
  );
  return [header.join(","), ...lines].join("\n");
}
