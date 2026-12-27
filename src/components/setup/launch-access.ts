import type { LaunchItem } from "@/lib/launch-readiness";
import type { Permission } from "@/lib/permissions";

// These flags only decide which client controls to render. The destination and each action still authorize the member.
export const LAUNCH_PERMISSIONS = [
  "workspace.manage_profile", "knowledge.view", "knowledge.edit", "agents.use", "team.manage", "team.view",
  "calendars.manage", "calendars.connect", "appointments.view", "billing.view", "crm.provider.manage", "crm.view",
  "pipelines.manage", "staff.availability", "inbox.view", "website.view",
] as const satisfies readonly Permission[];

export type LaunchPermissions = readonly (typeof LAUNCH_PERMISSIONS)[number][];

export function canOpenLaunchLink(href: string, permissions: LaunchPermissions): boolean {
  const has = (key: LaunchPermissions[number]) => permissions.includes(key);
  if (href.startsWith("/api/crm/calendar-oauth/")) return has("calendars.connect");
  if (href.startsWith("/crm/")) return has("crm.view") && has("appointments.view");
  switch (href) {
    case "/onboarding": return has("workspace.manage_profile");
    case "/knowledge": return has("knowledge.view");
    case "/settings/team": return has("team.view");
    case "/settings/escalations": return has("staff.availability");
    case "/settings/billing": return has("billing.view");
    case "/settings/messaging": return has("inbox.view");
    case "/appointments": return has("appointments.view");
    case "/website": return has("website.view");
    default: return false;
  }
}

export function canActOnLaunchItem(item: LaunchItem, permissions: LaunchPermissions): boolean {
  const has = (key: LaunchPermissions[number]) => permissions.includes(key);
  if (item.hostChoices?.length && !has("calendars.manage")) return false;
  const action = item.action;
  if (!action) return true;
  if (action.href) {
    if (item.key === "knowledge.approved" && item.state === "action_required" && !has("knowledge.edit")) return false;
    if (item.key === "calendar.draft" && !has("calendars.manage")) return false;
    return canOpenLaunchLink(action.href, permissions);
  }
  switch (action.intent) {
    case "assign_host":
    case "apply_hours":
    case "activate_calendar": return has("calendars.manage");
    case "confirm_region_defaults": return has("workspace.manage_profile") || has("crm.provider.manage");
    case "apply_pipeline_stages": return has("pipelines.manage");
    case "retry_crm_setup":
    case "sync_employees": return has("workspace.manage_profile");
    case "send_team_invitations": return has("team.manage");
    case "run_checks": return has("agents.use");
    default: return false;
  }
}
