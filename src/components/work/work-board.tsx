"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Activity, AlertTriangle, ArrowRight, CalendarClock, CheckCircle2, ListChecks, Pencil, Play, ShieldCheck, Trash2, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, Textarea } from "@/components/ui/primitives";
import { StatusPill } from "@/components/ui/status";
import { Switch } from "@/components/ui/overlays";
import { PageHero } from "@/components/ui/workspace";
import { Panel } from "@/components/overview/panel";
import { ProactiveWatch } from "@/components/work/proactive-reports";
import { WorkBoardKanban } from "@/components/work/work-board-kanban";
import { deleteScheduleAction, deleteTriggerAction, saveScheduleAction, saveTriggerAction, setScheduleEnabledAction, setTriggerEnabledAction, startReviewAction } from "@/app/actions/work";
import { TRIGGER_EVENT_CAPABILITIES, TRIGGER_EVENT_LABELS, TRIGGER_EVENT_TYPES } from "@/lib/workforce-triggers";
import type { BusinessHours, Weekday } from "@/lib/messaging";
import { useWorkAction, workViewArgs, WorkViewContext } from "./use-work-action";
import type { WorkViewScope } from "@/lib/work-view-scope";
import { cn, formatDateTime, relativeTime, sentenceCase } from "@/lib/utils";
import { AI_GROWTH_PARTNER_ROLE_KEY, workforceIdentityLabel, workforceRoleShortName, type WorkforceRoleKey } from "@/lib/agents";
import { nextWorkforceScheduleAt } from "@/lib/workforce-calendar-view";
import { workforceScheduleSkipReasonLabel } from "@/lib/workforce-schedule-copy";
import type { ScheduleView } from "@/server/workforce/schedules";
import type { TriggerView } from "@/server/workforce/triggers";
import type { MonitoringStatus, ProactiveReportView } from "@/server/workforce/reports";
import type { WorkBoardCapabilityAction } from "@/lib/workforce-capabilities";
import type { WorkBoardJob, WorkBoardSummary, WorkBoardFilter } from "@/server/workforce/work-board";

const DAY_LABEL: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const WEEKDAY_ORDER: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
type WithAvailability<T> = T & { unavailableReason?: string | null };

function localTimeAt(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(instant));
}

function scheduleNextOccurrenceLabel(schedule: ScheduleView, referenceTime: string, timeZone: string): string {
  const next = nextWorkforceScheduleAt(schedule, referenceTime);
  if (schedule.enabled) return `next ${formatDateTime(next ?? schedule.nextRunAt, timeZone)}`;
  const value = next
    ? formatDateTime(next, timeZone)
    : schedule.recurrenceRule || schedule.recurrenceInvalid ? "unavailable" : "set when enabled";
  return `next recurrence ${value}`;
}

function simpleBusinessHours(hours: BusinessHours): {
  supported: boolean;
  days: Weekday[];
  start: string;
  end: string;
} {
  const days = WEEKDAY_ORDER.filter((day) => Boolean(hours[day]?.length));
  const windows = days.map((day) => hours[day] ?? []);
  const signatures = new Set(windows.flatMap((items) => items.map(([start, end]) => `${start}|${end}`)));
  const supported = windows.every((items) => items.length <= 1) && signatures.size <= 1;
  const first = windows.find((items) => items.length > 0)?.[0];
  return { supported, days, start: first?.[0] ?? "09:00", end: first?.[1] ?? "17:00" };
}

const reviewHints: Partial<Record<WorkBoardCapabilityAction["capability"], string>> = {
  lead_generation_review: "See which leads still need review and what to research next. This does not start a new search.",
  proactive_review: "Find overdue work, failed runs, missing approvals and connection problems.",
  crm_quality_review: "Spot possible duplicates and incomplete contact or company records.",
  pipeline_review: "Find stalled deals, missing owners and past close dates.",
  appointment_review: "Find upcoming appointments that need booking or coverage checks.",
  appointment_availability: "See available times in the next seven days without booking a slot.",
  missed_call_review: "See which missed calls still need someone to follow up.",
  lead_priority_review: "Find promising leads that have yet to receive a follow-up.",
  social_performance_review: "See which social posts brought in leads and which need attention.",
  receivables_review: "Find overdue invoices and payments that need a closer look.",
  reputation_review: "Check which customer reviews and private feedback need a response.",
  performance_snapshot: "Compare leads, bookings, sales and AI activity with the previous period.",
};

const scheduleUnconfirmed = "Schedule change unconfirmed. Refresh the board and check the saved schedule before trying again.";
const triggerUnconfirmed = "Trigger change unconfirmed. Refresh the board and check the saved trigger before trying again.";
const reviewUnconfirmed = "We couldn’t confirm this review. Refresh the board and check recent work before starting another.";

export function WorkBoard({
  scope,
  canUsePartner = false,
  jobs,
  employeeNames,
  summary,
  filter,
  reviewActions,
  schedules: loadedSchedules,
  canManageSchedules,
  scheduleOperatorEnabled,
  triggers,
  canManageTriggers,
  triggerOperatorEnabled,
  timeZone,
  focusJobId,
  reports,
  monitoring,
  focusReportId = null,
  scheduleActions,
  referenceTime,
  focusScheduleId = null,
}: {
  scope?: WorkViewScope;
  canUsePartner?: boolean;
  jobs: WorkBoardJob[];
  employeeNames?: Partial<Record<WorkforceRoleKey, string>>;
  summary: WorkBoardSummary;
  filter: WorkBoardFilter;
  reviewActions: WorkBoardCapabilityAction[];
  /** Capabilities that may be scheduled. Includes Lead Hunter research, which is not startable from the review selector. */
  scheduleActions?: WorkBoardCapabilityAction[];
  schedules: WithAvailability<ScheduleView>[] | null;
  canManageSchedules: boolean;
  scheduleOperatorEnabled: boolean;
  triggers: WithAvailability<TriggerView>[] | null;
  canManageTriggers: boolean;
  triggerOperatorEnabled: boolean;
  timeZone: string;
  focusJobId: string | null;
  reports?: ProactiveReportView[] | null;
  monitoring?: MonitoringStatus | null;
  focusReportId?: string | null;
  referenceTime: string;
  focusScheduleId?: string | null;
}) {
  const router = useRouter();
  const schedules = loadedSchedules ?? [];
  const unavailable = [
    loadedSchedules === null && "scheduled work",
    triggers === null && "event triggers",
    reports === null && "proactive reports",
    monitoring === null && "monitoring status",
  ].filter(Boolean);
  const scopeArgs = workViewArgs(scope);
  const [starting, runReview] = useWorkAction();
  const [receipt, setReceipt] = React.useState<{ label: string; jobId: string } | null>(null);
  const [reviewError, setReviewError] = React.useState<string | null>(null);
  const [selectedCapability, setSelectedCapability] = React.useState<string>(() => {
    return reviewActions.find((action) => action.available)?.capability ?? reviewActions[0]?.capability ?? "";
  });
  const selected = reviewActions.find((action) => action.capability === selectedCapability) ?? reviewActions[0] ?? null;
  const scheduleOptions = scheduleActions ?? reviewActions;
  const initialSchedule = focusScheduleId ? schedules.find((item) => item.id === focusScheduleId) ?? null : null;
  const initialHours = initialSchedule ? simpleBusinessHours(initialSchedule.businessHours) : null;
  const [scheduleCapability, setScheduleCapability] = React.useState<string>(() =>
    initialSchedule?.capability
      ?? scheduleOptions.find((action) => action.available && action.capability !== "lead_research")?.capability
      ?? scheduleOptions.find((action) => action.capability !== "lead_research")?.capability
      ?? scheduleOptions[0]?.capability ?? "",
  );
  const [leadResearchPrompt, setLeadResearchPrompt] = React.useState(() => initialSchedule?.payload.prompt ?? "");
  const [scheduleCadence, setScheduleCadence] = React.useState<"hourly" | "daily" | "weekly">(() => initialSchedule?.recurrenceRule?.kind ?? initialSchedule?.cadence ?? "daily");
  const [restrictHours, setRestrictHours] = React.useState(() => (initialHours?.days.length ?? 0) > 0);
  const [businessStart, setBusinessStart] = React.useState(() => initialHours?.start ?? "09:00");
  const [businessEnd, setBusinessEnd] = React.useState(() => initialHours?.end ?? "17:00");
  const [businessDays, setBusinessDays] = React.useState<Weekday[]>(() => initialHours?.days.length ? initialHours.days : ["mon", "tue", "wed", "thu", "fri"]);
  const [scheduleLocalTime, setScheduleLocalTime] = React.useState(() => initialSchedule?.recurrenceRule?.localTime ?? (initialSchedule ? localTimeAt(initialSchedule.nextRunAt, timeZone) : "09:00"));
  const [scheduleWeekdays, setScheduleWeekdays] = React.useState<Weekday[]>(() => initialSchedule?.recurrenceRule?.kind === "weekly" ? [...initialSchedule.recurrenceRule.weekdays] : ["mon", "tue", "wed", "thu", "fri"]);
  const [editingSchedule, setEditingSchedule] = React.useState<ScheduleView | null>(initialSchedule);
  const [unsupportedBusinessHours, setUnsupportedBusinessHours] = React.useState(() => Boolean(initialHours && !initialHours.supported));
  const [scheduleBusy, runSchedule] = useWorkAction();
  const businessHours: BusinessHours = restrictHours && businessDays.length
    ? Object.fromEntries(businessDays.map((day) => [day, [[businessStart, businessEnd]]])) as BusinessHours
    : {};
  const businessHoursValid = !restrictHours || (businessDays.length > 0 && Boolean(businessStart && businessEnd) && businessStart < businessEnd);
  const selectedScheduleAction = scheduleOptions.find((action) => action.capability === scheduleCapability);
  // Editing a retained schedule uses its original runtime, even after a Partner is bound.
  const savedSchedule = editingSchedule && schedules.find((row) => row.id === editingSchedule.id);
  const scheduleReason = (editingSchedule && !savedSchedule) || (focusScheduleId && !initialSchedule && !editingSchedule)
    ? "This schedule is no longer available. Refresh to check its status."
    : savedSchedule && savedSchedule.updatedAt !== editingSchedule?.updatedAt
      ? "This schedule changed while you were editing. Reopen it to review the latest settings."
      : savedSchedule?.unavailableReason !== undefined ? savedSchedule.unavailableReason : selectedScheduleAction?.reason;
  const canSaveSchedule = selectedScheduleAction && !scheduleReason && (savedSchedule?.unavailableReason === null || selectedScheduleAction.available);
  const schedulingLeadResearch = selectedScheduleAction?.capability === "lead_research";
  const schedulePayload = schedulingLeadResearch ? { prompt: leadResearchPrompt.trim() } : undefined;
  const schedulePayloadValid = !schedulingLeadResearch || leadResearchPrompt.trim().length >= 10;
  const recurrenceRule = scheduleCadence === "hourly"
    ? undefined
    : scheduleCadence === "daily"
      ? { kind: "daily" as const, localTime: scheduleLocalTime }
      : { kind: "weekly" as const, localTime: scheduleLocalTime, weekdays: scheduleWeekdays };
  const recurrenceValid = scheduleCadence === "hourly" || (Boolean(scheduleLocalTime) && (scheduleCadence !== "weekly" || scheduleWeekdays.length > 0));

  const beginScheduleEdit = React.useCallback((schedule: ScheduleView) => {
    const hours = simpleBusinessHours(schedule.businessHours);
    setEditingSchedule(schedule);
    setScheduleCapability(schedule.capability);
    setScheduleCadence(schedule.recurrenceRule?.kind ?? schedule.cadence);
    setScheduleLocalTime(schedule.recurrenceRule?.localTime ?? localTimeAt(schedule.nextRunAt, timeZone));
    setScheduleWeekdays(schedule.recurrenceRule?.kind === "weekly" ? [...schedule.recurrenceRule.weekdays] : ["mon", "tue", "wed", "thu", "fri"]);
    setLeadResearchPrompt(schedule.payload.prompt ?? "");
    setRestrictHours(hours.days.length > 0);
    setBusinessDays(hours.days.length > 0 ? hours.days : ["mon", "tue", "wed", "thu", "fri"]);
    setBusinessStart(hours.start);
    setBusinessEnd(hours.end);
    setUnsupportedBusinessHours(!hours.supported);
  }, [timeZone]);

  const cancelScheduleEdit = () => {
    setEditingSchedule(null);
    setUnsupportedBusinessHours(false);
  };

  const saveSchedule = async () => {
    if (!canSaveSchedule || scheduleBusy) return;
    if (!businessHoursValid) return toast.error("Choose at least one day and an end time after the start time.");
    if (!recurrenceValid) return toast.error(!scheduleLocalTime ? "Choose a local time for this schedule." : "Choose at least one weekday for this schedule.");
    if (unsupportedBusinessHours) return toast.error("This schedule has business-hour windows the editor cannot preserve. No changes were saved.");
    if (!schedulePayloadValid) return toast.error("Describe who to research, where and how many. The schedule runs only that assignment.");
    const expectedExistingSchedule = editingSchedule
      ? { id: editingSchedule.id, updatedAt: editingSchedule.updatedAt }
      : null;
    const res = await runSchedule("save", () => saveScheduleAction(
      scheduleCapability, scheduleCadence, businessHours, schedulePayload, recurrenceRule, expectedExistingSchedule, ...scopeArgs,
    ), scheduleUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success(editingSchedule ? "Schedule updated paused" : "Schedule saved paused", {
      description: editingSchedule
        ? "The saved version was checked and the update is paused. Review it, then enable it when ready."
        : "Enable it when you are ready. It still only runs when the operator switch is on.",
    });
    setEditingSchedule(null);
    setUnsupportedBusinessHours(false);
    router.refresh();
  };

  const toggleSchedule = async (id: string, enabled: boolean) => {
    if (scheduleBusy) return;
    const res = await runSchedule(id, () => setScheduleEnabledAction(id, enabled, ...scopeArgs), scheduleUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success(enabled ? "Schedule enabled" : "Schedule paused", {
      description: enabled && !scheduleOperatorEnabled
        ? "It will not run until scheduled work is enabled for the workspace."
        : "The change is recorded in the audit trail.",
    });
    router.refresh();
  };

  const removeSchedule = async (id: string) => {
    if (scheduleBusy) return;
    if (typeof window !== "undefined" && !window.confirm("Delete this schedule? It will stop creating new reviews. Existing jobs and evidence are kept.")) return;
    const res = await runSchedule(id, () => deleteScheduleAction(id, ...scopeArgs), scheduleUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success("Schedule deleted");
    router.refresh();
  };

  const [triggerEvent, setTriggerEvent] = React.useState<string>(() => TRIGGER_EVENT_TYPES[0] ?? "");
  const [triggerBusy, runTrigger] = useWorkAction();
  const existingTrigger = triggers?.some((trigger) => trigger.eventType === triggerEvent);
  const selectedTriggerAction = reviewActions.find((action) => action.capability === TRIGGER_EVENT_CAPABILITIES[triggerEvent]);

  const saveTrigger = async () => {
    if (!selectedTriggerAction?.available || triggerBusy || existingTrigger) return;
    const res = await runTrigger("save", () => saveTriggerAction(triggerEvent, ...scopeArgs), triggerUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success("Event trigger saved paused", { description: "Enable it when you are ready. It still only runs when the operator switch is on." });
    router.refresh();
  };

  const toggleTrigger = async (id: string, enabled: boolean) => {
    if (triggerBusy) return;
    const res = await runTrigger(id, () => setTriggerEnabledAction(id, enabled, ...scopeArgs), triggerUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success(enabled ? "Event trigger enabled" : "Event trigger paused", {
      description: enabled && !triggerOperatorEnabled
        ? "It will not run until event-triggered work is enabled for the workspace."
        : "The change is recorded in the audit trail.",
    });
    router.refresh();
  };

  const removeTrigger = async (id: string) => {
    if (triggerBusy) return;
    if (typeof window !== "undefined" && !window.confirm("Delete this event trigger? Existing jobs and evidence are kept.")) return;
    const res = await runTrigger(id, () => deleteTriggerAction(id, ...scopeArgs), triggerUnconfirmed);
    if (!res) return;
    if (!res.ok) return toast.error(res.error);
    toast.success("Event trigger deleted");
    router.refresh();
  };

  const startReview = async () => {
    if (!selected?.available || starting) return;
    setReceipt(null);
    setReviewError(null);
    const res = await runReview("start", () => startReviewAction(selected.capability, ...scopeArgs), reviewUnconfirmed);
    if (!res || !res.ok) {
      setReviewError(res ? res.error : reviewUnconfirmed);
      return;
    }
    setReceipt({ label: selected.label, jobId: res.data.jobId });
    toast.success(`${selected.label} requested`, { description: "Open the review to check its status and any saved findings." });
    router.refresh();
  };

  return (
    <WorkViewContext.Provider value={scope}>
    <div className="module-stack space-y-5">
      <PageHero
        tone="dark"
        eyebrow="Growth Partner workspace"
        title="AI Work Board"
        description="Track running jobs, approval requests and completed work."
        icon={<ListChecks />}
        action={<div className="flex flex-wrap items-center gap-2">
          <Link href="/work/calendar" prefetch={false} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/25 bg-white/10 px-3 text-[13px] font-semibold text-white hover:bg-white/20 sm:min-h-10"><CalendarClock className="size-4" aria-hidden />Open calendar</Link>
          <a href="#work-status-board" className="inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2.5 text-[13px] font-medium text-slate-100 hover:bg-white/10 sm:min-h-10">View work <ArrowRight className="size-3.5" aria-hidden /></a>
        </div>}
        aside={
          <div className="min-w-0 space-y-2 rounded-2xl border border-white/15 bg-[#0b1430]/60 p-4 lg:w-[340px]">
            {reviewActions.length > 0 ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-1 text-[12px]">
                  <label htmlFor="work-review" className="font-semibold text-white">Review to run</label>
                  <span className="inline-flex items-center gap-1 text-[#c5d5ff]"><ShieldCheck className="size-3.5" aria-hidden />Read-only</span>
                </div>
                <Select id="work-review" aria-describedby="work-review-help" value={selected?.capability ?? ""} disabled={starting !== null}
                  onChange={(event) => { setSelectedCapability(event.target.value); setReviewError(null); }}
                  className="w-full min-w-0 truncate text-[16px] sm:text-[14px]">
                  {reviewActions.map((action) => (
                    <option key={action.capability} value={action.capability}>{action.label}{action.employeeName === workforceRoleShortName(AI_GROWTH_PARTNER_ROLE_KEY) ? "" : ` · ${action.employeeName}`}{action.available ? "" : " · Unavailable"}</option>
                  ))}
                </Select>
                <div id="work-review-help" aria-live="polite" className="text-[13px] leading-relaxed text-[#dce5fc]">
                  {selected?.available
                    ? reviewHints[selected.capability] ?? selected.description
                    : selected?.reason ?? "Choose an available review."}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button variant="brand" onClick={startReview} loading={starting !== null} disabled={!selected?.available || starting !== null}
                    aria-describedby="work-review-help" className="max-[380px]:w-full">
                    {!starting && <Play className="size-4" aria-hidden />}
                    {starting ? "Requesting review…" : "Start review"}
                  </Button>
                  {!selected?.available && canUsePartner && (
                    <Link prefetch={false} href="/growth-partner" className="inline-flex min-h-10 items-center gap-1 rounded-lg px-1 text-[13px] font-semibold text-[#dce5ff] hover:underline">Partner status <ArrowRight className="size-3.5" aria-hidden /></Link>
                  )}
                </div>
                {selected?.available && <p className="text-[12px] leading-relaxed text-[#cfdbf7]">Uses saved data. No outreach or changes to customer records.</p>}
              </>
            ) : (
              <p className="text-[13px] leading-relaxed text-slate-200">Your role does not have access to start reviews in this workspace.</p>
            )}
          </div>
        }
      />

      {reviewError && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/25 bg-warning-soft/60 px-4 py-3 text-[13px] text-warning-ink">
        <p className="min-w-0 [overflow-wrap:anywhere]">{reviewError}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => router.refresh()}>Refresh board</Button>
      </div>}
      {receipt && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/20 bg-primary-soft/60 px-4 py-2 text-[13px] text-primary-ink">
        <p><strong>{receipt.label}</strong> requested. Check the current status on the board.</p>
        <Link prefetch={false} href={`/work?job=${receipt.jobId}#work-job-${receipt.jobId}`} className="inline-flex min-h-10 items-center gap-1.5 font-semibold hover:underline">View review <ArrowRight className="size-4" aria-hidden /></Link>
      </div>}

      <dl aria-label="Work summary" className="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line bg-line shadow-soft lg:grid-cols-4">
        {[
          { label: "Running now", value: summary.active, detail: "Work currently in progress", icon: Activity, tone: "text-primary-ink" },
          { label: "Waiting for approval", value: summary.waiting, detail: "A person must decide", icon: ShieldCheck, tone: "text-warning-ink" },
          { label: "Needs attention", value: summary.needsAttention, detail: "Failed, blocked, awaiting approval or recovery", icon: AlertTriangle, tone: "text-warning-ink" },
          { label: "Completed today", value: summary.completedToday, detail: "In this workspace’s time zone", icon: CheckCircle2, tone: "text-success-ink" },
        ].map(({ label, value, detail, icon: Icon, tone }) => (
          <div key={label} className="min-w-0 bg-surface p-3.5 sm:px-5 sm:py-4">
            <dt className="flex items-start gap-2 text-[12px] font-medium leading-snug text-ink-2 sm:text-[13px]">
              <Icon aria-hidden className={cn("mt-px size-4 shrink-0", value ? tone : "text-muted")} />{label}
            </dt>
            <dd className="mt-1 text-[26px] font-semibold leading-tight tracking-tight text-ink tabular-nums">{value}</dd>
            <dd className="mt-1 text-[12px] leading-snug text-muted">{detail}</dd>
          </div>
        ))}
      </dl>

      {unavailable.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/25 bg-warning-soft/40 px-3 py-2 text-[13px] text-warning-ink">
          <p>We couldn’t load {unavailable.join(", ")}. Refresh to try again.</p>
          <Button variant="ghost" size="sm" onClick={() => router.refresh()}>Refresh</Button>
        </div>
      )}

      <div id="work-status-board" className="min-w-0 scroll-mt-20">
        <WorkBoardKanban
          key={focusJobId ?? filter}
          reviewAvailable={Boolean(reviewActions.some((action) => action.available))}
          schedulesUnavailable={loadedSchedules === null}
          jobs={jobs}
          employeeNames={employeeNames}
          schedules={schedules}
          filter={filter}
          scheduleOperatorEnabled={scheduleOperatorEnabled}
          timeZone={timeZone}
          focusJobId={focusJobId}
          referenceTime={referenceTime}
        />
      </div>

      {(monitoring || reports) && (
        <ProactiveWatch
          reports={reports === undefined ? [] : reports}
          monitoring={monitoring}
          timeZone={timeZone}
          focusReportId={focusReportId}
          canManageSchedules={canManageSchedules}
        />
      )}

      {canManageSchedules && loadedSchedules && (
        <div id="scheduled-work" className="scroll-mt-24">
        <Panel
          icon={<CalendarClock />}
          tone="neutral"
          title="Scheduled work"
          description="A read-only review or one explicitly approved AI Growth Partner research assignment. It only runs when both the row and the operator switch are enabled."
          action={
            <StatusPill tone={scheduleOperatorEnabled ? "success" : "warning"} size="sm">
              {scheduleOperatorEnabled ? "Operator switch on" : "Operator switch off"}
            </StatusPill>
          }
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-2">
              <label className="block min-w-[min(15rem,100%)] flex-1 text-[12px] font-medium text-ink-2">
                Work
                <Select className="mt-1" value={scheduleCapability} onChange={(event) => setScheduleCapability(event.target.value)} disabled={!scheduleOptions.length || editingSchedule !== null}>
                  {scheduleOptions.map((action) => (
                    <option key={action.capability} value={action.capability}>{action.label}{action.employeeName === workforceRoleShortName(AI_GROWTH_PARTNER_ROLE_KEY) ? "" : ` · ${action.employeeName}`}</option>
                  ))}
                </Select>
              </label>
              <label className="block text-[12px] font-medium text-ink-2">
                Cadence
                <Select className="mt-1" value={scheduleCadence} onChange={(event) => setScheduleCadence(event.target.value as "hourly" | "daily" | "weekly")}>
                  <option value="hourly">Hourly</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                </Select>
              </label>
              <Button variant="secondary" onClick={saveSchedule} loading={scheduleBusy === "save"} disabled={!canSaveSchedule || scheduleBusy !== null || !businessHoursValid || !recurrenceValid || unsupportedBusinessHours || !schedulePayloadValid}>
                {editingSchedule ? "Update paused schedule" : "Save paused schedule"}
              </Button>
              {editingSchedule && <Button variant="ghost" onClick={cancelScheduleEdit} disabled={scheduleBusy !== null}><X className="size-3.5" aria-hidden />Cancel edit</Button>}
            </div>
            {scheduleReason && <p className="text-[12px] text-warning-ink">{scheduleReason}</p>}
            {editingSchedule && <p className="rounded-xl border border-warning/25 bg-warning-soft/40 px-3 py-2 text-[12px] leading-relaxed text-warning-ink">Saving this edit pauses the schedule. Re-enable it after reviewing the updated local time and recurrence.</p>}
            {scheduleCadence !== "hourly" && (
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface-2/30 p-3">
                <label className="block text-[12px] font-medium text-ink-2">
                  Local run time · {timeZone}
                  <input type="time" aria-label="Schedule local run time" value={scheduleLocalTime} onChange={(event) => setScheduleLocalTime(event.target.value)} className="mt-1 block h-9 rounded-lg border border-line bg-surface px-2 text-[14px]" />
                </label>
                {scheduleCadence === "weekly" && <div className="min-w-0 flex-1">
                  <p className="mb-1 text-[12px] font-medium text-ink-2">Run on</p>
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Schedule weekdays">
                    {WEEKDAY_ORDER.map((day) => {
                      const active = scheduleWeekdays.includes(day);
                      return <button key={day} type="button" aria-pressed={active} onClick={() => setScheduleWeekdays((current) => active ? current.filter((item) => item !== day) : [...current, day])} className={active ? "min-h-8 rounded-lg bg-primary-soft px-2.5 text-[12px] font-semibold text-primary-ink ring-1 ring-inset ring-primary/20" : "min-h-8 rounded-lg border border-line px-2.5 text-[12px] font-medium text-ink-2 hover:bg-surface-2"}>{DAY_LABEL[day]}</button>;
                    })}
                  </div>
                </div>}
              </div>
            )}
            {unsupportedBusinessHours && <p role="alert" className="rounded-xl border border-danger/20 bg-danger-soft px-3 py-2 text-[12px] leading-relaxed text-danger-ink">This saved schedule uses different or multiple daily business-hour windows. It is unchanged; this editor will not overwrite hours it cannot preserve.</p>}
            {schedulingLeadResearch && (
              <div className="rounded-xl border border-line bg-surface-2/30 p-3">
                <label className="block text-[12px] font-medium text-ink-2" htmlFor="lead-research-assignment">
                  Approved research assignment
                </label>
                <Textarea
                  id="lead-research-assignment"
                  className="mt-1"
                  rows={2}
                  value={leadResearchPrompt}
                  onChange={(event) => setLeadResearchPrompt(event.target.value)}
                  placeholder="Find 20 independent dental clinics in Singapore"
                  aria-describedby="lead-research-assignment-hint"
                />
                <p id="lead-research-assignment-hint" className="mt-1 text-[12px] leading-relaxed text-muted">
                  AI Growth Partner will run exactly this assignment on the cadence, using public sources and the existing research gate. It never contacts a prospect. The schedule is saved paused, and the operator switch and Growth Partner readiness are still required.
                </p>
              </div>
            )}
            <div className="rounded-xl border border-line bg-surface-2/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-[12.5px] font-medium text-ink">
                  <Switch checked={restrictHours} aria-label="Only run during business hours" onCheckedChange={setRestrictHours} />
                  Only run during business hours
                </label>
                <span className="text-[12px] text-muted">Evaluated in {timeZone}</span>
              </div>
              {restrictHours && (
                <div className="mt-3 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-medium text-ink-2">From</span>
                    <input type="time" aria-label="Business hours start" value={businessStart} onChange={(event) => setBusinessStart(event.target.value)} className="h-9 rounded-lg border border-line bg-surface px-2 text-[13px]" />
                    <span className="font-medium text-ink-2">to</span>
                    <input type="time" aria-label="Business hours end" value={businessEnd} onChange={(event) => setBusinessEnd(event.target.value)} className="h-9 rounded-lg border border-line bg-surface px-2 text-[13px]" />
                  </div>
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Business days">
                    {WEEKDAY_ORDER.map((day) => {
                      const active = businessDays.includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setBusinessDays((current) => active ? current.filter((item) => item !== day) : [...current, day])}
                          className={active ? "min-h-8 rounded-lg bg-primary-soft px-2.5 text-[12px] font-semibold text-primary-ink ring-1 ring-inset ring-primary/20" : "min-h-8 rounded-lg border border-line px-2.5 text-[12px] font-medium text-muted hover:bg-surface-2"}
                        >
                          {DAY_LABEL[day]}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[12px] leading-relaxed text-muted">Outside these hours a due schedule is postponed to the next opening; it does not create a job in the middle of the night.</p>
                </div>
              )}
            </div>
            {!scheduleOperatorEnabled && (
              <p role="status" className="rounded-xl border border-warning/25 bg-warning-soft/40 px-3 py-2 text-[12px] leading-relaxed text-warning-ink">
                Scheduled work is paused for this workspace, so an enabled schedule will not create jobs yet.
              </p>
            )}
            {schedules.length === 0 ? (
              <p className="text-[12.5px] text-muted">No schedules yet. Saving one is always paused first.</p>
            ) : (
              <ul className="divide-y divide-line rounded-xl border border-line">
                {schedules.map((schedule) => (
                  <li key={schedule.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                    <Switch
                      checked={schedule.enabled}
                      disabled={scheduleBusy !== null || (!schedule.enabled && Boolean(schedule.unavailableReason))}
                      onCheckedChange={(next) => toggleSchedule(schedule.id, next)}
                      aria-label={`${schedule.enabled ? "Pause" : "Enable"} ${schedule.capabilityLabel} schedule`}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-semibold text-ink">{schedule.capabilityLabel} · {workforceIdentityLabel(schedule.employeeRole, schedule.employeeName)}</p>
                      {schedule.payload.prompt && <p className="mt-0.5 truncate text-[12px] text-ink-2" title={schedule.payload.prompt}>{schedule.payload.prompt}</p>}
                      <p className="mt-0.5 text-[12px] text-muted" suppressHydrationWarning>
                        {schedule.recurrenceRule
                          ? schedule.recurrenceRule.kind === "daily"
                            ? `Daily · ${schedule.recurrenceRule.localTime} · ${schedule.timezone}`
                            : `Weekly ${schedule.recurrenceRule.weekdays.map((day) => DAY_LABEL[day]).join(", ")} · ${schedule.recurrenceRule.localTime} · ${schedule.timezone}`
                          : `${sentenceCase(schedule.cadence)} interval`}
                        {` · ${scheduleNextOccurrenceLabel(schedule, referenceTime, timeZone)}`}
                        {schedule.lastRunAt ? ` · last ran ${relativeTime(schedule.lastRunAt)}` : " · not run yet"}
                        {Object.keys(schedule.businessHours).length ? " · business hours only" : " · any time"}
                        {schedule.lastSkippedReason ? ` · Last schedule check: ${workforceScheduleSkipReasonLabel(schedule.lastSkippedReason)}` : ""}
                        {schedule.enabled && !scheduleOperatorEnabled ? " · paused by operator" : ""}
                      </p>
                      {schedule.unavailableReason && <p className="text-[12px] text-warning-ink">{schedule.unavailableReason}</p>}
                    </div>
                    <Button type="button" variant="ghost" size="sm" onClick={() => beginScheduleEdit(schedule)} disabled={scheduleBusy !== null || Boolean(schedule.unavailableReason)} aria-label={`Edit ${schedule.capabilityLabel} schedule`}>
                      <Pencil className="size-3.5" aria-hidden />Edit
                    </Button>
                    <button
                      type="button"
                      onClick={() => removeSchedule(schedule.id)}
                      disabled={scheduleBusy !== null}
                      className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger-ink disabled:opacity-50"
                      aria-label={`Delete ${schedule.capabilityLabel} schedule`}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Panel>
        </div>
      )}

      {canManageTriggers && triggers && (
        <Panel
          icon={<Zap />}
          tone="neutral"
          title="Event triggers"
          description="A reviewed exceptional event can start one read-only review. It only runs when both the row and the operator switch are enabled."
          action={
            <StatusPill tone={triggerOperatorEnabled ? "success" : "warning"} size="sm">
              {triggerOperatorEnabled ? "Operator switch on" : "Operator switch off"}
            </StatusPill>
          }
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-2">
              <label className="block min-w-[min(15rem,100%)] flex-1 text-[12px] font-medium text-ink-2">
                Event
                <Select className="mt-1" value={triggerEvent} onChange={(event) => setTriggerEvent(event.target.value)} disabled={!TRIGGER_EVENT_TYPES.length || triggerBusy !== null}>
                  {TRIGGER_EVENT_TYPES.map((eventType) => (
                    <option key={eventType} value={eventType}>{TRIGGER_EVENT_LABELS[eventType] ?? eventType}</option>
                  ))}
                </Select>
              </label>
              <Button variant="secondary" onClick={saveTrigger} loading={triggerBusy === "save"} disabled={!selectedTriggerAction?.available || triggerBusy !== null || existingTrigger}>
                Save paused trigger
              </Button>
            </div>
            {existingTrigger && <p role="status" className="text-[12px] text-ink-2">A trigger for this event already exists. Use its controls below to manage it.</p>}
            {selectedTriggerAction?.reason && <p className="text-[12px] text-warning-ink">{selectedTriggerAction.reason}</p>}
            {!triggerOperatorEnabled && (
              <p role="status" className="rounded-xl border border-warning/25 bg-warning-soft/40 px-3 py-2 text-[12px] leading-relaxed text-warning-ink">
                Event-triggered work is paused for this workspace, so enabled triggers will not create jobs yet.
              </p>
            )}
            {triggers.length === 0 ? (
              <p className="text-[12.5px] text-muted">No event triggers yet. Saving one is always paused first.</p>
            ) : (
              <ul className="divide-y divide-line rounded-xl border border-line">
                {triggers.map((trigger) => (
                  <li key={trigger.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                    <Switch
                      checked={trigger.enabled}
                      disabled={triggerBusy !== null || (!trigger.enabled && Boolean(trigger.unavailableReason))}
                      onCheckedChange={(next) => toggleTrigger(trigger.id, next)}
                      aria-label={`${trigger.enabled ? "Pause" : "Enable"} ${TRIGGER_EVENT_LABELS[trigger.eventType] ?? trigger.eventType} trigger`}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12.5px] font-semibold text-ink">{TRIGGER_EVENT_LABELS[trigger.eventType] ?? trigger.eventType}</p>
                      <p className="mt-0.5 text-[12px] text-muted">
                        {trigger.capabilityLabel} · {workforceIdentityLabel(trigger.employeeRole, trigger.employeeName)} · last event #{trigger.lastEventId}
                        {trigger.enabled && !triggerOperatorEnabled ? " · paused by operator" : ""}
                      </p>
                      {trigger.unavailableReason && <p className="text-[12px] text-warning-ink">{trigger.unavailableReason}</p>}
                    </div>
                    <button
                      type="button"
                      onClick={() => removeTrigger(trigger.id)}
                      disabled={triggerBusy !== null}
                      className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger-ink disabled:opacity-50"
                      aria-label={`Delete ${TRIGGER_EVENT_LABELS[trigger.eventType] ?? trigger.eventType} trigger`}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Panel>
      )}

    </div>
    </WorkViewContext.Provider>
  );
}
