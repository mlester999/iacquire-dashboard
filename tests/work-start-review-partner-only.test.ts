import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgContext } from "@/server/tenancy/context";
import { CAPABILITY_KEYS, WORKFORCE_CAPABILITIES } from "@/lib/workforce-capabilities";

const state = vi.hoisted(() => ({ ctx: null as OrgContext | null }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/workforce/workspace-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/workforce/workspace-access")>();
  const { AppError } = await import("@/server/errors");
  return {
    ...actual,
    requireWorkforceContextOrThrow: async () => {
      if (!state.ctx) throw new AppError("unauthenticated", "Sign in to continue.");
      return state.ctx;
    },
  };
});
vi.mock("@/server/workforce/work-kick", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/workforce/work-kick")>()),
  kickWorkJob: vi.fn(),
}));

import { AI_GROWTH_PARTNER_ROLE_KEY, type WorkforceRoleKey } from "@/lib/agents";
import { withSystem } from "@/server/db";
import { createConfigVersion } from "@/server/workforce/service";
import { defaultSettings } from "@/server/workforce/compiler";
import {
  acknowledgeReportAction, createFindingTaskAction, deleteScheduleAction, deleteTriggerAction, saveScheduleAction,
  saveTriggerAction, setScheduleEnabledAction, setTriggerEnabledAction, startReviewAction,
} from "@/app/actions/work";
import { createGrowthPartnerOnlyTenant, createLegacySixRoleTenant } from "./support/growth-partner-tenant";

beforeEach(() => {
  state.ctx = null;
});

describe("Work Board Start review in Partner-only workspaces", () => {
  it("rejects Work Board writes from a tab with a stale account or workspace before mutating anything", async () => {
    const tenant = await createGrowthPartnerOnlyTenant({ name: "Partner stale tab" });
    const ctx = tenant.ownerCtx;
    state.ctx = ctx;
    const valid = { workspaceId: ctx.org.orgId, viewerId: ctx.user.id };
    const recordId = "ab020212-b58e-47a6-9e40-93576f217253";
    for (const stale of [{ ...valid, workspaceId: "old-workspace" }, { ...valid, viewerId: "old-viewer" }]) {
      const writes = await Promise.all([
        startReviewAction("proactive_review", stale),
        saveScheduleAction("proactive_review", "daily", {}, undefined, undefined, null, stale),
        setScheduleEnabledAction(recordId, true, stale),
        deleteScheduleAction(recordId, stale),
        saveTriggerAction("appointment.cancelled", stale),
        setTriggerEnabledAction(recordId, true, stale),
        deleteTriggerAction(recordId, stale),
        acknowledgeReportAction(recordId, stale),
        createFindingTaskAction(recordId, "integration_attention", stale),
      ]);
      for (const result of writes) expect(result).toMatchObject({ ok: false, code: "conflict", error: expect.stringMatching(/workspace changed/) });
    }
    const result = await startReviewAction("proactive_review", valid);
    expect(result).toMatchObject({ ok: true, data: { agentId: tenant.runtimeAgentId } });
  });

  it("keeps a creation request without a preview from pausing an existing trigger or schedule", async () => {
    const tenant = await createGrowthPartnerOnlyTenant({ name: "Partner stale creates" });
    state.ctx = tenant.ownerCtx;
    const schedule = await saveScheduleAction("proactive_review", "daily");
    const trigger = await saveTriggerAction("appointment.cancelled");
    if (!schedule.ok || !trigger.ok) throw new Error("Could not prepare schedule and trigger");
    expect(await setScheduleEnabledAction(schedule.data.id, true)).toMatchObject({ ok: true });
    expect(await setTriggerEnabledAction(trigger.data.id, true)).toMatchObject({ ok: true });
    expect(await saveScheduleAction("proactive_review", "hourly")).toMatchObject({ ok: false, code: "conflict" });
    expect(await saveTriggerAction("appointment.cancelled")).toMatchObject({ ok: false, code: "conflict" });
    const current = await withSystem((db) => db.query(
      `select s.cadence, s.enabled as schedule_on, t.enabled as trigger_on
         from ai_work_schedules s join ai_work_triggers t on t.org_id = s.org_id
        where s.id = $1 and t.id = $2 and s.org_id = $3`, [schedule.data.id, trigger.data.id, tenant.org.id],
    ));
    expect(current.rows).toEqual([{ cadence: "daily", schedule_on: true, trigger_on: true }]);
  });

  it("dispatches every Work Board review to the bound Growth Partner runtime", async () => {
    const tenant = await createGrowthPartnerOnlyTenant({ name: "Partner Start Review" });
    state.ctx = tenant.ownerCtx;
    const definitions = CAPABILITY_KEYS
      .map((key) => WORKFORCE_CAPABILITIES[key])
      .filter((definition) => definition.workBoardAction);

    expect(definitions.length).toBeGreaterThan(0);
    for (const definition of definitions) {
      expect(definition.allowedRoles).toContain(AI_GROWTH_PARTNER_ROLE_KEY);
      const result = await startReviewAction(definition.key);
      if (!result.ok) throw new Error(`Start review for ${definition.key} failed: ${result.error}`);
      expect(result.data.agentId).toBe(tenant.runtimeAgentId);
      const job = await withSystem((db) => db.query<{ agent_instance_id: string; capability: string }>(
        "select agent_instance_id, capability from ai_work_jobs where id = $1 and org_id = $2",
        [result.data.jobId, tenant.org.id],
      ));
      expect(job.rows[0]).toEqual({ agent_instance_id: tenant.runtimeAgentId, capability: definition.key });
    }
  }, 120000);

  it("keeps the legacy six-role route on allowedRoles[0]", async () => {
    const tenant = await createLegacySixRoleTenant({ name: "Legacy Start Review" });
    const definition = WORKFORCE_CAPABILITIES.lead_generation_review;
    const role = definition.allowedRoles[0] as WorkforceRoleKey;
    const agent = await withSystem(async (db) => {
      const row = await db.query<{ id: string }>(
        "select id from agent_instances where org_id = $1 and role_key = $2",
        [tenant.org.id, role],
      );
      if (!row.rows[0]) throw new Error(`Missing legacy ${role} fixture row.`);
      await createConfigVersion(db, {
        orgId: tenant.org.id,
        agentId: row.rows[0].id,
        settings: defaultSettings(role),
        source: "onboarding",
        userId: tenant.owner.id,
        apply: true,
      });
      await db.query("update agent_instances set status = 'online', mode = 'approval_required' where id = $1 and org_id = $2", [row.rows[0].id, tenant.org.id]);
      return row.rows[0].id;
    });
    state.ctx = tenant.ownerCtx;

    const result = await startReviewAction(definition.key);
    if (!result.ok) throw new Error(`Legacy Start review failed: ${result.error}`);
    expect(result.data.agentId).toBe(agent);
    const job = await withSystem((db) => db.query<{ agent_instance_id: string }>(
      "select agent_instance_id from ai_work_jobs where id = $1 and org_id = $2",
      [result.data.jobId, tenant.org.id],
    ));
    expect(job.rows[0]?.agent_instance_id).toBe(agent);
  }, 120000);

  it("returns the readable unavailable error when the bound Partner is paused", async () => {
    const tenant = await createGrowthPartnerOnlyTenant({ name: "Paused Partner Start Review", mode: "paused" });
    state.ctx = tenant.ownerCtx;

    const result = await startReviewAction("performance_snapshot");

    expect(result).toMatchObject({ ok: false, code: "agent_unavailable" });
    if (result.ok) throw new Error("A paused Partner unexpectedly accepted a review.");
    expect(result.error).toMatch(/paused/i);
  }, 120000);
});
