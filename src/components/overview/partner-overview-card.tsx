import Link from "next/link";
import { ArrowRight, Sparkles } from "lucide-react";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/primitives";
import type { GrowthPartnerControlState } from "@/server/ai-growth-partner/service";
import { SETUP_REQUIRED_LABEL } from "@/lib/agents";
import { cn } from "@/lib/utils";

type PartnerOverviewState = Pick<GrowthPartnerControlState, "status" | "currentVersion"> | null;

function statusPresentation(state: PartnerOverviewState): { summary: string; dotClass: string; badge: string } {
  if (state?.status === "configured") return { summary: "Business Brain ready", dotClass: "bg-success", badge: "Ready" };
  if (state?.status === "paused") return { summary: "AI Growth Partner is paused", dotClass: "bg-warning", badge: "Paused" };
  if (state?.status === "provisioning") return { summary: "AI Growth Partner is being set up", dotClass: "bg-primary", badge: "Setting up" };
  if (state?.status === "migration_required") return { summary: "AI Growth Partner needs setup review", dotClass: "bg-warning", badge: "Review needed" };
  return { summary: "AI Growth Partner is ready to be set up", dotClass: "bg-primary", badge: SETUP_REQUIRED_LABEL };
}

export function PartnerOverviewCard({
  state,
  hasEnabledLegacyProfile,
  canConfigure,
}: {
  state: PartnerOverviewState;
  hasEnabledLegacyProfile: boolean;
  canConfigure: boolean;
}) {
  const presentation = statusPresentation(state);
  return (
    <div className="flex h-full min-w-0 flex-col gap-3">
      <Card data-aqi-target="overview.ai-team" className="flex flex-1 flex-col border border-primary/20 bg-[linear-gradient(145deg,var(--surface),var(--primary-soft))]">
        <CardHeader className="items-start">
          <div className="flex min-w-0 items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary/15">
              <Sparkles className="size-5" aria-hidden />
            </span>
            <div className="min-w-0">
              <CardTitle>AI Growth Partner</CardTitle>
              <CardDescription>Workspace readiness and Business Brain</CardDescription>
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface/90 px-2.5 py-1 text-[12px] font-medium text-ink-2">
            <span aria-hidden className={cn("size-1.5 rounded-full", presentation.dotClass)} />
            {presentation.badge}
          </span>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-4">
          <div role="status" className="flex items-center gap-2.5 rounded-xl border border-line/70 bg-surface/80 px-3.5 py-2.5 text-[13px] font-medium text-ink-2">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", presentation.dotClass)} />
            <span>{presentation.summary}</span>
          </div>
          {state?.currentVersion != null ? (
            <div className="space-y-1">
              <p className="text-[12px] font-medium text-ink-2">Active Business Brain v{state.currentVersion}</p>
              <p className="text-[13px] leading-relaxed text-muted">
                Guides your permanent conversation, lead review and approved workspace actions.
              </p>
            </div>
          ) : (
            <p className="text-[13px] leading-relaxed text-muted">
              Confirm your Business Brain and workspace permissions so one Partner can coordinate leads, CRM and appointments.
            </p>
          )}
          <div className="mt-auto flex flex-wrap gap-2 border-t border-line/60 pt-4">
            <ButtonLink href="/growth-partner" variant="brand" size="sm">
              Open AI Growth Partner <ArrowRight className="size-3.5" aria-hidden />
            </ButtonLink>
            <ButtonLink href="/growth-partner/conversation" variant="secondary" size="sm">
              Permanent Conversation <ArrowRight className="size-3.5" aria-hidden />
            </ButtonLink>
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
