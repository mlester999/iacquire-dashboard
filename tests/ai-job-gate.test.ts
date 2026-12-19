import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystem } from "@/server/db";
import { addMember, agentId, createOrg, createUser, ctxFor } from "./support/fixtures";
import { createGrowthPartnerOnlyTenant } from "./support/growth-partner-tenant";
import { createConfigVersion, ensureGrowthPartnerRuntime } from "@/server/workforce/service";
import { defaultSettings } from "@/server/workforce/compiler";
import { dispatchCapabilityJob } from "@/server/workforce/capability-dispatch";
import { cancelWorkJob, getWorkJobView, retryWorkJob, retryWorkJobForUser } from "@/server/workforce/jobs";
import { runWorkJob } from "@/server/workforce/work-runner";
import { listSchedules, runDueSchedules, saveSchedule, setScheduleEnabled } from "@/server/workforce/schedules";
import { listTriggers, runDueTriggers, saveTrigger, setTriggerEnabled } from "@/server/workforce/triggers";
import { createResearchRequest, retryResearchRequest } from "@/server/leads/service";
import { jobBlockCode, jobGate } from "@/server/automation/job-gate";

let org: Awaited<ReturnType<typeof createOrg>>;
let owner: { id: string; email: string };
const ctx = () => ctxFor(owner, org, "owner");

const setAgent = (role: string, set: string) => withSystem((db) => db.query(`update agent_instances set ${set} where org_id = $1 and role_key = $2`, [org.id, role]));
const jobCount = async () => Number((await withSystem((db) => db.query<{ n: number }>("select count(*)::int as n from ai_work_jobs where org_id = $1", [org.id]))).rows[0].n);
const jobRow = async (id: string) => (await withSystem((db) => db.query<{ status: string; failure_code: string | null; failure_message: string | null }>("select status, failure_code, failure_message from ai_work_jobs where id = $1", [id]))).rows[0];

async function waitForJob(jobId: string, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const row = await jobRow(jobId);
    if (row && ["completed", "failed", "cancelled", "blocked"].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("job did not settle");
}

async function normal() {
  await withSystem(async (db) => {
    await db.query("update agent_instances set mode = 'autonomous', enabled = true, status = 'online' where org_id = $1", [org.id]);
    await db.query("update organizations set status = 'active' where id = $1", [org.id]);
    await db.query("delete from automation_pauses where org_id = $1", [org.id]);
  });
}

beforeAll(async () => {
  process.env.WORKFORCE_SCHEDULES_ENABLED = "true";
  process.env.WORKFORCE_TRIGGERS_ENABLED = "true";
  org = await createOrg({ name: "Job Gate Co" });
  owner = await createUser();
  await addMember(org.id, owner.id, "owner");
  for (const role of ["operations_manager", "lead_hunter", "appointment_setter", "sales_assistant", "crm_manager", "performance_analyst"] as const) {
    const id = await agentId(org.id, role);
    await withSystem((db) => createConfigVersion(db, { orgId: org.id, agentId: id, settings: defaultSettings(role), source: "onboarding", userId: owner.id, apply: true }));
  }
  await withSystem((db) => db.query("update agent_instances set status = 'online', last_health_ok = true, last_health_check_at = now() where org_id = $1", [org.id]));
}, 60000);

beforeEach(normal);

afterAll(() => {
  delete process.env.WORKFORCE_SCHEDULES_ENABLED;
  delete process.env.WORKFORCE_TRIGGERS_ENABLED;
});

describe("AI work pause gate", () => {
  it("allows a ready employee in approval-required mode and identifies pauses and unavailable states", async () => {
    const agent = await agentId(org.id, "crm_manager");
    const ask = () => withSystem((db) => jobGate(db, { orgId: org.id, agentId: agent }));
    expect(await ask()).toEqual({ allowed: true });

    await setAgent("crm_manager", "mode = 'approval_required'");
    expect(await ask()).toEqual({ allowed: true });
    await setAgent("crm_manager", "mode = 'paused'");
    expect(await ask()).toMatchObject({ allowed: false, reason: "agent_paused" });
    await normal();

    await withSystem((db) => db.query("insert into automation_pauses (org_id, scope, active) values ($1, 'agency', true)", [org.id]));
    expect(await ask()).toMatchObject({ allowed: false, reason: "agency_paused" });
    await normal();

    await withSystem((db) => db.query("insert into automation_pauses (org_id, scope, active) values ($1, 'messaging', true), ($1, 'outbound', true)", [org.id]));
    expect(await ask()).toEqual({ allowed: true });
    await normal();

    await withSystem((db) => db.query("update organizations set status = 'suspended' where id = $1", [org.id]));
    expect(await ask()).toMatchObject({ allowed: false, reason: "org_inactive" });
    await normal();

    await setAgent("crm_manager", "enabled = false");
    expect(await ask()).toMatchObject({ allowed: false, reason: "agent_disabled" });
    await normal();
    await setAgent("crm_manager", "status = 'offline'");
    expect(await ask()).toMatchObject({ allowed: false, reason: "agent_not_ready" });
    expect(jobBlockCode("agent_paused")).toBe("automation_agent_paused");
  });

  it("refuses requested work while paused and creates no job", async () => {
    const before = await jobCount();
    await setAgent("crm_manager", "mode = 'paused'");
    await expect(dispatchCapabilityJob(ctx(), { agentRole: "crm_manager", capability: "crm_quality_review", title: "Check the CRM", deferKick: true }))
      .rejects.toMatchObject({ code: "agent_unavailable", message: expect.stringMatching(/paused/) });
    expect(await jobCount()).toBe(before);
  });

  it("does not accept an employee identity from another tenant", async () => {
    const other = await createOrg({ name: "Other Job Gate Co" });
    const foreignAgent = await agentId(org.id, "crm_manager");
    const decision = await withSystem((db) => jobGate(db, { orgId: other.id, agentId: foreignAgent }));
    expect(decision).toMatchObject({ allowed: false, reason: "agent_missing" });
  });

  it("blocks queued work before its handler runs and allows an explicit retry after resume", async () => {
    const queued = await dispatchCapabilityJob(ctx(), { agentRole: "crm_manager", capability: "crm_quality_review", title: "Queued before pause", deferKick: true });
    await setAgent("crm_manager", "mode = 'paused'");
    await runWorkJob(queued.jobId);
    expect(await jobRow(queued.jobId)).toMatchObject({ status: "blocked", failure_code: "automation_agent_paused", failure_message: expect.stringMatching(/paused/) });
    const events = await withSystem((db) => db.query<{ message: string }>("select message from ai_work_events where job_id = $1 order by id", [queued.jobId]));
    expect(events.rows.map((event) => event.message).join(" ")).toMatch(/Nothing was executed/);

    await normal();
    await withSystem((db) => retryWorkJob(db, { jobId: queued.jobId, orgId: org.id }));
    await runWorkJob(queued.jobId);
    expect((await jobRow(queued.jobId)).status).toBe("completed");
  });

  it("blocks queued work before the handler reads records if the requester loses a required permission", async () => {
    const member = await createUser();
    await addMember(org.id, member.id, "member");
    const queued = await dispatchCapabilityJob(ctxFor(member, org, "member"), {
      agentRole: "crm_manager",
      capability: "crm_quality_review",
      title: "Review CRM quality",
      deferKick: true,
    });
    await withSystem((db) => db.query(
      `insert into member_permission_overrides (org_id, user_id, permission, effect)
       values ($1, $2, 'contacts.view', 'revoke')`,
      [org.id, member.id],
    ));

    await runWorkJob(queued.jobId);

    expect(await jobRow(queued.jobId)).toMatchObject({
      status: "blocked",
      failure_code: "permission_revoked",
      failure_message: expect.stringMatching(/no longer has the permissions.*Nothing was executed/),
    });
    const events = await withSystem((db) => db.query<{ message: string }>(
      "select message from ai_work_events where job_id = $1 order by id",
      [queued.jobId],
    ));
    expect(events.rows.map((event) => event.message).join(" ")).toMatch(/Nothing was executed/);
  });

  it("saves paused research as waiting and moves already queued research back to waiting", async () => {
    await setAgent("lead_hunter", "mode = 'paused'");
    const waiting = await createResearchRequest(ctx(), { prompt: "Find 3 independent dental clinics in Singapore", campaignType: "business" }, { deferKick: true });
    expect(waiting).toMatchObject({ status: "waiting_for_agent", jobId: null });
    const waitingRow = await withSystem((db) => db.query<{ failure_reason: string }>("select failure_reason from lead_research_requests where id = $1", [waiting.requestId]));
    expect(waitingRow.rows[0].failure_reason).toMatch(/paused/);
    await expect(retryResearchRequest(ctx(), waiting.requestId)).rejects.toMatchObject({ code: "agent_unavailable", message: expect.stringMatching(/paused/) });

    await normal();
    const queued = await createResearchRequest(ctx(), { prompt: "Find 2 roofing contractors in Austin", campaignType: "business" }, { deferKick: true });
    await setAgent("lead_hunter", "mode = 'paused'");
    await runWorkJob(queued.jobId as string);
    const saved = await withSystem((db) => db.query<{ status: string; failure_reason: string }>("select status, failure_reason from lead_research_requests where id = $1", [queued.requestId]));
    expect(saved.rows[0]).toMatchObject({ status: "waiting_for_agent", failure_reason: expect.stringMatching(/paused/) });
  });

  it("keeps another member's work outside the caller's stop and retry permissions", async () => {
    const member = await createUser();
    await addMember(org.id, member.id, "member");
    const other = ctxFor(member, org, "member");
    const queued = await dispatchCapabilityJob(ctx(), {
      agentRole: "crm_manager", capability: "crm_quality_review", title: "Owner CRM review", deferKick: true,
    });
    await expect(cancelWorkJob(other, queued.jobId)).rejects.toMatchObject({ code: "forbidden" });
    expect(await cancelWorkJob(ctx(), queued.jobId)).toBe("cancelled");
    await expect(retryWorkJobForUser(other, queued.jobId)).rejects.toMatchObject({ code: "forbidden" });
    expect((await jobRow(queued.jobId)).status).toBe("cancelled");
  });

  it("unblocks the research queue when the requester loses access before the worker starts", async () => {
    const admin = await createUser();
    await addMember(org.id, admin.id, "admin");
    const queued = await createResearchRequest(ctxFor(admin, org, "admin"), {
      prompt: "Find 2 roofing contractors in Austin",
      campaignType: "business",
    }, { deferKick: true });
    expect(queued.jobId).toBeTruthy();
    await withSystem((db) => db.query(
      "update organization_memberships set role = 'member' where org_id = $1 and user_id = $2",
      [org.id, admin.id],
    ));

    await runWorkJob(queued.jobId!);
    const job = await jobRow(queued.jobId!);
    expect(job).toMatchObject({ status: "blocked", failure_code: "permission_revoked" });
    const saved = await withSystem((db) => db.query(
      "select status, failure_reason, agent_run_id from lead_research_requests where org_id = $1 and id = $2",
      [org.id, queued.requestId],
    ));
    expect(saved.rows[0]).toEqual({ status: "waiting_for_agent", failure_reason: job.failure_message, agent_run_id: null });
    const demoted = ctxFor(admin, org, "member");
    expect(await getWorkJobView(demoted, queued.jobId!)).toMatchObject({ canRetry: false });
    await expect(retryWorkJobForUser(demoted, queued.jobId!)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("queues the linked research request again when retrying a cancelled Work Board job", async () => {
    const queued = await createResearchRequest(ctx(), {
      prompt: "Find 2 independent dental clinics in Singapore",
      campaignType: "business",
    }, { deferKick: true });
    expect(queued.jobId).toBeTruthy();
    expect(await cancelWorkJob(ctx(), queued.jobId!)).toBe("cancelled");

    const retried = await withSystem((db) => retryWorkJob(db, { jobId: queued.jobId!, orgId: org.id }));
    expect(retried).toBe(true);
    const saved = await withSystem((db) => db.query(
      "select status, failure_reason, completed_at from lead_research_requests where org_id = $1 and id = $2",
      [org.id, queued.requestId],
    ));
    expect(saved.rows[0]).toEqual({ status: "queued", failure_reason: null, completed_at: null });
    await cancelWorkJob(ctx(), queued.jobId!);
  });

  it("records a skipped schedule while paused and creates a real durable job after resume", async () => {
    const saved = await saveSchedule(ctx(), { capability: "proactive_review", cadence: "daily", enabled: true });
    const now = new Date("2026-10-26T10:00:00.000Z");
    const makeDue = () => withSystem((db) => db.query("update ai_work_schedules set next_run_at = $2, last_skipped_reason = null where id = $1", [saved.id, now.toISOString()]));
    await makeDue();
    const before = await jobCount();
    await setAgent("operations_manager", "mode = 'paused'");
    const skipped = await runDueSchedules({ now });
    expect(skipped.created).toBe(0);
    expect(skipped.skipped).toBeGreaterThanOrEqual(1);
    expect(await jobCount()).toBe(before);
    const view = (await listSchedules(ctx())).find((schedule) => schedule.id === saved.id);
    expect(view?.lastSkippedReason).toBe("automation_agent_paused");
    expect(new Date(view!.nextRunAt).getTime()).toBeGreaterThan(now.getTime());

    await normal();
    await makeDue();
    const run = await runDueSchedules({ now });
    expect(run.created).toBe(1);
    expect((await waitForJob(run.jobIds[0])).status).toBe("completed");
    expect((await listSchedules(ctx())).find((schedule) => schedule.id === saved.id)?.lastSkippedReason).toBeNull();
  }, 30000);

  it("does not create a trigger job for an event while the employee is paused", async () => {
    const trigger = await saveTrigger(ctx(), { eventType: "appointment.cancelled", enabled: true });
    expect(trigger.enabled).toBe(true);
    await withSystem((db) => db.query("insert into crm_events (org_id, type, entity_type, payload, dedupe_key, actor_kind) values ($1, 'appointment.cancelled', 'appointment', '{}'::jsonb, $2, 'system')", [org.id, `gate-${crypto.randomUUID()}`]));
    const before = await jobCount();
    await setAgent("appointment_setter", "mode = 'paused'");
    const skipped = await runDueTriggers({ limit: 5 });
    expect(skipped.created).toBe(0);
    expect(skipped.skipped).toBeGreaterThanOrEqual(1);
    expect(await jobCount()).toBe(before);
  }, 30000);

  it("runs appointment triggers on the bound Growth Partner and checks the current operator before resuming work", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const ownerCtx = tenant.ownerCtx;
    const { ctx: admin } = await tenant.member("admin");
    const restrictedAdmin = {
      ...admin,
      can: (permission: Parameters<typeof admin.can>[0]) => permission !== "appointments.view" && admin.can(permission),
    };
    const trigger = await saveTrigger(ownerCtx, { eventType: "appointment.cancelled", enabled: false });
    const schedule = await saveSchedule(ownerCtx, { capability: "appointment_review", cadence: "daily", enabled: false });
    await expect(setTriggerEnabled(restrictedAdmin, trigger.id, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(setScheduleEnabled(restrictedAdmin, schedule.id, true)).rejects.toMatchObject({ code: "forbidden" });
    expect(await listTriggers(ownerCtx)).toMatchObject([{ id: trigger.id, employeeRole: "growth_partner", enabled: false }]);
    expect(await listSchedules(ownerCtx)).toMatchObject([{ id: schedule.id, employeeRole: "growth_partner", enabled: false }]);

    await setTriggerEnabled(ownerCtx, trigger.id, true);
    await withSystem((db) => db.query(
      `insert into crm_events (org_id, type, entity_type, payload, dedupe_key, actor_kind)
       values ($1, 'appointment.cancelled', 'appointment', '{}'::jsonb, $2, 'system')`,
      [tenant.org.id, crypto.randomUUID()],
    ));
    const tick = await runDueTriggers();
    expect(tick.created).toBe(1);
    expect((await waitForJob(tick.jobIds[0])).status).toBe("completed");
    expect(await tenant.legacyAgentRowCount()).toBe(0);
    await setTriggerEnabled(restrictedAdmin, trigger.id, false);
    expect(await listTriggers(ownerCtx)).toMatchObject([{ id: trigger.id, enabled: false }]);
  });

  it("ignores an online unbound Partner for new schedules and triggers and keeps existing assignments after binding", async () => {
    const mixed = await createOrg();
    await addMember(mixed.id, owner.id, "owner");
    const mixedCtx = ctxFor(owner, mixed, "owner");
    const setterId = await agentId(mixed.id, "appointment_setter");
    const orphanId = await withSystem(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `insert into agent_instances (org_id, role_key, display_name)
         values ($1, 'growth_partner', 'AI Growth Partner') returning id`, [mixed.id],
      );
      for (const [role, id] of [["appointment_setter", setterId], ["growth_partner", rows[0].id]] as const) {
        await createConfigVersion(db, {
          orgId: mixed.id, agentId: id, settings: defaultSettings(role), source: "onboarding", userId: owner.id, apply: true,
        });
        await db.query("update agent_instances set status = 'online', enabled = true where id = $1", [id]);
      }
      return rows[0].id;
    });
    expect(await withSystem((db) => jobGate(db, { orgId: mixed.id, agentId: orphanId })))
      .toMatchObject({ allowed: false, reason: "agent_not_ready" });
    const trigger = await saveTrigger(mixedCtx, { eventType: "appointment.cancelled", enabled: false });
    expect(await listTriggers(mixedCtx)).toMatchObject([{ id: trigger.id, employeeRole: "appointment_setter" }]);
    const saved = await saveSchedule(mixedCtx, {
      capability: "appointment_review", cadence: "daily", enabled: false, expectedExistingSchedule: null,
    });
    const [existing] = await listSchedules(mixedCtx);
    expect(existing).toMatchObject({ id: saved.id, employeeRole: "appointment_setter" });

    await withSystem((db) => db.query(
      "insert into ai_growth_partners (org_id, runtime_agent_instance_id, status) values ($1, $2, 'configured')",
      [mixed.id, orphanId],
    ));
    await saveSchedule(mixedCtx, {
      capability: "appointment_review", cadence: "weekly", enabled: false,
      expectedExistingSchedule: { id: saved.id, updatedAt: existing.updatedAt },
    });
    expect(await listSchedules(mixedCtx)).toMatchObject([{ id: saved.id, employeeRole: "appointment_setter", cadence: "weekly" }]);
    expect(await listTriggers(mixedCtx)).toMatchObject([{ id: trigger.id, employeeRole: "appointment_setter" }]);
  });

  it("keeps an existing trigger on its original runtime without allowing two reviews of the same event", async () => {
    const mixed = await createOrg();
    await addMember(mixed.id, owner.id, "owner");
    const mixedCtx = ctxFor(owner, mixed, "owner");
    const eventType = "appointment.rescheduled";
    const ready = async (id: string, role: "appointment_setter" | "growth_partner") => withSystem(async (db) => {
      await createConfigVersion(db, {
        orgId: mixed.id, agentId: id, settings: defaultSettings(role), source: "onboarding", userId: owner.id, apply: true,
      });
      await db.query("update agent_instances set status = 'online', enabled = true where org_id = $1 and id = $2", [mixed.id, id]);
    });
    await ready(await agentId(mixed.id, "appointment_setter"), "appointment_setter");
    const legacy = await saveTrigger(mixedCtx, { eventType, enabled: true });
    const partnerId = await withSystem((db) => ensureGrowthPartnerRuntime(mixed.id, db));
    await ready(partnerId, "growth_partner");

    await expect(saveTrigger(mixedCtx, { eventType, enabled: true })).rejects.toMatchObject({ code: "conflict" });
    await expect(saveTrigger(mixedCtx, { eventType, enabled: false })).rejects.toMatchObject({ code: "conflict" });
    expect(await listTriggers(mixedCtx)).toMatchObject([{ id: legacy.id, employeeRole: "appointment_setter", enabled: true }]);

    // The old per-agent unique key permits both rows, even when both are active.
    const duplicate = await withSystem((db) => db.query<{ id: string }>(
      `insert into ai_work_triggers (org_id, agent_instance_id, created_by, capability, event_type, enabled)
       values ($1, $2, $3, 'appointment_review', $4, false) returning id`,
      [mixed.id, partnerId, owner.id, eventType],
    ));
    const partnerTrigger = duplicate.rows[0].id;
    await expect(setTriggerEnabled(mixedCtx, partnerTrigger, true)).rejects.toMatchObject({ code: "conflict" });
    await withSystem(async (db) => {
      await db.query("update ai_work_triggers set enabled = true where id = $1", [partnerTrigger]);
      await db.query(
        `insert into crm_events (org_id, type, entity_type, payload, dedupe_key, actor_kind)
         values ($1, $2, 'appointment', '{}'::jsonb, $3, 'system')`,
        [mixed.id, eventType, crypto.randomUUID()],
      );
    });
    expect((await runDueTriggers()).created).toBe(0);
    expect((await listTriggers(mixedCtx)).filter((row) => row.enabled)).toHaveLength(2);
    await setTriggerEnabled(mixedCtx, partnerTrigger, false);
    const tick = await runDueTriggers();
    expect(tick.created).toBe(1);
    expect((await waitForJob(tick.jobIds[0])).status).toBe("completed");
    expect(await listTriggers(mixedCtx)).toContainEqual(expect.objectContaining({ id: legacy.id, lastJobId: tick.jobIds[0] }));
    expect((await runDueTriggers()).created).toBe(0);
    await setTriggerEnabled(mixedCtx, legacy.id, false);
    await setTriggerEnabled(mixedCtx, partnerTrigger, true);
    await expect(setTriggerEnabled(mixedCtx, legacy.id, true)).rejects.toMatchObject({ code: "conflict" });
    expect((await runDueTriggers()).created).toBe(0);
  });
});
