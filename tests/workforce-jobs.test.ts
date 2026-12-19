import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const afterState = vi.hoisted(() => ({
  callbacks: [] as Array<() => void | Promise<void>>,
  autoRun: true,
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => void | Promise<void>) => {
    if (afterState.autoRun) void Promise.resolve().then(callback);
    else afterState.callbacks.push(callback);
  },
}));
import { withSystem } from "@/server/db";
import { connectHermesProfile, createConfigVersion, runHealthCheck } from "@/server/workforce/service";
import { recommendedSettings } from "@/lib/role-playbooks";
import { createResearchRequest, listLeads, retryResearchRequest } from "@/server/leads/service";
import { appendWorkEvent, cancelWorkJob, claimWorkJob, createWorkJob, finishWorkJob, getWorkJobView, heartbeatWorkJob, lockActiveWorkJobLease, recordWorkStage, recoverExpiredWorkJobs, retryWorkJobForUser } from "@/server/workforce/jobs";
import { runWorkJob } from "@/server/workforce/work-runner";
import { kickWorkJob } from "@/server/workforce/work-kick";
import { sendChatMessage } from "@/server/chat/service";
import { addMember, agentId, createOrg, createUser, ctxFor } from "./support/fixtures";
import { startMockHermes, type MockHermes, type MockScript } from "./support/mock-hermes";

const KEY = "r".repeat(40);
const PROFILE = "c-research-lead-hunter";

const researchPayload = {
  leads: [
    {
      business_name: "Alpha Dental Studio",
      website: "https://alpha-dental.example",
      industry: "Dental",
      location: "Miami, FL",
      evidence: [
        { url: "https://alpha-dental.example/about", observed_at: "2026-10-21T00:00:00Z", summary: "The practice lists two locations and an online booking page." },
        { url: "https://alpha-dental.example/contact", observed_at: "2026-10-21T00:00:00Z", summary: "The practice lists its manager and public email." },
      ],
      buying_signals: [{
        signal: "Online booking page",
        evidence_url: "https://alpha-dental.example/about",
        confidence: 0.84,
        client_fit: "An online booking workflow may fit the stated appointment automation service.",
      }],
      qualification_summary: "Independent dental practice with a public booking page; fits the stated category and area.",
      public_contact: { name: "Jordan Lee", role: "Practice manager", email: "hello@alpha-dental.example", source_url: "https://alpha-dental.example/contact" },
      score: { service_fit: 25, problem_evidence: 18, buying_intent: 12, market_fit: 13, source_quality: 9 },
    },
    {
      business_name: "Existing Dental Group",
      website: "https://existing-dental.example",
      industry: "Dental",
      location: "Miami, FL",
      evidence: [{ url: "https://existing-dental.example", observed_at: "2026-10-21T00:00:00Z", summary: "Public site is live." }],
      buying_signals: [],
      qualification_summary: "Matches the category and area.",
      score: { service_fit: 20, problem_evidence: 10, buying_intent: 5, market_fit: 10, source_quality: 8 },
    },
    {
      business_name: "Gamma Smiles",
      website: "https://gamma-smiles.example",
      industry: "Dental",
      location: "Miami, FL",
      evidence: [],
      buying_signals: [],
      qualification_summary: "Website observed but no citable source page was read.",
      score: { service_fit: 20, problem_evidence: 25, buying_intent: 20, market_fit: 10, source_quality: 10 },
    },
  ],
};

function researchScript(): MockScript {
  const output = `\`\`\`json\n${JSON.stringify(researchPayload)}\n\`\`\``;
  return { steps: [{ tool: "web_search", ms: 5 }, { tool: "web_extract", ms: 5 }, { tool: "web_extract", ms: 5 }, { delta: output }], output };
}

let mock: MockHermes;
let script: () => MockScript;
let org: Awaited<ReturnType<typeof createOrg>>;
let owner: { id: string; email: string };
let admin: { id: string };
let hunterId: string;

async function waitForJob(jobId: string, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { rows } = await withSystem((db) =>
      db.query<{ status: string; stage: string | null; result_count: number; progress: Record<string, unknown>; result: Record<string, unknown>; attempts: number; failure_message: string | null }>(
        "select status, stage, result_count, progress, result, attempts, failure_message from ai_work_jobs where id = $1",
        [jobId],
      ),
    );
    if (rows[0] && ["completed", "failed", "cancelled", "blocked"].includes(rows[0].status)) return rows[0];
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("work job did not settle");
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition did not become true");
}

beforeAll(async () => {
  mock = await startMockHermes({ [PROFILE]: { key: KEY, respond: () => script() } });
  org = await createOrg({ name: "Research Co" });
  owner = await createUser();
  admin = await createUser({ platformRole: "agency_super_admin" });
  await addMember(org.id, owner.id, "owner");
  hunterId = await agentId(org.id, "lead_hunter");
  await withSystem((db) =>
    createConfigVersion(db, { orgId: org.id, agentId: hunterId, settings: recommendedSettings("lead_hunter"), source: "onboarding", userId: owner.id, apply: true }),
  );
  await connectHermesProfile({ agentId: hunterId, baseUrl: mock.url, profile: PROFILE, apiKey: KEY, agencyUserId: admin.id });
  const health = await runHealthCheck(hunterId, { userId: null, kind: "system" });
  expect(health).toMatchObject({ ok: true, status: "online" });
  await withSystem((db) =>
    db.query(
      "insert into crm_companies (org_id, name, domain, created_by) values ($1, $2, $3, $4)",
      [org.id, "Existing Dental Group", "existing-dental.example", owner.id],
    ),
  );
}, 60000);

afterAll(() => mock.close());

beforeEach(() => {
  script = researchScript;
  afterState.callbacks.splice(0);
  afterState.autoRun = true;
});

describe("Lead Hunter durable research", () => {
  it("keeps a request-triggered job attached to Next's after-response lifecycle", async () => {
    const created = await withSystem((db) => createWorkJob(db, {
      orgId: org.id,
      agentId: hunterId,
      requestedBy: owner.id,
      capability: "unregistered_handler",
      title: "Check after-response worker scheduling",
      idempotencyKey: `after-response:${crypto.randomUUID()}`,
    }));
    vi.stubEnv("NODE_ENV", "production");
    afterState.autoRun = false;
    try {
      kickWorkJob(created.id);
      expect(afterState.callbacks).toHaveLength(1);
      const before = await withSystem((db) => db.query<{ status: string }>("select status from ai_work_jobs where id = $1", [created.id]));
      expect(before.rows[0]?.status).toBe("queued");

      const callback = afterState.callbacks.shift();
      await callback?.();
      const after = await withSystem((db) => db.query<{ status: string; failure_code: string | null }>("select status, failure_code from ai_work_jobs where id = $1", [created.id]));
      expect(after.rows[0]).toMatchObject({ status: "blocked", failure_code: "capability_unavailable" });
    } finally {
      afterState.autoRun = true;
      vi.unstubAllEnvs();
    }
  });

  it("checks the daily cap on Work Board retry and again before a queued research run starts", async () => {
    const ctx = ctxFor(owner, org, "owner");
    const created = await createResearchRequest(ctx, {
      prompt: "Find two independent dental practices in Miami.",
      campaignType: "business",
    }, { deferKick: true });
    expect(created.jobId).toBeTruthy();
    const jobId = created.jobId!;
    expect(await cancelWorkJob(ctx, jobId)).toBe("cancelled");
    const setCap = (limit: number, hardStop: boolean) => withSystem((db) => db.query(
      "update usage_limits set daily_lead_research = $2, hard_stop = $3 where org_id = $1",
      [org.id, limit, hardStop],
    ));
    const state = async () => (await withSystem((db) => db.query(
      `select j.status as job, j.failure_code, r.status as request, r.agent_run_id,
              (select count(*)::int from usage_events where org_id = j.org_id and kind = 'lead_research') as charges
         from ai_work_jobs j join lead_research_requests r on r.work_job_id = j.id and r.org_id = j.org_id
        where j.id = $1 and j.org_id = $2`,
      [jobId, org.id],
    ))).rows[0];
    const before = await state();
    const runs = mock.runs.size;
    afterState.autoRun = false;
    try {
      await setCap(0, true);
      await expect(retryWorkJobForUser(ctx, jobId)).rejects.toMatchObject({ code: "usage_limit" });
      expect(await state()).toEqual(before);
      expect(afterState.callbacks).toHaveLength(0);

      await setCap(0, false);
      await retryWorkJobForUser(ctx, jobId);
      expect(await state()).toMatchObject({ job: "queued", request: "queued" });
      expect(afterState.callbacks).toHaveLength(1);

      await setCap(0, true);
      await afterState.callbacks.shift()?.();
      expect(await state()).toMatchObject({
        job: "blocked", failure_code: "usage_limit", request: "failed", agent_run_id: null, charges: before.charges,
      });
      expect(mock.runs.size).toBe(runs);

      await setCap(5, true);
      await retryResearchRequest(ctx, created.requestId);
      expect(await state()).toMatchObject({ job: "queued", request: "queued", failure_code: null });
      await cancelWorkJob(ctx, jobId);
      await afterState.callbacks.shift()?.();
      expect(mock.runs.size).toBe(runs);
    } finally {
      afterState.autoRun = true;
      await setCap(5, true);
    }
  }, 30000);

  it("executes a real research job, records genuine stages and prepares source-backed leads", async () => {
    const created = await createResearchRequest(ctxFor(owner, org, "owner"), {
      prompt: "Find 3 dental practices in Miami that may need appointment automation.",
      campaignType: "business",
    });
    expect(created.jobId).toBeTruthy();
    const job = await waitForJob(created.jobId!);
    expect(job.status).toBe("completed");
    expect(job.result_count).toBe(3);
    expect(Number(job.progress.searches)).toBe(1);
    expect(Number(job.progress.pagesReviewed)).toBe(2);
    expect(Number(job.progress.evidenceBacked)).toBe(1);
    expect(Number(job.progress.duplicates)).toBe(1);
    expect(Number(job.progress.needsEvidence)).toBe(1);

    const { rows: events } = await withSystem((db) =>
      db.query<{ kind: string; stage: string | null; message: string }>("select kind, stage, message from ai_work_events where job_id = $1 order by id", [created.jobId]),
    );
    const stages = events.map((event) => event.stage).filter(Boolean);
    expect(stages).toContain("searching");
    expect(stages).toContain("extracting");
    expect(stages).toContain("qualifying");
    expect(stages).toContain("checking_duplicates");
    expect(stages).toContain("preparing_results");
    expect(stages).toContain("completed");
    expect(events.some((event) => /1 candidate.*1 duplicate/i.test(event.message) || /3 candidates extracted/i.test(event.message))).toBe(true);

    const leads = await listLeads(ctxFor(owner, org, "owner"), "all");
    const alpha = leads.find((lead) => lead.business_name === "Alpha Dental Studio");
    const existing = leads.find((lead) => lead.business_name === "Existing Dental Group");
    const gamma = leads.find((lead) => lead.business_name === "Gamma Smiles");
    expect(alpha).toBeTruthy();
    expect(alpha!.evidence).toHaveLength(2);
    expect(alpha!.qualification_state).toBe("evidence_backed");
    expect(alpha!.recommended_next_action).toMatch(/review the cited evidence/i);
    expect(alpha!.signal_records).toMatchObject([{
      signal: "Online booking page",
      source: "alpha-dental.example",
      evidence_url: "https://alpha-dental.example/about",
      confidence: 0.84,
      client_fit: "An online booking workflow may fit the stated appointment automation service.",
    }]);
    expect(Date.parse(alpha!.signal_records[0].recorded_at ?? "")).not.toBeNaN();
    expect(alpha!.public_contact?.email).toBe("hello@alpha-dental.example");
    expect(existing!.duplicate_status).toBe("duplicate");
    expect(existing!.qualification_state).toBe("duplicate");
    expect(existing!.duplicate_matches?.[0]?.kind).toBe("crm_company");
    expect(gamma!.evidence).toHaveLength(0);
    expect(gamma!.qualification_state).toBe("needs_evidence");
    expect(gamma!.score_breakdown.problem_evidence).toBe(0);
  }, 30000);

  it("lets a Lead Hunter chat turn start the same durable job instead of answering generically", async () => {
    const result = await sendChatMessage(ctxFor(owner, org, "owner"), {
      agentRole: "lead_hunter",
      content: "Find 3 dental practices in Miami that could benefit from our AI automation services. Research them, check duplicates and prepare them for my review.",
      clientMessageId: crypto.randomUUID(),
    });
    expect(result.runId).toBeNull();
    expect(result.jobId).toBeTruthy();
    const { rows } = await withSystem((db) =>
      db.query<{ content: string; work_job_id: string | null }>(
        "select content, work_job_id from chat_messages where id = $1",
        [result.assistantMessageId],
      ),
    );
    expect(rows[0].work_job_id).toBe(result.jobId);
    expect(rows[0].content).toMatch(/started a research job/i);
    const job = await waitForJob(result.jobId!);
    expect(job.status).toBe("completed");
  }, 30000);

  it("asks only for missing research details instead of inventing them", async () => {
    const result = await sendChatMessage(ctxFor(owner, org, "owner"), {
      agentRole: "lead_hunter",
      content: "Find dental practices near me",
      clientMessageId: crypto.randomUUID(),
    });
    expect(result.runId).toBeNull();
    expect(result.jobId).toBeNull();
    const { rows } = await withSystem((db) =>
      db.query<{ content: string }>("select content from chat_messages where id = $1", [result.assistantMessageId]),
    );
    expect(rows[0].content).toMatch(/number of qualified leads/i);
    expect(rows[0].content).toMatch(/city or area/i);
  }, 30000);

  it("cancels a running job at the next safe point and records the real state", async () => {
    script = () => ({ steps: [{ tool: "web_search" }, { wait: 3000 }, { delta: "{\"leads\":[]}" }], output: '{"leads":[]}' });
    const created = await createResearchRequest(ctxFor(owner, org, "owner"), {
      prompt: "Find 3 dental practices in Miami.",
      campaignType: "business",
    });
    await waitFor(async () => {
      const { rows } = await withSystem((db) => db.query<{ status: string }>("select status from ai_work_jobs where id = $1", [created.jobId]));
      return rows[0]?.status === "running";
    });
    const outcome = await cancelWorkJob(ctxFor(owner, org, "owner"), created.jobId!);
    expect(["cancelled", "cancel_requested"]).toContain(outcome);
    const job = await waitForJob(created.jobId!, 12000);
    expect(job.status).toBe("cancelled");
    const { rows: request } = await withSystem((db) =>
      db.query<{ status: string }>("select status from lead_research_requests where id = $1", [created.requestId]),
    );
    expect(request[0].status).toBe("cancelled");
    const { rows: leads } = await withSystem((db) =>
      db.query<{ n: number }>("select count(*)::int as n from leads where research_request_id = $1", [created.requestId]),
    );
    expect(leads[0].n).toBe(0);
  }, 30000);

  it("retries a failed job and completes it on the next attempt", async () => {
    script = () => ({ steps: [{ tool: "web_search" }, { fail: "provider failed" }] });
    const created = await createResearchRequest(ctxFor(owner, org, "owner"), {
      prompt: "Find 3 dental practices in Miami.",
      campaignType: "business",
    });
    const failed = await waitForJob(created.jobId!);
    expect(failed.status).toBe("failed");
    script = researchScript;
    await retryWorkJobForUser(ctxFor(owner, org, "owner"), created.jobId!);
    const completed = await waitForJob(created.jobId!, 12000);
    expect(completed.status).toBe("completed");
    expect(completed.attempts).toBe(2);
  }, 30000);

  it("does not leave a research request queued when its linked job is already queued", async () => {
    await withSystem((db) => db.query("update usage_limits set daily_lead_research = 1000 where org_id = $1", [org.id]));
    try {
      const created = await createResearchRequest(ctxFor(owner, org, "owner"), {
        prompt: "Find 3 dental practices in Miami.",
        campaignType: "business",
      }, { deferKick: true });
      expect(created.jobId).toBeTruthy();

      await withSystem((db) => db.query(
        "update lead_research_requests set status = 'failed' where id = $1 and org_id = $2",
        [created.requestId, org.id],
      ));

      await expect(retryResearchRequest(ctxFor(owner, org, "owner"), created.requestId)).rejects.toThrow(/no longer eligible to retry/);
      const { rows } = await withSystem((db) => db.query<{ request_status: string; job_status: string }>(
        `select r.status as request_status, j.status as job_status
           from lead_research_requests r join ai_work_jobs j on j.id = r.work_job_id
          where r.id = $1 and r.org_id = $2`,
        [created.requestId, org.id],
      ));
      expect(rows[0]).toEqual({ request_status: "failed", job_status: "queued" });
    } finally {
      await withSystem((db) => db.query("update usage_limits set daily_lead_research = 5 where org_id = $1", [org.id]));
    }
  });

  it("keeps jobs tenant-scoped and never exposes another workspace's work", async () => {
    const otherOrg = await createOrg({ name: "Other Co" });
    const outsider = await createUser();
    await addMember(otherOrg.id, outsider.id, "owner");
    const created = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Tenant isolation check",
        idempotencyKey: `tenant-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    const ownView = await getWorkJobView(ctxFor(owner, org, "owner"), created.id);
    expect(ownView?.title).toBe("Tenant isolation check");
    const view = await getWorkJobView(ctxFor(outsider, otherOrg, "owner"), created.id);
    expect(view).toBeNull();
  }, 30000);

  it("is idempotent for a repeated request key", async () => {
    const first = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Idempotency check",
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    const second = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Idempotency check",
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    expect(first.id).not.toBe(second.id);
    const sameKey = `idem-same-${crypto.randomUUID()}`;
    const a = await withSystem((db) => createWorkJob(db, { orgId: org.id, agentId: hunterId, requestedBy: owner.id, capability: "lead_research", title: "Same", idempotencyKey: sameKey, input: {} }));
    const b = await withSystem((db) => createWorkJob(db, { orgId: org.id, agentId: hunterId, requestedBy: owner.id, capability: "lead_research", title: "Same", idempotencyKey: sameKey, input: {} }));
    expect(b.id).toBe(a.id);
    expect(b.created).toBe(false);
  });

  it("rejects a capability with no reviewed handler instead of executing it", async () => {
    const created = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "unknown_capability",
        title: "Unreviewed capability",
        idempotencyKey: `unknown-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    expect(await runWorkJob(created.id)).toBe(true);
    const { rows } = await withSystem((db) => db.query<{ status: string; failure_code: string | null }>(
      "select status, failure_code from ai_work_jobs where id=$1",
      [created.id],
    ));
    expect(rows[0]).toMatchObject({ status: "blocked", failure_code: "capability_unavailable" });
    const { rows: events } = await withSystem((db) => db.query<{ message: string }>(
      "select message from ai_work_events where job_id=$1 order by id",
      [created.id],
    ));
    expect(events.some((event) => /No reviewed handler/i.test(event.message))).toBe(true);
  });

  it("refuses cancellation by a member who neither requested the work nor can review leads", async () => {
    const member = await createUser();
    await addMember(org.id, member.id, "member");
    const created = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Member cannot stop this",
        idempotencyKey: `member-cancel-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    await expect(cancelWorkJob(ctxFor(member, org, "member"), created.id)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("recovers a job whose worker lease expired instead of leaving it busy", async () => {
    const created = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Recovery check",
        idempotencyKey: `recovery-${crypto.randomUUID()}`,
        input: { requestId: crypto.randomUUID() },
      }),
    );
    await withSystem((db) =>
      db.query(
        `update ai_work_jobs set status='running', stage='preparing', attempts=1, lease_owner='dead-worker', lease_expires_at=now() - interval '1 minute' where id=$1`,
        [created.id],
      ),
    );
    const recovered = await recoverExpiredWorkJobs();
    expect(recovered.retried).toBeGreaterThanOrEqual(1);
    expect(recovered.requeuedIds).toContain(created.id);
    const { rows } = await withSystem((db) => db.query<{ status: string }>("select status from ai_work_jobs where id=$1", [created.id]));
    expect(rows[0].status).toBe("queued");
  }, 30000);

  it("recovers running jobs with no lease owner or expiry while preserving a live lease", async () => {
    const [ownerless, expiryless, live] = await Promise.all([
      withSystem((db) => createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "proactive_review",
        title: "Ownerless running job",
        idempotencyKey: `ownerless-recovery-${crypto.randomUUID()}`,
        input: {},
      })),
      withSystem((db) => createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "proactive_review",
        title: "Expiryless running job",
        idempotencyKey: `expiryless-recovery-${crypto.randomUUID()}`,
        input: {},
      })),
      withSystem((db) => createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "proactive_review",
        title: "Live lease must remain running",
        idempotencyKey: `live-lease-preserved-${crypto.randomUUID()}`,
        input: {},
      })),
    ]);
    await withSystem(async (db) => {
      await db.query(
        `update ai_work_jobs set status='running', attempts=1, lease_owner=null, lease_expires_at=now() + interval '10 minutes' where id=$1`,
        [ownerless.id],
      );
      await db.query(
        `update ai_work_jobs set status='running', attempts=1, lease_owner='orphaned-worker', lease_expires_at=null where id=$1`,
        [expiryless.id],
      );
      await db.query(
        `update ai_work_jobs set status='running', attempts=1, lease_owner='live-worker', lease_expires_at=now() + interval '10 minutes' where id=$1`,
        [live.id],
      );
    });

    const recovered = await recoverExpiredWorkJobs();
    const { rows } = await withSystem((db) => db.query<{ id: string; status: string }>(
      "select id, status from ai_work_jobs where id = any($1::uuid[])",
      [[ownerless.id, expiryless.id, live.id]],
    ));
    const status = Object.fromEntries(rows.map((row) => [row.id, row.status]));

    expect(recovered.retried).toBeGreaterThanOrEqual(2);
    expect(status).toMatchObject({
      [ownerless.id]: "queued",
      [expiryless.id]: "queued",
      [live.id]: "running",
    });
  }, 30000);

  it("rejects completion from a worker whose expired lease was reassigned", async () => {
    const created = await withSystem((db) => createWorkJob(db, {
      orgId: org.id,
      agentId: hunterId,
      requestedBy: owner.id,
      capability: "proactive_review",
      title: "Lease fencing check",
      idempotencyKey: `lease-fence-${crypto.randomUUID()}`,
      input: {},
    }));
    const firstClaim = await withSystem((db) => claimWorkJob(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-old",
      leaseSeconds: 30,
    }));
    expect(firstClaim).toBeTruthy();

    await withSystem((db) => db.query(
      "update ai_work_jobs set lease_expires_at=now() - interval '1 minute' where id=$1",
      [created.id],
    ));
    await recoverExpiredWorkJobs();
    const secondClaim = await withSystem((db) => claimWorkJob(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-new",
      leaseSeconds: 30,
    }));
    expect(secondClaim).toBeTruthy();

    expect(await withSystem((db) => heartbeatWorkJob(db, { jobId: created.id, workerId: "worker-old" }))).toBe(false);
    await expect(withSystem((db) => recordWorkStage(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-old",
      stage: "analyzing",
      message: "Stale worker progress",
    }))).rejects.toMatchObject({ code: "conflict" });
    await expect(withSystem((db) => appendWorkEvent(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-old",
      kind: "progress",
      message: "Stale worker event",
    }))).rejects.toMatchObject({ code: "conflict" });

    const staleFinish = {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-old",
      status: "completed" as const,
      stage: "completed" as const,
      resultSummary: "Stale worker result",
    };
    expect(await withSystem((db) => finishWorkJob(db, staleFinish))).toBe(false);

    const currentFinish = {
      ...staleFinish,
      workerId: "worker-new",
      resultSummary: "Current worker result",
      event: { kind: "notice" as const, stage: "completed" as const, message: "Current worker completed" },
    };
    expect(await withSystem((db) => finishWorkJob(db, currentFinish))).toBe(true);
    const { rows } = await withSystem((db) => db.query<{ status: string; result_summary: string }>(
      "select status, result_summary from ai_work_jobs where id=$1",
      [created.id],
    ));
    expect(rows[0]).toMatchObject({ status: "completed", result_summary: "Current worker result" });
    const { rows: events } = await withSystem((db) => db.query<{ message: string }>(
      "select message from ai_work_events where job_id=$1 order by id",
      [created.id],
    ));
    expect(events.some((event) => event.message === "Current worker completed")).toBe(true);
    expect(events.some((event) => event.message === "Stale worker event")).toBe(false);
  }, 30000);

  it("keeps a persisted stop request from being overwritten by a late completion", async () => {
    const created = await withSystem((db) => createWorkJob(db, {
      orgId: org.id,
      agentId: hunterId,
      requestedBy: owner.id,
      capability: "proactive_review",
      title: "Cancellation wins over late review",
      idempotencyKey: `cancel-finish-${crypto.randomUUID()}`,
      input: {},
    }));
    const claimed = await withSystem((db) => claimWorkJob(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-cancel-race",
      leaseSeconds: 30,
    }));
    expect(claimed).toBeTruthy();
    await withSystem((db) => db.query(
      "update ai_work_jobs set cancel_requested_at = now() where id = $1 and org_id = $2",
      [created.id, org.id],
    ));
    expect(await withSystem((db) => lockActiveWorkJobLease(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-cancel-race",
    }))).toBe(false);

    const finished = await withSystem((db) => finishWorkJob(db, {
      jobId: created.id,
      orgId: org.id,
      workerId: "worker-cancel-race",
      status: "completed",
      stage: "completed",
      resultCount: 2,
      resultSummary: "Late review result",
      result: { findings: [{ title: "Late result" }] },
      event: { kind: "notice", stage: "completed", message: "Late review completed" },
    }));
    expect(finished).toBe(false);

    const { rows } = await withSystem((db) => db.query<{
      status: string;
      stage: string;
      result_count: number;
      result_summary: string | null;
      failure_code: string | null;
    }>(
      "select status, stage, result_count, result_summary, failure_code from ai_work_jobs where id = $1",
      [created.id],
    ));
    expect(rows[0]).toMatchObject({
      status: "cancelled",
      stage: "cancelled",
      result_count: 0,
      result_summary: null,
      failure_code: "cancelled",
    });
    const { rows: events } = await withSystem((db) => db.query<{ stage: string; message: string }>(
      "select stage, message from ai_work_events where job_id = $1 order by id",
      [created.id],
    ));
    expect(events).toContainEqual(expect.objectContaining({
      stage: "cancelled",
      message: "The work was stopped before it completed.",
    }));
    expect(events.some((event) => event.message === "Late review completed")).toBe(false);
  }, 30000);

  it("marks a running job without an active lease as recovery pending in its authorized view", async () => {
    const created = await withSystem((db) =>
      createWorkJob(db, {
        orgId: org.id,
        agentId: hunterId,
        requestedBy: owner.id,
        capability: "lead_research",
        title: "Lost lease view check",
        idempotencyKey: `lost-lease-view-${crypto.randomUUID()}`,
        input: {},
      }),
    );
    await withSystem((db) => db.query(
      `update ai_work_jobs set status='running', stage='reviewing', lease_owner=null, lease_expires_at=now() - interval '1 minute' where id=$1`,
      [created.id],
    ));

    const view = await getWorkJobView(ctxFor(owner, org, "owner"), created.id);
    expect(view).toMatchObject({ status: "running", statusLabel: "Recovery pending", recoveryPending: true });
  }, 30000);
});
