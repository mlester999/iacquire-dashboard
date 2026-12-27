import Link from "next/link";
import { ArrowRight, BookOpen, MessageSquare, Radio } from "lucide-react";
import { PartnerMark } from "@/components/growth-partner/partner-mark";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/primitives";
import type { GrowthPartnerControlState } from "@/server/ai-growth-partner/service";
import { SETUP_REQUIRED_LABEL } from "@/lib/agents";
import { runtimeConnectionInfo } from "@/lib/growth-partner-connection";
import { cn } from "@/lib/utils";

type PartnerOverviewState = Pick<GrowthPartnerControlState,
  "status" | "currentVersion" | "conversationId" | "runtimeAgentInstanceId" | "runtimeEnabled" | "runtimeStatus" | "runtimeHealthOk" | "runtimeCheck"
> | null | undefined;

function connectionSummary(state: PartnerOverviewState, verified: boolean) {
  if (state === undefined) return { label: "Status unavailable", tone: "warning", detail: "Open the Control Center to check again. Your saved setup is unchanged." };
  if (!state) return { label: SETUP_REQUIRED_LABEL, tone: "neutral", detail: "Review your company information and permissions in the Control Center." };
  const connection = runtimeConnectionInfo(state);
  if (connection.tone === "success" && (!verified || !state.conversationId || state.currentVersion === null || state.status !== "configured")) {
    return { label: "Setup check needed", tone: "warning", detail: "The connection responded. Check the remaining setup steps before starting work." };
  }
  return connection;
}

export function PartnerOverviewCard({
  state,
  hasEnabledLegacyProfile,
  canConfigure,
  connectionVerified = false,
}: {
  state: PartnerOverviewState;
  hasEnabledLegacyProfile: boolean;
  canConfigure: boolean;
  connectionVerified?: boolean;
}) {
  const connection = connectionSummary(state, connectionVerified);
  const activeBrain = state?.currentVersion != null;
  return (
    <div className="flex h-full min-w-0 flex-col gap-3">
      <Card data-aqi-target="overview.ai-team" className="flex min-w-0 flex-1 flex-col">
        <CardHeader className="items-center justify-start">
          <PartnerMark className="size-10" />
          <CardTitle className="text-[17px]">AI Growth Partner</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-4">
          <div className="flex items-start gap-3" role="status">
            <Radio aria-hidden className={cn("mt-0.5 size-4 shrink-0", connection.tone === "success" ? "text-success-ink" : connection.tone === "warning" ? "text-warning-ink" : "text-primary")} />
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-ink">{connection.label}</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted">{connection.detail}</p>
            </div>
          </div>
          {state !== undefined && <div className="flex items-start gap-3">
            <BookOpen aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
            <div>
              <p className="text-[14px] font-semibold text-ink">{activeBrain ? "Business Brain ready" : "Business Brain"}</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
                {activeBrain ? `Active Business Brain v${state.currentVersion}` : "No active version yet. Your offer, audience and policies guide the Partner’s replies."}
              </p>
            </div>
          </div>}
          <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <ButtonLink href="/growth-partner" variant="soft" size="sm" className="h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-center sm:min-h-9">
              Control Center <ArrowRight className="size-3.5 shrink-0" aria-hidden />
            </ButtonLink>
            {state?.conversationId && <ButtonLink href="/growth-partner/conversation" variant="ghost" size="sm" className="h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-center sm:min-h-9">
              <MessageSquare className="size-3.5 shrink-0" aria-hidden /> Permanent Conversation
            </ButtonLink>}
          </div>
        </CardContent>
      </Card>

      {hasEnabledLegacyProfile && canConfigure && (
        <Link href="/employees" prefetch={false} className={cn("flex min-h-12 items-center gap-2 rounded-xl border border-line bg-surface px-3.5 py-2.5 text-[13px] font-medium text-ink-2 transition hover:border-line-strong hover:bg-surface-2 hover:text-ink")}>
          Previous role profiles <span className="ml-auto text-[12px] text-muted">Review</span><ArrowRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}
