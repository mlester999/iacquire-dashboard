import { isRuntimeOnline } from "@/lib/employee-runtime";
import type { GrowthPartnerControlState } from "@/server/ai-growth-partner/service";

type PartnerConnection = Pick<GrowthPartnerControlState,
  "status" | "runtimeEnabled" | "runtimeStatus" | "runtimeAgentInstanceId" | "runtimeHealthOk" | "runtimeCheck"
>;

export function runtimeConnectionInfo(state: PartnerConnection | null): { label: string; detail: string; tone: "neutral" | "success" | "warning" } {
  if (!state) return { label: "Not set up", detail: "Your AI Growth Partner has not been connected yet.", tone: "neutral" };
  if (state.status === "migration_required") {
    return { label: "Review migration", detail: "Previous profiles are preserved while the unified Partner migration is reviewed.", tone: "warning" };
  }
  if (state.status === "paused" || state.runtimeEnabled === false || state.runtimeStatus === "disabled") {
    return { label: "Paused", detail: "The AI Growth Partner is paused and cannot start new work.", tone: "warning" };
  }
  if (state.runtimeAgentInstanceId && (state.runtimeStatus === "error" || state.runtimeStatus === "offline" || state.runtimeHealthOk === false)) {
    return { label: "Needs attention", detail: "Your Partner could not connect. Check setup before starting new work.", tone: "warning" };
  }
  if (state.status === "provisioning" || state.runtimeStatus === "provisioning") {
    return { label: "Setting up", detail: "Your Partner is being connected. You can review saved work in the meantime.", tone: "warning" };
  }
  if (!state.runtimeAgentInstanceId || state.runtimeEnabled !== true) {
    return { label: "Not connected", detail: "Finish connecting your AI Growth Partner before starting new work.", tone: "neutral" };
  }
  if (isRuntimeOnline(state.runtimeStatus)) {
    if (state.runtimeCheck === "sync_pending") {
      return { label: "Sync pending", detail: "The latest settings are saved. Wait for the Partner to receive them before starting work.", tone: "warning" };
    }
    if (state.runtimeCheck === "unverified" && state.runtimeHealthOk === true) {
      return { label: "Setup check needed", detail: "The last connection check passed, but the current setup could not be verified. Review it before starting work.", tone: "warning" };
    }
    return state.runtimeHealthOk === true
      ? { label: "Online", detail: "Your Partner passed its latest connection check.", tone: "success" }
      : { label: "Connection not checked yet", detail: "Your Partner is linked. A successful connection check is still needed.", tone: "neutral" };
  }
  return { label: "Health check needed", detail: "Your Partner is linked. Check the connection before starting new work.", tone: "neutral" };
}
