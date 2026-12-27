import { NextResponse } from "next/server";
import { requireOrgContextOrThrow } from "@/server/tenancy/context";
import { leadsToCsv, listLeads } from "@/server/leads/service";
import { recordAudit } from "@/server/audit";
import { AppError, toPublicError } from "@/server/errors";
import { parseLeadView } from "@/lib/lead-view";
import { matchesWorkView, WORK_VIEW_CHANGED } from "@/lib/work-view-scope";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContextOrThrow("leads.export");
    const params = new URL(req.url).searchParams;
    const workspaceId = params.get("workspaceId");
    const viewerId = params.get("viewerId");
    if ((workspaceId !== null || viewerId !== null) && (!workspaceId || !viewerId || !matchesWorkView({ workspaceId, viewerId }, ctx))) {
      throw new AppError("conflict", WORK_VIEW_CHANGED);
    }
    const { status, q, sort, handoff } = Object.fromEntries(params);
    if (Array.from(params.keys()).some((key) => params.getAll(key).length !== 1)
      || (status !== undefined && !["pending", "approved", "rejected", "all"].includes(status))
      || (handoff !== undefined && (handoff !== "1" || status !== "approved")) || q?.length > 120
      || (sort !== undefined && !["newest", "score", "name"].includes(sort))) {
      throw new AppError("invalid_input", "The lead filters changed. Reload Leads before exporting.");
    }
    const view = parseLeadView({ tab: handoff ? "approved" : "all", status, q, sort }, false);
    const filter = view.status;
    const rows = await listLeads(ctx, filter, view);
    await recordAudit({ orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: "leads.exported", result: "success", metadata: { count: rows.length, filter } });
    return new NextResponse(leadsToCsv(rows), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const e = toPublicError(err);
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
}
