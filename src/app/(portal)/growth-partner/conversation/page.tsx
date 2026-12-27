import { redirect } from "next/navigation";
import { PermanentGrowthPartnerConversation } from "@/components/growth-partner/permanent-conversation";
import { getGrowthPartnerConversationPage } from "@/server/ai-growth-partner/service";
import { requireOrgContext } from "@/server/tenancy/context";

export const metadata = { title: "Permanent Conversation" };

export default async function GrowthPartnerConversationPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { q } = await searchParams;
  const ctx = await requireOrgContext();
  if (ctx.org.kind !== "client") {
    redirect(ctx.user.platformRole === "agency_super_admin" ? "/admin/employees" : ctx.user.platformRole === "agency_staff" ? "/admin/employees/clients" : "/no-workspace");
  }
  // The control center already explains how to request access. Avoid fetching
  // a shared conversation or triggering a server error for a restricted member.
  if (!ctx.can("agents.use")) redirect("/growth-partner");

  const conversation = await getGrowthPartnerConversationPage(ctx);
  const initial = conversation ? {
    conversation: {
      ...conversation.conversation,
      lastMessageAt: conversation.conversation.lastMessageAt?.toISOString() ?? null,
      createdAt: conversation.conversation.createdAt.toISOString(),
    },
    messages: conversation.messages.map((message) => ({ ...message, createdAt: message.createdAt.toISOString() })),
    hasMore: conversation.hasMore,
  } : null;

  return (
    <PermanentGrowthPartnerConversation
      key={`${ctx.org.orgId}:${ctx.user.id}:${initial?.conversation.id ?? "setup"}`}
      initial={initial}
      workspaceId={ctx.org.orgId}
      viewerId={ctx.user.id}
      initialInput={typeof q === "string" ? q.slice(0, 2000) : undefined}
      timeZone={ctx.org.timezone}
      nowIso={new Date().toISOString()}
      access={{
        followUps: ctx.can("contacts.view") && ctx.can("sales.view") && ctx.can("inbox.view") && ctx.can("calls.view"),
        appointments: ctx.can("appointments.view"),
        approvals: ctx.can("approvals.view"),
        activity: ctx.can("activity.view"),
      }}
    />
  );
}
