import { requireOrgContext } from "@/server/tenancy/context";
import { getTargeting, getLeadsPage, listResearchRequests } from "@/server/leads/service";
import { parseLeadView } from "@/lib/lead-view";
import { getGrowthPartnerAvailability } from "@/server/workforce/service";
import { LeadsWorkspace } from "@/components/leads/leads-workspace";

export const metadata = { title: "Leads" };

export default async function LeadsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requireOrgContext("leads.view");
  const canUpload = ctx.can("leads.research") && !ctx.org.isDemo;
  const requested = parseLeadView(await searchParams, canUpload);
  const [{ leads, counts, view }, requests, targeting, partner] = await Promise.all([
    getLeadsPage(ctx, requested),
    requested.tab === "research" ? listResearchRequests(ctx) : [],
    requested.tab === "targeting" ? getTargeting(ctx) : null,
    getGrowthPartnerAvailability(ctx, "lead_research"),
  ]);
  return (
    <LeadsWorkspace
      key={`${ctx.org.orgId}:${ctx.user.id}`}
      scope={{ workspaceId: ctx.org.orgId, viewerId: ctx.user.id }}
      view={view}
      counts={counts}
      leads={JSON.parse(JSON.stringify(leads))}
      requests={JSON.parse(JSON.stringify(requests))}
      targeting={targeting}
      hunterReady={partner.ready}
      hunterStatus={partner.status}
      canResearch={ctx.can("leads.research")}
      canUpload={canUpload}
      canReview={ctx.can("leads.review")}
      canViewApprovals={ctx.can("approvals.view")}
      canExport={ctx.can("leads.export")}
      timeZone={ctx.org.timezone}
    />
  );
}
