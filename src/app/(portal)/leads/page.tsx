import { requireOrgContext } from "@/server/tenancy/context";
import { getTargeting, listLeads, listResearchRequests } from "@/server/leads/service";
import { getGrowthPartnerAvailability } from "@/server/workforce/service";
import { LeadsWorkspace } from "@/components/leads/leads-workspace";

export const metadata = { title: "Leads" };

export default async function LeadsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams;
  const ctx = await requireOrgContext("leads.view");
  const [leads, requests, targeting, partner] = await Promise.all([
    listLeads(ctx, "all"),
    listResearchRequests(ctx),
    getTargeting(ctx),
    getGrowthPartnerAvailability(ctx, "lead_research"),
  ]);
  return (
    <LeadsWorkspace
      leads={JSON.parse(JSON.stringify(leads))}
      requests={JSON.parse(JSON.stringify(requests))}
      targeting={targeting}
      hunterReady={partner.ready}
      hunterStatus={partner.status}
      canResearch={ctx.can("leads.research")}
      canUpload={ctx.can("leads.research") && !ctx.org.isDemo}
      canReview={ctx.can("leads.review")}
      canExport={ctx.can("leads.export")}
      initialTab={tab ?? "review"}
      timeZone={ctx.org.timezone}
    />
  );
}
