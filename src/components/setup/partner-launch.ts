import type { LaunchReadiness } from "@/lib/launch-readiness";
import type { GrowthPartnerControlState } from "@/server/ai-growth-partner/service";

/** A saved thread is useful history, even while a connection still needs attention. */
export function partnerLaunchStatus(
  partner: Pick<GrowthPartnerControlState, "status" | "conversationId">,
  readiness: LaunchReadiness | null,
  paymentCleared?: boolean,
) {
  const items = readiness?.steps.flatMap((step) => step.items) ?? [];
  const passed = (key: string) => items.some((item) => item.key === key && item.state === "done");
  const verified = passed("growth_partner.runtime");
  const ready = partner.status === "configured" && Boolean(partner.conversationId) && verified &&
    passed("growth_partner.conversation") && passed("growth_partner.brain") && paymentCleared !== false;
  return { verified, ready };
}
