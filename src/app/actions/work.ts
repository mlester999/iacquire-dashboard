"use server";

import { revalidatePath } from "next/cache";
import { requireWorkforceContextOrThrow } from "@/server/workforce/workspace-access";
import { matchesWorkView, WORK_VIEW_CHANGED, type WorkViewScope } from "@/lib/work-view-scope";
import { withSystem } from "@/server/db";
import { AI_GROWTH_PARTNER_ROLE_KEY } from "@/lib/agents";
import { actionError, AppError } from "@/server/errors";
import { dispatchCapabilityJob } from "@/server/workforce/capability-dispatch";
import { boundPartnerRuntime } from "@/server/workforce/partner-runtime";
import { deleteSchedule, saveSchedule, setScheduleEnabled } from "@/server/workforce/schedules";
import { deleteTrigger, saveTrigger, setTriggerEnabled } from "@/server/workforce/triggers";
import { createFindingTask } from "@/server/workforce/finding-actions";
import { acknowledgeProactiveReport } from "@/server/workforce/reports";
import { capabilityDefinition } from "@/lib/workforce-capabilities";

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Starts one reviewed, read-only capability from the Work Board. Lead research is deliberately
 * not startable here because it needs a target, location and quantity from the person first.
 */
export async function startReviewAction(capability: string, scope?: WorkViewScope) {
  try {
    const ctx = await requireWorkforceContextOrThrow("agents.use");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    const definition = capabilityDefinition(capability);
    if (!definition || !definition.workBoardAction) throw new AppError("invalid_input", "That review is not available from the work board.");
    const partner = definition.allowedRoles.includes(AI_GROWTH_PARTNER_ROLE_KEY)
      ? await withSystem((db) => boundPartnerRuntime(db, ctx.org.orgId))
      : null;
    const role = partner ? AI_GROWTH_PARTNER_ROLE_KEY : definition.allowedRoles[0];
    if (!role) throw new AppError("invalid_input", "That review has no eligible employee role.");
    const result = await dispatchCapabilityJob(ctx, {
      agentRole: role,
      capability: definition.key,
      title: definition.label,
      input: { sinceDays: 7 },
    });
    revalidatePath("/work");
    return { ok: true as const, data: result };
  } catch (err) {
    return actionError(err);
  }
}

export async function saveScheduleAction(
  capability: string,
  cadence: string,
  businessHours?: unknown,
  payload?: unknown,
  recurrenceRule?: unknown,
  expectedExistingSchedule?: { id: string; updatedAt: string } | null,
  scope?: WorkViewScope,
) {
  try {
    if (expectedExistingSchedule && (!UUID.test(expectedExistingSchedule.id) || !Number.isFinite(Date.parse(expectedExistingSchedule.updatedAt)))) {
      throw new AppError("invalid_input", "The schedule version is invalid. Refresh and try again.");
    }
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    // A tab without an explicit version may create a schedule, never replace one.
    const saved = await saveSchedule(ctx, { capability, cadence, enabled: false, businessHours, payload, recurrenceRule, expectedExistingSchedule: expectedExistingSchedule ?? null });
    revalidatePath("/work");
    revalidatePath("/work/calendar");
    return { ok: true as const, data: saved };
  } catch (err) {
    return actionError(err);
  }
}

export async function setScheduleEnabledAction(scheduleId: string, enabled: boolean, scope?: WorkViewScope) {
  try {
    if (!UUID.test(scheduleId)) throw new AppError("not_found", "Schedule not found.");
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    await setScheduleEnabled(ctx, scheduleId, enabled);
    revalidatePath("/work");
    revalidatePath("/work/calendar");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function createFindingTaskAction(jobId: string, findingKey: string, scope?: WorkViewScope) {
  try {
    if (!UUID.test(jobId)) throw new AppError("not_found", "Work job not found.");
    const ctx = await requireWorkforceContextOrThrow("tasks.manage");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    const result = await createFindingTask(ctx, { jobId, findingKey: findingKey.slice(0, 80) });
    revalidatePath("/work");
    revalidatePath("/crm/tasks");
    return { ok: true as const, data: result };
  } catch (err) {
    return actionError(err);
  }
}

export async function acknowledgeReportAction(reportId: string, scope?: WorkViewScope) {
  try {
    if (!UUID.test(reportId)) throw new AppError("not_found", "Report not found.");
    const ctx = await requireWorkforceContextOrThrow("activity.view");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    const result = await acknowledgeProactiveReport(ctx, reportId);
    revalidatePath("/work");
    return { ok: true as const, data: result };
  } catch (err) {
    return actionError(err);
  }
}

export async function saveTriggerAction(eventType: string, scope?: WorkViewScope) {
  try {
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    const saved = await saveTrigger(ctx, { eventType, enabled: false, createOnly: true });
    revalidatePath("/work");
    return { ok: true as const, data: saved };
  } catch (err) {
    return actionError(err);
  }
}

export async function setTriggerEnabledAction(triggerId: string, enabled: boolean, scope?: WorkViewScope) {
  try {
    if (!UUID.test(triggerId)) throw new AppError("not_found", "Trigger not found.");
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    await setTriggerEnabled(ctx, triggerId, enabled);
    revalidatePath("/work");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function deleteTriggerAction(triggerId: string, scope?: WorkViewScope) {
  try {
    if (!UUID.test(triggerId)) throw new AppError("not_found", "Trigger not found.");
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    await deleteTrigger(ctx, triggerId);
    revalidatePath("/work");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}

export async function deleteScheduleAction(scheduleId: string, scope?: WorkViewScope) {
  try {
    if (!UUID.test(scheduleId)) throw new AppError("not_found", "Schedule not found.");
    const ctx = await requireWorkforceContextOrThrow("agents.configure");
    if (!matchesWorkView(scope, ctx)) throw new AppError("conflict", WORK_VIEW_CHANGED);
    await deleteSchedule(ctx, scheduleId);
    revalidatePath("/work");
    return { ok: true as const };
  } catch (err) {
    return actionError(err);
  }
}
