import { describe, expect, it, vi } from "vitest";
import { addLeadCompanyEvidenceAction, createResearchAction, requestCrmImportAction, retryResearchAction, reviewLeadsAction, saveTargetingAction, uploadLeadListAction } from "@/app/actions/leads";
import { GET as exportLeads } from "@/app/api/leads/export/route";
import { LEAD_PAGE_SIZE, leadViewUrl, parseLeadView } from "@/lib/lead-view";
import { WORK_VIEW_CHANGED } from "@/lib/work-view-scope";
import { TARGETING_CHANGED, targetingSchema } from "@/lib/leads-targeting";
import { withSystem } from "@/server/db";
import { getLeadsPage, getTargeting, listLeads, reviewLeads, saveTargeting } from "@/server/leads/service";
import { getDashboard } from "@/server/queries/dashboard";
import { addMember, createOrg, createUser, ctxFor } from "./support/fixtures";

const requireContext = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/tenancy/context", async (original) => ({
  ...(await original<typeof import("@/server/tenancy/context")>()),
  requireOrgContextOrThrow: requireContext,
}));

async function ownerContext() {
  const org = await createOrg();
  const owner = await createUser();
  await addMember(org.id, owner.id, "owner");
  return ctxFor(owner, org, "owner");
}

describe("Leads review queue and CRM handoff", () => {
  it("keeps the dashboard count and oldest pending item reachable past 500 newer decisions", async () => {
    const ctx = await ownerContext();
    const other = await ownerContext();
    await withSystem(async (db) => {
      await db.query(`insert into leads (org_id, business_name, review_status, created_at)
        select $1, 'New decision ' || n, 'rejected', now() from generate_series(1, 501) as n`, [ctx.org.orgId]);
      await db.query(`insert into leads (org_id, business_name, review_status, created_at)
        select $1, 'Older review ' || n, 'pending', now() - interval '1 month' from generate_series(1, $2::int) as n`,
      [ctx.org.orgId, LEAD_PAGE_SIZE]);
      await db.query(`insert into leads (org_id, business_name, review_status, created_at)
        values ($1, 'Last 100% review', 'pending', now() - interval '3 months'),
               ($2, 'Unrelated workspace', 'pending', now())`, [ctx.org.orgId, other.org.orgId]);
    });
    const first = await getLeadsPage(ctx, parseLeadView({ tab: "review" }, false));
    const last = await getLeadsPage(ctx, parseLeadView({ tab: "review", page: "999" }, false));
    expect(first.counts).toEqual({ total: 502 + LEAD_PAGE_SIZE, approved: 0, pending: LEAD_PAGE_SIZE + 1, matching: LEAD_PAGE_SIZE + 1 });
    expect((await getDashboard(ctx)).work.leadReviews).toBe(first.counts.pending);
    expect(first.leads).toHaveLength(LEAD_PAGE_SIZE);
    expect(last.view.page).toBe(2);
    expect(last.leads.map((lead) => lead.business_name)).toEqual(["Last 100% review"]);
    const search = await getLeadsPage(ctx, parseLeadView({ tab: "all", q: "100%" }, false));
    expect(search.leads.map((lead) => lead.business_name)).toEqual(["Last 100% review"]);
    expect(search.counts.matching).toBe(1);
    expect(await reviewLeads(ctx, [last.leads[0].id], "reject")).toBe(1);
    expect((await getLeadsPage(ctx, last.view)).view.page).toBe(1);
  });

  it("maps saved evidence links to the exact unsynced approval cohort and exports that same cohort", async () => {
    const ctx = await ownerContext();
    await withSystem((db) => db.query(`insert into leads (org_id, business_name, review_status, crm_sync_status)
      values ($1, 'Blocked lead', 'approved', 'blocked'),
             ($1, 'Ready lead', 'approved', 'not_synced'),
             ($1, 'Pending approval', 'approved', 'awaiting_approval'),
             ($1, 'Unreviewed lead', 'pending', 'not_synced')`, [ctx.org.orgId]));
    const view = parseLeadView({ tab: "approved", sort: "name" }, false);
    expect(leadViewUrl(view)).toBe("/leads?tab=approved&sort=name");
    const cohort = await getLeadsPage(ctx, view);
    expect(cohort.leads.map((lead) => lead.business_name)).toEqual(["Blocked lead", "Ready lead"]);
    expect(cohort.counts).toEqual({ total: 4, approved: 3, pending: 1, matching: 2 });
    const approved = await getLeadsPage(ctx, parseLeadView({ tab: "all", status: "approved" }, false));
    expect(approved.counts.matching).toBe(3);
    requireContext.mockResolvedValue(ctx);
    const params = new URLSearchParams({ workspaceId: ctx.org.orgId, viewerId: ctx.user.id, status: "approved", sort: "name", handoff: "1" });
    const exported = await exportLeads(new Request(`http://localhost/api/leads/export?${params}`));
    expect(exported.status).toBe(200);
    const csv = await exported.text();
    expect(csv).toContain("Blocked lead");
    expect(csv).toContain("Ready lead");
    expect(csv).not.toContain("Pending approval");
    expect(csv).not.toContain("Unreviewed lead");
    params.append("status", "pending");
    expect((await exportLeads(new Request(`http://localhost/api/leads/export?${params}`))).status).toBe(400);
  });

  it("rejects oversized and stale selections without committing even the matching subset", async () => {
    const ctx = await ownerContext();
    await withSystem((db) => db.query(`insert into leads (org_id, business_name)
      select $1, 'Candidate ' || n from generate_series(1, 201) as n`, [ctx.org.orgId]));
    const pending = (await listLeads(ctx, "pending")).map(({ id }) => id);
    await expect(reviewLeads(ctx, pending, "approve")).rejects.toMatchObject({ code: "invalid_input" });
    expect(await listLeads(ctx, "approved")).toHaveLength(0);
    await reviewLeads(ctx, [pending[0]], "reject");
    await expect(reviewLeads(ctx, [pending[0], pending[1]], "reject")).rejects.toMatchObject({ code: "conflict" });
    expect((await listLeads(ctx, "rejected")).map(({ id }) => id)).toEqual([pending[0]]);
  });

  it("keeps the first editor’s rules and audit entry when a stale form or Partner tries to overwrite them", async () => {
    const ctx = await ownerContext();
    requireContext.mockResolvedValue(ctx);
    const scope = { workspaceId: ctx.org.orgId, viewerId: ctx.user.id };
    const initial = await getTargeting(ctx);
    const saved = { ...initial, industries: ["Roofing"], excluded: ["Competitors"] };
    expect(await saveTargetingAction(scope, saved, initial)).toEqual({ ok: true, data: saved });
    const stale = { ...initial, industries: ["Dental"] };
    expect(await saveTargetingAction(scope, stale, initial)).toMatchObject({ ok: false, code: "conflict", error: TARGETING_CHANGED });
    await expect(saveTargeting(ctx, stale, initial)).rejects.toMatchObject({ code: "conflict" });
    expect(await getTargeting(ctx)).toEqual(saved);
    // A retry after a lost response is harmless when the entire draft matches.
    expect(await saveTargetingAction(scope, saved, initial)).toEqual({ ok: true, data: saved });
    const edits = await withSystem((db) => db.query(
      "select id from audit_logs where org_id = $1 and action = 'leads.targeting_saved'", [ctx.org.orgId],
    ));
    expect(edits.rows).toHaveLength(1);
  });

  it("allows exactly one of two competing first saves", async () => {
    const ctx = await ownerContext();
    const baseline = await getTargeting(ctx);
    const drafts = ["First", "Second"].map((keyword) => ({ ...baseline, keywords: [keyword] }));
    const attempts = await Promise.allSettled(drafts.map((draft) => saveTargeting(ctx, draft, baseline)));
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    expect(await getTargeting(ctx)).toEqual(drafts[attempts.findIndex((result) => result.status === "fulfilled")]);
  });

  it("validates full targeting lists before writing any rules", async () => {
    const ctx = await ownerContext();
    requireContext.mockResolvedValue(ctx);
    const scope = { workspaceId: ctx.org.orgId, viewerId: ctx.user.id };
    const initial = await getTargeting(ctx);
    const tags = Array.from({ length: 31 }, (_, i) => "tag " + i);
    const valid = { ...initial, excluded: tags.slice(0, 30), industries: tags.slice(0, 15), regions: tags.slice(0, 20) };
    expect(await saveTargetingAction(scope, valid, initial)).toMatchObject({ ok: true });
    for (const invalid of [{ excluded: tags }, { industries: tags.slice(0, 16) }, { regions: tags.slice(0, 21) }, { keywords: ["x".repeat(121)] }]) {
      expect(await saveTargetingAction(scope, invalid, valid)).toMatchObject({ ok: false, code: "invalid_input" });
    }
    expect(await getTargeting(ctx)).toEqual(valid);
  });

  it.each(["workspaceId", "viewerId"] as const)("refuses all stale lead submissions and exports when %s changes", async (changed) => {
    const ctx = await ownerContext();
    requireContext.mockResolvedValue(ctx);
    const scope = { workspaceId: ctx.org.orgId, viewerId: ctx.user.id, [changed]: "previous" };
    const form = new FormData();
    const conflict = { ok: false, code: "conflict", error: WORK_VIEW_CHANGED };
    expect(await createResearchAction(scope, "Review clinics", "business", "run")).toMatchObject(conflict);
    expect(await retryResearchAction(scope, "request")).toMatchObject(conflict);
    expect(await saveTargetingAction(scope, {}, targetingSchema.parse({}))).toMatchObject(conflict);
    expect(await reviewLeadsAction(scope, [], "approve")).toMatchObject(conflict);
    expect(await requestCrmImportAction(scope, [])).toMatchObject(conflict);
    expect(await addLeadCompanyEvidenceAction(scope, "lead", { status: "idle" }, form)).toEqual({ status: "error", message: WORK_VIEW_CHANGED });
    expect(await uploadLeadListAction(scope, { status: "idle" }, form)).toEqual({ status: "error", message: WORK_VIEW_CHANGED });
    expect((await exportLeads(new Request(`http://localhost/api/leads/export?${new URLSearchParams(scope)}`))).status).toBe(409);
  });

  it.each([{ tab: "upload" }, { tab: "unrecognized" }, { tab: ["all", "review"] }])("falls back to review for inaccessible or invalid tabs ($tab)", ({ tab }) => {
    expect(parseLeadView({ tab, status: "approved" }, false)).toMatchObject({ tab: "review", status: "pending", handoff: false });
  });
});
