import { requireWorkforceContext } from "@/server/workforce/workspace-access";
import { listAgents } from "@/server/workforce/service";
import { boardAbilities } from "@/server/workforce/board-abilities";
import { listWorkBoardJobs, workBoardSummary, type WorkBoardFilter } from "@/server/workforce/work-board";
import { listSchedules, schedulesOperatorEnabled } from "@/server/workforce/schedules";
import { listTriggers, triggersOperatorEnabled } from "@/server/workforce/triggers";
import { getProactiveMonitoringStatus, listProactiveReports } from "@/server/workforce/reports";
import { getGrowthPartnerControlState } from "@/server/ai-growth-partner/service";
import { WorkBoard } from "@/components/work/work-board";
import { AI_GROWTH_PARTNER_ROLE_KEY, canChat, workforceIdentityLabel, workforceRoleShortName, type WorkforceRoleKey } from "@/lib/agents";
import { CAPABILITY_KEYS, WORKFORCE_CAPABILITIES, capabilityDefinition, type WorkBoardCapabilityAction } from "@/lib/workforce-capabilities";
import { TRIGGER_EVENT_CAPABILITIES } from "@/lib/workforce-triggers";

export const metadata = { title: "AI Work Board" };

const UUID = /^[0-9a-f-]{36}$/i;

export default async function WorkPage({ searchParams }: { searchParams: Promise<{ status?: string; job?: string; report?: string; schedule?: string }> }) {
  const [{ status, job, report, schedule }, ctx] = await Promise.all([searchParams, requireWorkforceContext()]);
  const referenceTime = new Date().toISOString();
  const filter: WorkBoardFilter = status === "active" || status === "attention" || status === "completed" ? status : "all";
  const canUse = ctx.can("agents.use");
  const canManage = ctx.can("agents.configure");
  const canViewReports = ctx.can("activity.view");
  const [jobs, summary, legacyAgents, partner, schedules, triggers, reports, monitoring, abilities] = await Promise.all([
    listWorkBoardJobs(ctx, filter),
    workBoardSummary(ctx),
    listAgents(ctx.user.id, ctx.org.orgId).catch(() => null),
    canUse ? getGrowthPartnerControlState(ctx).catch(() => undefined) : null,
    canManage ? listSchedules(ctx).catch(() => null) : [],
    canManage ? listTriggers(ctx).catch(() => null) : [],
    canViewReports ? listProactiveReports(ctx, { limit: 24 }).catch(() => null) : undefined,
    // Schedule and trigger rows require agents.configure under RLS. A restricted read would
    // otherwise return zero rows and incorrectly claim the workspace has no monitoring.
    canViewReports && canManage ? getProactiveMonitoringStatus(ctx).catch(() => null) : undefined,
    canUse ? boardAbilities(ctx).catch(() => null) : null,
  ]);
  const agents = [
    ...(legacyAgents ?? []),
    ...(partner?.runtimeAgentInstanceId ? [{
      role_key: AI_GROWTH_PARTNER_ROLE_KEY,
      display_name: "AI Growth Partner",
      enabled: partner.runtimeEnabled === true,
      status: partner.runtimeStatus ?? "setup_required" as const,
      config_version: partner.behaviorProfile?.configVersion ?? null,
    }] : []),
  ];
  const employeeNames = Object.fromEntries(agents.filter((agent) => agent.enabled).map((agent) => [agent.role_key, agent.display_name])) as Partial<Record<WorkforceRoleKey, string>>;

  function unavailableReason(capability: string, role: WorkforceRoleKey) {
    const definition = capabilityDefinition(capability);
    if (!definition?.allowedRoles.includes(role) || (!definition.workBoardAction && capability !== "lead_research")) {
      return "This work is unavailable for the assigned profile.";
    }
    if (!canUse || !ctx.can(definition.requiredPermission) || definition.additionalPermissions?.some((permission) => !ctx.can(permission))) {
      return "Your role can't start this work.";
    }
    const name = workforceRoleShortName(role);
    if (role === AI_GROWTH_PARTNER_ROLE_KEY) {
      if (partner === undefined) return "AI Growth Partner status could not be loaded.";
      if (partner?.status === "paused") return "AI Growth Partner is paused.";
      if (partner?.status === "migration_required") return "AI Growth Partner needs migration before it can run.";
      if (partner?.runtimeCheck === "sync_pending") return "Wait for the latest Partner settings to sync before starting work.";
      // Reviews use saved workspace records. Only live research needs a provider connection.
      if (capability === "lead_research" && partner?.runtimeCheck === "unverified" && partner.runtimeEnabled && partner.runtimeStatus && canChat(partner.runtimeStatus)) {
        return "Check your AI Growth Partner connection before starting work.";
      }
    } else if (legacyAgents === null) return "Profile status could not be loaded.";
    const agent = agents.find((row) => row.role_key === role);
    if (!agent) return `${name} isn't set up in this workspace.`;
    if (!agent.enabled || ("mode" in agent && agent.mode === "paused")) return `${name} is paused.`;
    if (agent.config_version === null) return `${name} needs an applied configuration first.`;
    if (!canChat(agent.status)) return `${name} is not available yet (${agent.status.replaceAll("_", " ")}).`;
    const allowed = abilities?.get(role);
    if (!allowed) return "Allowed actions could not be checked. Refresh the Work Board before starting work.";
    if (!allowed.has(definition.key)) return "A required action is switched off. Ask an owner to review Allowed actions for this profile.";
    return null;
  }

  const capabilityActions: WorkBoardCapabilityAction[] = CAPABILITY_KEYS
    .map((key) => WORKFORCE_CAPABILITIES[key])
    .map((definition) => {
      const legacyAgent = legacyAgents?.find((row) => row.role_key === definition.allowedRoles[0]);
      // A failed Partner read cannot establish that a previous profile is the active runtime.
      const usePartner = definition.allowedRoles.includes(AI_GROWTH_PARTNER_ROLE_KEY)
        && (partner === undefined || Boolean(partner?.runtimeAgentInstanceId) || !legacyAgent?.enabled);
      const role = usePartner ? AI_GROWTH_PARTNER_ROLE_KEY : definition.allowedRoles[0];
      const agent = agents.find((row) => row.role_key === role) ?? null;
      const employeeName = role === AI_GROWTH_PARTNER_ROLE_KEY
        ? workforceRoleShortName(role)
        : `Previous profile · ${workforceIdentityLabel(role, agent?.display_name ?? workforceRoleShortName(role))}`;
      const reason = unavailableReason(definition.key, role);
      return {
        capability: definition.key,
        label: definition.label,
        description: definition.description,
        employeeName,
        available: reason === null,
        reason,
      };
    });
  const reviewActions = capabilityActions.filter((action) => WORKFORCE_CAPABILITIES[action.capability].workBoardAction);
  const scheduleActions = capabilityActions.filter((action) => {
    const definition = WORKFORCE_CAPABILITIES[action.capability];
    return definition.workBoardAction || definition.key === "lead_research";
  });

  return (
    <WorkBoard
      key={`${ctx.org.orgId}:${ctx.user.id}:${typeof schedule === "string" && UUID.test(schedule) ? schedule : "board"}`}
      scope={{ workspaceId: ctx.org.orgId, viewerId: ctx.user.id }}
      canUsePartner={canUse && ctx.org.kind === "client"}
      jobs={jobs}
      employeeNames={employeeNames}
      summary={summary}
      filter={filter}
      reviewActions={reviewActions}
      scheduleActions={scheduleActions}
      schedules={schedules?.map((row) => ({ ...row, unavailableReason: unavailableReason(row.capability, row.employeeRole) })) ?? null}
      canManageSchedules={canManage}
      scheduleOperatorEnabled={schedulesOperatorEnabled()}
      triggers={triggers?.map((row) => ({
        ...row,
        unavailableReason: TRIGGER_EVENT_CAPABILITIES[row.eventType] === row.capability
          ? unavailableReason(row.capability, row.employeeRole)
          : "This trigger no longer has an eligible review.",
      })) ?? null}
      canManageTriggers={canManage}
      triggerOperatorEnabled={triggersOperatorEnabled()}
      timeZone={ctx.org.timezone}
      focusJobId={typeof job === "string" && UUID.test(job) ? job : null}
      reports={reports}
      monitoring={monitoring}
      focusReportId={typeof report === "string" && UUID.test(report) ? report : null}
      referenceTime={referenceTime}
      focusScheduleId={typeof schedule === "string" && UUID.test(schedule) ? schedule : null}
    />
  );
}
