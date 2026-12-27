import { describe, expect, it, vi } from "vitest";
import { createResearchAction, retryResearchAction } from "@/app/actions/leads";
import { TOOL_INVENTORY_CONTRACT } from "@/lib/hermes-tool-inventory";
import { getGrowthPartnerControlState, getGrowthPartnerConversationPage } from "@/server/ai-growth-partner/service";
import { getDashboard } from "@/server/queries/dashboard";
import { boardAbilities } from "@/server/workforce/board-abilities";
import { loadLaunchFactsForOrg } from "@/server/setup/launch-readiness";
import { withSystem } from "@/server/db";
import { createResearchRequest, listResearchRequests } from "@/server/leads/service";
import { cancelWorkJob, getWorkJobView, retryWorkJobForUser } from "@/server/workforce/jobs";
import { runWorkJob } from "@/server/workforce/work-runner";
import { automationGate } from "@/server/automation/gate";
import { defaultSettings } from "@/server/workforce/compiler";
import { createConfigVersion, ensureAgentInstances, getAgentByRole, getGrowthPartnerAvailability, integrationRuntimeSummary, listAgents } from "@/server/workforce/service";
import { createGrowthPartnerOnlyTenant, createLegacySixRoleTenant, type GrowthPartnerOnlyTenant } from "./support/growth-partner-tenant";

const { kick, requireContext } = vi.hoisted(() => ({ kick: vi.fn(), requireContext: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/tenancy/context", async (original) => ({
  ...(await original<typeof import("@/server/tenancy/context")>()),
  requireOrgContextOrThrow: requireContext,
}));
vi.mock("@/server/workforce/work-kick", async (original) => ({
  ...(await original<typeof import("@/server/workforce/work-kick")>()),
  kickWorkJob: kick,
}));

// Recorded database evidence only. Nothing resolves a secret or opens a provider connection.
async function recordHealthyRuntime(tenant: GrowthPartnerOnlyTenant) {
  return withSystem(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      "insert into integration_credentials (org_id, provider, label, ciphertext, fingerprint) values ($1, 'hermes', 'fixture', 'x', 'f') returning id",
      [tenant.org.id],
    );
    await db.query(
      `update agent_instances set last_health_ok = true, last_health_check_at = now(), credential_id = $2,
              hermes_profile = $3, tool_inventory_contract = $4, tool_inventory_digest = $5,
              tool_inventory_tool_count = 5, tool_inventory_verified_at = now(), tool_inventory_expires_at = now() + interval '2 minutes'
        where id = $1 and org_id = $6`,
      [tenant.runtimeAgentId, rows[0].id, `c-test-${tenant.org.id}`, TOOL_INVENTORY_CONTRACT, "a".repeat(64), tenant.org.id],
    );
    return rows[0].id;
  });
}

describe("Partner availability on Leads and Appointments", () => {
  it("evaluates only the active profile's allowed actions for the current Work Board", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const ctx = tenant.ownerCtx;
    const read = async () => (await boardAbilities(ctx)).get("growth_partner");
    expect((await read())?.has("crm_quality_review")).toBe(true);
    await withSystem((db) => db.query(
      `update agent_config_versions v set settings = jsonb_set(v.settings, '{disabledTools}', '["crm.read"]'::jsonb)
       from agent_instances a where a.id = $1 and v.id = a.active_config_version_id`, [tenant.runtimeAgentId],
    ));
    const allowed = await read();
    expect(allowed?.has("crm_quality_review")).toBe(false);
    expect(allowed?.has("lead_generation_review")).toBe(true);
    expect((await boardAbilities({ ...ctx, can: () => false })).size).toBe(0);
    const other = await createGrowthPartnerOnlyTenant();
    expect((await boardAbilities({ ...ctx, user: other.ownerCtx.user })).size).toBe(0);
  });

  it("never auto-starts a saved request and rechecks both start and retry on the server", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const ctx = tenant.ownerCtx;
    requireContext.mockResolvedValue(ctx);
    const prompt = "Find independent dental clinics in Singapore";
    expect((await getGrowthPartnerAvailability(ctx, "lead_research")).ready).toBe(false);
    await recordHealthyRuntime(tenant);
    const scope = { workspaceId: ctx.org.orgId, viewerId: ctx.user.id };
    const saved = await createResearchAction(scope, prompt, "business", "save");
    if (!saved.ok) throw new Error(saved.error);
    expect(saved.data).toMatchObject({ status: "waiting_for_agent", jobId: null });
    await withSystem((db) => db.query("update ai_growth_partners set status = 'paused' where org_id = $1", [tenant.org.id]));
    const stale = await createResearchAction(scope, prompt, "business", "run");
    expect(stale).toMatchObject({ ok: true, data: { status: "waiting_for_agent", jobId: null } });
    expect((await retryResearchAction(scope, saved.data.requestId)).ok).toBe(false);
    const held = await withSystem((db) => db.query(
      "select count(*)::int as jobs from ai_work_jobs where org_id = $1", [tenant.org.id],
    ));
    expect(held.rows[0]).toEqual({ jobs: 0 });
    expect(kick).not.toHaveBeenCalled();
    await withSystem((db) => db.query("update ai_growth_partners set status = 'configured' where org_id = $1", [tenant.org.id]));
    requireContext.mockResolvedValue({ ...ctx, can: (permission: Parameters<typeof ctx.can>[0]) => permission !== "agents.use" && ctx.can(permission) });
    expect((await createResearchAction(scope, prompt, "business", "run")).ok).toBe(false);
    expect((await retryResearchAction(scope, saved.data.requestId)).ok).toBe(false);
    expect(kick).not.toHaveBeenCalled();
    requireContext.mockResolvedValue(ctx);
    expect((await retryResearchAction(scope, saved.data.requestId)).ok).toBe(true);
    expect(await createResearchAction(scope, prompt, "business", "run")).toMatchObject({ ok: true, data: { status: "queued", jobId: expect.any(String) } });
    expect(kick).toHaveBeenCalledTimes(2);
  });

  it("shows a healthy but mode-paused runtime as paused on the Work Board without hiding migration review", async () => {
    const tenant = await createGrowthPartnerOnlyTenant({ mode: "paused" });
    await recordHealthyRuntime(tenant);
    const read = () => getGrowthPartnerControlState(tenant.ownerCtx);
    expect(await integrationRuntimeSummary(tenant.ownerCtx)).toMatchObject({ value: "Paused" });
    expect(await read()).toMatchObject({
      status: "paused", runtimeEnabled: true, runtimeStatus: "online", runtimeHealthOk: true,
    });
    await withSystem((db) => db.query(
      "update agent_instances set mode = 'approval_required' where id = $1 and org_id = $2",
      [tenant.runtimeAgentId, tenant.org.id],
    ));
    expect(await read()).toMatchObject({ status: "configured" });
    await withSystem(async (db) => {
      await db.query("update agent_instances set mode = 'paused' where id = $1 and org_id = $2", [tenant.runtimeAgentId, tenant.org.id]);
      await db.query("update ai_growth_partners set status = 'migration_required' where org_id = $1", [tenant.org.id]);
    });
    expect(await read()).toMatchObject({ status: "migration_required" });
    expect(await integrationRuntimeSummary(tenant.ownerCtx)).toMatchObject({ value: "Needs attention" });
  });

  it("does not count a detached, logically paused or hidden profile as connected on Integrations", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    await recordHealthyRuntime(tenant);
    const ctx = tenant.ownerCtx;
    expect(await integrationRuntimeSummary(ctx)).toMatchObject({ value: "Ready" });
    for (const denied of ["agents.use", "integrations.view"]) {
      expect(await integrationRuntimeSummary({ ...ctx, can: (key) => key !== denied && ctx.can(key) })).toBeNull();
    }
    const other = await createGrowthPartnerOnlyTenant({ conversation: "none" });
    expect(await integrationRuntimeSummary({ ...ctx, user: other.ownerCtx.user })).toMatchObject({ value: "Not set up" });
    await withSystem((db) => db.query("update ai_growth_partners set status = 'paused' where org_id = $1", [tenant.org.id]));
    expect(await integrationRuntimeSummary(ctx)).toMatchObject({ value: "Paused" });
    await recordHealthyRuntime(other);
    await withSystem((db) => db.query("update ai_growth_partners set runtime_agent_instance_id = null where org_id = $1", [other.org.id]));
    expect(await integrationRuntimeSummary(other.ownerCtx)).toMatchObject({ value: "Needs attention" });
    expect((await getGrowthPartnerAvailability(other.ownerCtx, "chat")).ready).toBe(false);
  });

  it("blocks Work Board retries and queued work when only the logical Partner is paused", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    await recordHealthyRuntime(tenant);
    const ctx = tenant.ownerCtx;
    const orgId = tenant.org.id;
    const actor = { orgId, agentId: tenant.runtimeAgentId };
    const setStatus = (status: string) => withSystem((db) => db.query(
      "update ai_growth_partners set status = $2 where org_id = $1", [orgId, status],
    ));
    const saved = await createResearchRequest(ctx, {
      prompt: "Find independent dental clinics in Singapore", campaignType: "business",
    }, { deferKick: true, portalIntent: "run" });
    const jobId = saved.jobId;
    if (!jobId) throw new Error("Expected a queued Partner research job");
    const read = async () => (await withSystem((db) => db.query(
      `select j.status as job, j.failure_code, r.status as request, r.agent_run_id,
              (select count(*)::int from usage_events where org_id = j.org_id and kind = 'lead_research') as charges
         from ai_work_jobs j join lead_research_requests r on r.org_id = j.org_id and r.work_job_id = j.id
        where j.org_id = $1 and j.id = $2`, [orgId, jobId],
    ))).rows[0];
    kick.mockClear();
    expect(await cancelWorkJob(ctx, jobId)).toBe("cancelled");
    await setStatus("paused");
    expect(await getWorkJobView(ctx, jobId)).toMatchObject({ canRetry: false });
    await expect(retryWorkJobForUser(ctx, jobId)).rejects.toMatchObject({ code: "agent_unavailable", message: expect.stringMatching(/paused/) });
    expect(await read()).toMatchObject({ job: "cancelled", request: "cancelled", charges: 0 });
    for (const scope of ["job", "reply", "followup", "outbound"] as const) {
      expect(await withSystem((db) => automationGate(db, { ...actor, scope }))).toMatchObject({ decision: "blocked", reason: "agent_paused" });
    }
    await setStatus("migration_required");
    await expect(retryWorkJobForUser(ctx, jobId)).rejects.toMatchObject({ code: "agent_unavailable" });
    expect(kick).not.toHaveBeenCalled();
    await setStatus("configured");
    expect(await getWorkJobView(ctx, jobId)).toMatchObject({ canRetry: true });
    await retryWorkJobForUser(ctx, jobId);
    expect(kick).toHaveBeenCalledExactlyOnceWith(jobId);
    expect(await read()).toMatchObject({ job: "queued", request: "queued" });
    await setStatus("paused");
    await runWorkJob(jobId);
    expect(await read()).toMatchObject({
      job: "blocked", failure_code: "automation_agent_paused", request: "waiting_for_agent", agent_run_id: null, charges: 0,
    });
  });

  it("requires verified evidence on the bound runtime and respects membership, permissions and revocation", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const ctx = tenant.ownerCtx;
    expect(await getGrowthPartnerAvailability(ctx, "lead_research")).toEqual({ ready: false, status: "setup_required" });
    const credentialId = await recordHealthyRuntime(tenant);
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({ status: "configured", runtimeCheck: "verified" });
    expect((await getGrowthPartnerConversationPage(ctx))?.conversation.sendBlocker).toBeNull();
    expect((await getDashboard(ctx)).partnerConnectionVerified).toBe(true);
    expect(await getGrowthPartnerAvailability(ctx, "lead_research")).toEqual({ ready: true, status: "online" });
    expect(await getGrowthPartnerAvailability(ctx, "chat")).toEqual({ ready: true, status: "online" });
    const other = await createLegacySixRoleTenant();
    expect((await getGrowthPartnerAvailability({ ...ctx, user: other.ownerCtx.user }, "chat")).ready).toBe(false);
    expect((await getGrowthPartnerAvailability({ ...ctx, can: () => false }, "lead_research")).ready).toBe(false);
    await withSystem((db) => db.query("update integration_credentials set revoked_at = now() where id = $1", [credentialId]));
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({ status: "setup_required", runtimeCheck: "unverified" });
    expect((await getGrowthPartnerConversationPage(ctx))?.conversation.sendBlocker).toBe("connection");
    const dashboard = await getDashboard(ctx);
    expect(dashboard.partnerConnectionVerified).toBe(false);
    expect(dashboard.setup.find((entry) => entry.key === "agent")?.done).toBe(false);
    expect(await integrationRuntimeSummary(ctx)).toMatchObject({ value: "Needs attention" });
    expect((await getGrowthPartnerAvailability(ctx, "chat")).ready).toBe(false);
    expect(await tenant.legacyAgentRowCount()).toBe(0);
  });

  it("recognizes a revoked credential reference even if the profile still reports a healthy check", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    await recordHealthyRuntime(tenant);
    const referenceId = await withSystem(async (db) => {
      const ref = await db.query<{ id: string }>(
        `insert into credential_references (org_id, provider, store, vault_secret_id, label, fingerprint)
         values ($1, 'hermes', 'test_memory', gen_random_uuid(), 'fixture', 'aabbccdd11223344') returning id`, [tenant.org.id],
      );
      const cred = await db.query<{ id: string }>(
        `insert into integration_credentials (org_id, provider, label, ciphertext, fingerprint, credential_reference_id)
         values ($1, 'hermes', 'referenced fixture', $2, 'aabbccdd11223344', $3) returning id`,
        [tenant.org.id, `vault-ref:${ref.rows[0].id}`, ref.rows[0].id],
      );
      await db.query("update agent_instances set credential_id = $2 where id = $1", [tenant.runtimeAgentId, cred.rows[0].id]);
      return ref.rows[0].id;
    });
    const setup = async () => (await loadLaunchFactsForOrg(tenant.org.id))?.growthPartner?.runtimeReady;
    expect(await setup()).toBe(true);
    await withSystem((db) => db.query("update credential_references set revoked_at = now() where id = $1", [referenceId]));
    expect(await setup()).toBe(false);
    expect(await getGrowthPartnerControlState(tenant.ownerCtx)).toMatchObject({ runtimeCheck: "unverified", status: "setup_required" });
    expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBe("connection");
    expect(await integrationRuntimeSummary(tenant.ownerCtx)).toMatchObject({ value: "Needs attention" });
  });

  it("distinguishes a first connection from an approved change awaiting profile sync", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const ctx = tenant.ownerCtx;
    const blocker = async () => (await getGrowthPartnerConversationPage(ctx))?.conversation.sendBlocker;
    const setup = async () => (await loadLaunchFactsForOrg(tenant.org.id))?.growthPartner;
    await recordHealthyRuntime(tenant);
    const setRuntime = (status: string, health: boolean | null) => withSystem((db) => db.query(
      "update agent_instances set status = $2, last_health_ok = $3 where id = $1", [tenant.runtimeAgentId, status, health],
    ));
    await setRuntime("provisioning", null);
    expect(await blocker()).toBe("setup");
    expect(await setup()).toMatchObject({ runtimeReady: false, syncPending: false });
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({ status: "provisioning", runtimeCheck: "unverified" });

    // A manual connection records its version. Approval moves it back to
    // provisioning with no automatic worker to pick up the new configuration.
    await setRuntime("online", true);
    await withSystem(async (db) => {
      await db.query("update agent_instances set hermes_profile_config_version_id = active_config_version_id where id = $1", [tenant.runtimeAgentId]);
      const settings = defaultSettings("growth_partner");
      const result = await createConfigVersion(db, {
        orgId: tenant.org.id, agentId: tenant.runtimeAgentId, source: "client_edit", userId: tenant.owner.id, apply: true,
        settings: { ...settings, tone: settings.tone === "professional" ? "friendly" : "professional" },
      });
      expect(result.status).toBe("applied");
    });
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({
      runtimeStatus: "provisioning", runtimeHealthOk: null, runtimeCheck: "sync_pending", behaviorProfile: { runtimeSyncStatus: "pending" },
    });
    expect(await blocker()).toBe("sync");
    expect(await setup()).toMatchObject({ runtimeReady: false, syncPending: true });
    await setRuntime("setup_required", false);
    expect(await blocker()).toBe("sync");
    await withSystem((db) => db.query("update ai_growth_partners set status = 'paused' where org_id = $1", [tenant.org.id]));
    expect(await blocker()).toBe("partner_paused");
    await withSystem((db) => db.query("update ai_growth_partners set status = 'configured' where org_id = $1", [tenant.org.id]));
    await setRuntime("disabled", null);
    expect(await blocker()).toBe("setup");
    expect(await setup()).toMatchObject({ runtimeReady: false, syncPending: false });
  });

  it("keeps Setup, Integrations and the Control Center aligned while a new profile is syncing", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    await recordHealthyRuntime(tenant);
    const ctx = tenant.ownerCtx;
    const setup = async () => (await loadLaunchFactsForOrg(tenant.org.id))?.growthPartner?.runtimeReady;
    expect(await setup()).toBe(true);
    await withSystem(async (db) => {
      const next = await db.query<{ id: string }>(
        `insert into agent_config_versions (org_id, agent_instance_id, version, settings, summary, compiled_instructions, policy_version, source, status)
         values ($1, $2, (select coalesce(max(version), 0) + 1 from agent_config_versions where agent_instance_id = $2),
           '{}', 'fixture version', '# fixture', 'fixture', 'onboarding', 'applied') returning id`,
        [tenant.org.id, tenant.runtimeAgentId],
      );
      await db.query("update agent_instances set hermes_profile_config_version_id = active_config_version_id, active_config_version_id = $2 where id = $1",
        [tenant.runtimeAgentId, next.rows[0].id]);
    });
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({ status: "setup_required", runtimeCheck: "sync_pending" });
    expect((await getGrowthPartnerConversationPage(ctx))?.conversation.sendBlocker).toBe("sync");
    expect(await integrationRuntimeSummary(ctx)).toMatchObject({ value: "Needs attention" });
    expect((await getGrowthPartnerAvailability(ctx, "chat")).ready).toBe(false);
    expect(await setup()).toBe(false);
    await withSystem((db) => db.query("update agent_instances set hermes_profile_config_version_id = active_config_version_id where id = $1", [tenant.runtimeAgentId]));
    expect(await setup()).toBe(true);
    expect(await getGrowthPartnerControlState(ctx)).toMatchObject({ status: "configured", runtimeCheck: "verified" });
    expect((await getGrowthPartnerConversationPage(ctx))?.conversation.sendBlocker).toBeNull();
  });

  it("does not treat an absent conversation or a missing active Business Brain as ready", async () => {
    for (const options of [{ conversation: "none" }, { brain: "none" }] as const) {
      const tenant = await createGrowthPartnerOnlyTenant(options);
      await recordHealthyRuntime(tenant);
      expect((await getGrowthPartnerAvailability(tenant.ownerCtx, "lead_research")).ready).toBe(false);
      expect((await getGrowthPartnerAvailability(tenant.ownerCtx, "chat")).ready).toBe(false);
    }
  });

  it("keeps legacy prerequisites separate and never substitutes another profile in a mixed workspace", async () => {
    const legacy = await createLegacySixRoleTenant();
    expect((await getGrowthPartnerAvailability(legacy.ownerCtx, "lead_research")).ready).toBe(false);
    const tenant = await createGrowthPartnerOnlyTenant();
    const ctx = tenant.ownerCtx;
    await recordHealthyRuntime(tenant);
    await withSystem(async (db) => {
      await ensureAgentInstances(tenant.org.id, db);
      await db.query("update agent_instances set status = 'online', enabled = true where org_id = $1 and role_key <> 'growth_partner'", [tenant.org.id]);
    });
    expect(await listAgents(tenant.owner.id, tenant.org.id)).toHaveLength(6);
    const hunter = await getAgentByRole(tenant.owner.id, tenant.org.id, "lead_hunter");
    expect(hunter?.readiness_extras?.requirements).toContainEqual(expect.objectContaining({ key: "lead_targeting", blocking: true, met: false }));
    expect((await getGrowthPartnerAvailability(ctx, "lead_research")).ready).toBe(true);
    await withSystem((db) => db.query("insert into automation_pauses (org_id, scope, active) values ($1, 'agency', true)", [tenant.org.id]));
    const retained = await createResearchRequest(ctx, { prompt: "Find roofing companies in Orlando", campaignType: "business" }, { agentRole: "lead_hunter", deferKick: true });
    expect(retained.status).toBe("waiting_for_agent");
    expect((await getGrowthPartnerAvailability(ctx, "lead_research")).ready).toBe(false);
    expect((await getGrowthPartnerAvailability(ctx, "chat")).ready).toBe(true);
    await withSystem((db) => db.query("delete from automation_pauses where org_id = $1", [tenant.org.id]));
    requireContext.mockResolvedValue(ctx);
    expect(await retryResearchAction({ workspaceId: ctx.org.orgId, viewerId: ctx.user.id }, retained.requestId)).toMatchObject({ ok: false, error: expect.stringMatching(/previous profile/) });
    expect(await listResearchRequests(ctx)).toContainEqual(expect.objectContaining({
      id: retained.requestId, retained_profile: true, status: "waiting_for_agent", work_job_id: null,
    }));
    await withSystem((db) => db.query("update ai_growth_partners set status = 'paused' where org_id = $1", [tenant.org.id]));
    expect(await getGrowthPartnerAvailability(ctx, "lead_research")).toEqual({ ready: false, status: "disabled" });
    expect((await getGrowthPartnerAvailability(ctx, "chat")).ready).toBe(false);
  });
});
