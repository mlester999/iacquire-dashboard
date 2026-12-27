"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, AlertTriangle, ArrowRight, CalendarClock, CheckCircle2, Clock3, List, Search, ShieldCheck } from "lucide-react";
import { AgentAvatar } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/primitives";
import { StatusPill } from "@/components/ui/status";
import { EvidenceChip } from "@/components/chat/evidence-chip";
import { WorkJobPanel } from "@/components/work/job-progress";
import { AGENT_BY_KEY, AI_GROWTH_PARTNER_ROLE_KEY, isAgentRoleKey, isWorkforceRoleKey, workforceActivityMatchesFilter, workforceIdentityLabel, type AgentRoleKey, type WorkforceActivityFilter, type WorkforceRoleKey } from "@/lib/agents";
import {
  addCalendarDays,
  calendarDateKeyAt,
  calendarTimestampLabel,
} from "@/lib/workforce-calendar-view";
import { projectWorkforceScheduleOccurrences } from "@/lib/workforce-schedule-recurrence";
import { cn, relativeTime } from "@/lib/utils";
import { isPreparedOnlyWork } from "@/lib/work-board-status";
import type { ScheduleView } from "@/server/workforce/schedules";
import type { WorkBoardJob, WorkBoardFilter } from "@/server/workforce/work-board";

type BoardView = "kanban" | "list";
type DateScope = "any" | "today" | "next7" | "past30";

interface PlannedWork {
  key: string;
  schedule: ScheduleView;
  startsAt: string;
}

const FILTERS: Array<{ key: WorkBoardFilter; label: string }> = [
  { key: "all", label: "All work" },
  { key: "active", label: "Active" },
  { key: "attention", label: "Needs attention" },
  { key: "completed", label: "Completed" },
];

const LANE_DEFS = [
  { key: "queued", label: "Queued", hint: "Ready for processing" },
  { key: "working", label: "Working", hint: "In progress" },
  { key: "recovery", label: "Recovery pending", hint: "Waiting to resume" },
  { key: "waiting", label: "Waiting for approval", hint: "A person must decide" },
  { key: "blocked", label: "Blocked", hint: "Needs a person" },
  { key: "prepared", label: "Prepared, not finished", hint: "Drafts waiting for a decision or still to send" },
  { key: "completed", label: "Completed", hint: "Saved execution evidence" },
  { key: "failed", label: "Failed", hint: "Execution did not complete" },
  { key: "cancelled", label: "Cancelled", hint: "Stop request recorded" },
  { key: "planned", label: "Planned", hint: "Future schedule dates only" },
] as const;

type LaneKey = (typeof LANE_DEFS)[number]["key"];

const JOB_TONE: Record<WorkBoardJob["status"], "primary" | "success" | "warning" | "danger" | "neutral" | "violet"> = {
  queued: "neutral",
  running: "primary",
  waiting_for_approval: "violet",
  blocked: "warning",
  failed: "danger",
  cancelled: "neutral",
  completed: "success",
};

function jobLane(job: WorkBoardJob): Exclude<LaneKey, "planned"> {
  if (job.recoveryPending) return "recovery";
  if (job.status === "running") return "working";
  if (job.status === "waiting_for_approval") return "waiting";
  if (isPreparedOnlyWork(job.status, job.evidence, job.capability)) return "prepared";
  return job.status;
}

function roleKey(value: string): AgentRoleKey | null {
  return isAgentRoleKey(value) ? value : null;
}

function identityLabel(role: string, name: string): string {
  return isWorkforceRoleKey(role) ? workforceIdentityLabel(role, name) : name || "AI identity";
}

function jobHref(job: WorkBoardJob, employeeNames?: Partial<Record<WorkforceRoleKey, string>>): string | null {
  if (job.capability === "lead_research" || job.capability === "lead_list_upload") return "/leads?tab=review";
  if (job.employeeRole === AI_GROWTH_PARTNER_ROLE_KEY) return job.conversationId ? "/growth-partner/conversation" : "/growth-partner";
  const key = roleKey(job.employeeRole);
  if (!key) return null;
  const meta = AGENT_BY_KEY[key];
  return employeeNames?.[key] ? `/employees/${meta.slug}` : "/growth-partner";
}

function buildPlannedWork(schedules: ScheduleView[], referenceTime: string): PlannedWork[] {
  const now = new Date(referenceTime);
  const from = new Date(now.getTime() - 60_000);
  const to = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  return schedules.flatMap((schedule) => {
    if (schedule.recurrenceInvalid) return [];
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: schedule.timezone }).format(now);
      const projection = projectWorkforceScheduleOccurrences({
        cadence: schedule.cadence,
        intervalMinutes: schedule.intervalMinutes,
        recurrenceRule: schedule.recurrenceRule,
        timezone: schedule.timezone,
        nextRunAt: schedule.nextRunAt,
        from,
        to,
        maxOccurrences: 40,
      });
      return projection.occurrences.map((occurrence) => ({
        key: `${schedule.id}:${occurrence.toISOString()}`,
        schedule,
        startsAt: occurrence.toISOString(),
      }));
    } catch {
      return [];
    }
  }).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

function matchesDateScope(
  scope: DateScope,
  kind: "job" | "planned",
  timestamp: string,
  today: string,
  timeZone: string,
): boolean {
  if (scope === "any") return true;
  const date = calendarDateKeyAt(new Date(timestamp), timeZone);
  if (scope === "today") return date === today;
  if (scope === "next7") return kind === "planned" && date >= today && date < addCalendarDays(today, 8);
  return kind === "job" && date >= addCalendarDays(today, -29) && date <= today;
}

function JobCard({
  job,
  timeZone,
  employeeNames,
  expanded,
  onToggle,
}: {
  job: WorkBoardJob;
  timeZone: string;
  employeeNames?: Partial<Record<WorkforceRoleKey, string>>;
  expanded: boolean;
  onToggle: () => void;
}) {
  const router = useRouter();
  const key = roleKey(job.employeeRole);
  const retainedProfileEnabled = key !== null && Boolean(employeeNames?.[key]);
  const meta = key && retainedProfileEnabled ? AGENT_BY_KEY[key] : null;
  const href = jobHref(job, employeeNames);
  const tone = job.recoveryPending ? "warning" : isPreparedOnlyWork(job.status, job.evidence, job.capability) ? "neutral" : JOB_TONE[job.status];
  const detail = job.recoveryPending
    ? "This job stopped reporting progress. Recovery is pending."
    : job.status === "running"
      ? job.stageLabel ?? "Working on the next recorded step."
      : job.resultSummary ?? job.failureMessage ?? job.stageLabel ?? "No further detail has been recorded.";

  return (
    <article id={`work-job-${job.id}`} className="min-w-0 scroll-mt-24 rounded-xl border border-line bg-surface p-3 shadow-soft transition [overflow-wrap:anywhere] hover:border-line-strong target:border-primary/50 target:ring-2 target:ring-primary/15">
      <div className="flex items-start gap-2.5">
        {meta ? <AgentAvatar role={meta} size="sm" /> : <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-violet-soft text-violet-ink"><Activity className="size-4" aria-hidden /></div>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusPill tone={tone} size="sm" dot={job.status === "running" && !job.recoveryPending}>{job.statusLabel}</StatusPill>
            <EvidenceChip evidence={job.evidence} timeZone={timeZone} />
            <span className="truncate text-[12px] text-muted">{identityLabel(job.employeeRole, job.employeeName)}</span>
          </div>
          <button type="button" onClick={onToggle} aria-expanded={expanded} className="mt-2 block w-full text-left">
            <span className="block text-[14px] font-semibold leading-snug text-ink">{job.title}</span>
            <span className="mt-1 line-clamp-3 block text-[12px] leading-relaxed text-muted">{detail}</span>
          </button>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line/70 pt-2.5 text-[12px] text-muted">
        <span className="inline-flex items-center gap-1"><Clock3 className="size-3" aria-hidden /><time dateTime={job.createdAt}>{calendarTimestampLabel(job.createdAt, timeZone)}</time></span>
        {job.resultCount > 0 && <span className="inline-flex items-center gap-1"><CheckCircle2 className="size-3 text-success" aria-hidden />{job.resultCount} result{job.resultCount === 1 ? "" : "s"}</span>}
      </div>
      {job.latestEvent && <p className="mt-2 line-clamp-2 text-[12px] leading-relaxed text-faint">Latest: {job.latestEvent.message} <span suppressHydrationWarning>· {relativeTime(job.latestEvent.createdAt)}</span></p>}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={onToggle} aria-expanded={expanded} className="inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-[12px] font-semibold text-ink-2 hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Activity className="size-3.5" aria-hidden />{expanded ? "Hide activity" : "Activity"}
        </button>
        <span className="flex flex-wrap items-center justify-end gap-1">
          {job.failureCode === "awaiting_connection" && job.failureHref && <Link prefetch={false} href={job.failureHref} className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-[12px] font-semibold text-warning-ink hover:bg-warning-soft/60">Fix connection<ArrowRight className="size-3.5" aria-hidden /></Link>}
          {href && <Link prefetch={false} href={href} className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-[12px] font-semibold text-primary hover:bg-primary-soft/60">{href === "/leads?tab=review" ? "Review" : job.employeeRole === AI_GROWTH_PARTNER_ROLE_KEY ? job.conversationId ? "Open Partner conversation" : "Partner Control Center" : retainedProfileEnabled ? "Open previous role profile" : "Open AI Growth Partner"}<ArrowRight className="size-3.5" aria-hidden /></Link>}
        </span>
      </div>
      {expanded && <WorkJobPanel jobId={job.id} timeZone={timeZone} className="mt-3" onStatusChange={(status, recoveryPending) => {
        if (status !== job.status || recoveryPending !== job.recoveryPending) router.refresh();
      }} />}
    </article>
  );
}

function PlannedCard({ item, operatorEnabled, timeZone, employeeNames }: { item: PlannedWork; operatorEnabled: boolean; timeZone: string; employeeNames?: Partial<Record<WorkforceRoleKey, string>> }) {
  const { schedule } = item;
  const scheduleRole = roleKey(schedule.employeeRole);
  const retainedProfileEnabled = scheduleRole !== null && Boolean(employeeNames?.[scheduleRole]);
  const mayCreateJob = schedule.enabled && operatorEnabled;
  const scheduleState = !schedule.enabled ? "Schedule paused" : operatorEnabled ? "Enabled" : "Operator off";
  return (
    <article className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="flex items-start gap-2.5">
        {schedule.employeeRole === AI_GROWTH_PARTNER_ROLE_KEY ? (
          <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-primary/15 bg-primary-soft text-[12px] font-bold text-primary-ink">GP</span>
        ) : scheduleRole && retainedProfileEnabled ? <AgentAvatar role={AGENT_BY_KEY[scheduleRole]} size="sm" /> : <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-muted"><Activity className="size-4" aria-hidden /></div>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex h-5 items-center gap-1 rounded-full border border-primary/15 bg-primary-soft px-2 text-[12px] font-semibold uppercase tracking-wide text-primary-ink"><CalendarClock className="size-3" aria-hidden />Scheduled · not a job</span>
            <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", mayCreateJob ? "bg-success-soft text-success-ink" : "bg-warning-soft text-warning-ink")}>{scheduleState}</span>
          </div>
          <h3 className="mt-2 text-[14px] font-semibold leading-snug text-ink">{schedule.capabilityLabel}</h3>
          <p className="mt-1 text-[12px] text-muted">{identityLabel(schedule.employeeRole, schedule.employeeName)} · <time dateTime={item.startsAt}>{calendarTimestampLabel(item.startsAt, timeZone)}</time></p>
        </div>
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-muted">
        {mayCreateJob
          ? "An occurrence is planned. The operator, AI runtime readiness and safety checks still apply before a job can be created."
          : !schedule.enabled
            ? "This schedule is paused. The occurrence is not a job."
            : "The operator switch is off, so this occurrence will not create a job."}
      </p>
      <Link prefetch={false} href="/work/calendar" className="mt-2 inline-flex min-h-7 items-center gap-1 rounded-lg px-1.5 text-[12px] font-semibold text-primary hover:bg-primary-soft/60">View calendar<ArrowRight className="size-3" aria-hidden /></Link>
    </article>
  );
}

export function WorkBoardKanban({
  reviewAvailable = false,
  schedulesUnavailable = false,
  jobs,
  employeeNames,
  schedules,
  filter,
  scheduleOperatorEnabled,
  timeZone,
  focusJobId,
  referenceTime,
}: {
  reviewAvailable?: boolean;
  schedulesUnavailable?: boolean;
  jobs: WorkBoardJob[];
  employeeNames?: Partial<Record<WorkforceRoleKey, string>>;
  schedules: ScheduleView[];
  filter: WorkBoardFilter;
  scheduleOperatorEnabled: boolean;
  timeZone: string;
  focusJobId: string | null;
  referenceTime: string;
}) {
  const router = useRouter();
  const [view, setView] = React.useState<BoardView>(focusJobId ? "list" : "kanban");
  const [query, setQuery] = React.useState("");
  const [workSourceFilter, setWorkSourceFilter] = React.useState<WorkforceActivityFilter>("all");
  const [dateScope, setDateScope] = React.useState<DateScope>("any");
  const [expanded, setExpanded] = React.useState<string | null>(focusJobId);
  const today = calendarDateKeyAt(new Date(referenceTime), timeZone);
  const planned = React.useMemo(() => filter === "all" ? buildPlannedWork(schedules, referenceTime) : [], [schedules, referenceTime, filter]);
  const representedRoles = React.useMemo(() => [...new Set([
    ...jobs.map((job) => job.employeeRole).filter(isWorkforceRoleKey),
    ...planned.map((item) => item.schedule.employeeRole),
  ])], [jobs, planned]);
  const hasPartnerWork = representedRoles.includes(AI_GROWTH_PARTNER_ROLE_KEY);
  const hasPreviousProfileWork = representedRoles.some((role) => role !== AI_GROWTH_PARTNER_ROLE_KEY);
  const cleanQuery = query.trim().toLocaleLowerCase();

  const filteredJobs = React.useMemo(() => jobs.filter((job) => {
    if (!workforceActivityMatchesFilter(job.employeeRole, workSourceFilter)) return false;
    if (!matchesDateScope(dateScope, "job", job.createdAt, today, timeZone)) return false;
    if (!cleanQuery) return true;
    return [job.title, job.employeeName, job.statusLabel, job.stageLabel, job.resultSummary, job.latestEvent?.message]
      .some((value) => value?.toLocaleLowerCase().includes(cleanQuery));
  }), [jobs, workSourceFilter, dateScope, today, timeZone, cleanQuery]);

  const filteredPlanned = React.useMemo(() => planned.filter((item) => {
    if (!workforceActivityMatchesFilter(item.schedule.employeeRole, workSourceFilter)) return false;
    if (!matchesDateScope(dateScope, "planned", item.startsAt, today, timeZone)) return false;
    if (!cleanQuery) return true;
    return [item.schedule.capabilityLabel, item.schedule.employeeName, "scheduled occurrence", "not a job"]
      .some((value) => value.toLocaleLowerCase().includes(cleanQuery));
  }), [planned, workSourceFilter, dateScope, today, timeZone, cleanQuery]);

  const jobsByLane = React.useMemo(() => {
    const grouped = new Map<Exclude<LaneKey, "planned">, WorkBoardJob[]>();
    for (const lane of LANE_DEFS) if (lane.key !== "planned") grouped.set(lane.key, []);
    for (const job of filteredJobs) grouped.get(jobLane(job))?.push(job);
    return grouped;
  }, [filteredJobs]);

  const workItemsExist = jobs.length > 0 || planned.length > 0;
  const populatedLanes = LANE_DEFS.filter((lane) => lane.key === "planned" ? filteredPlanned.length : jobsByLane.get(lane.key)?.length);
  const clearFilters = () => {
    setQuery("");
    setDateScope("any");
    setWorkSourceFilter("all");
  };
  React.useEffect(() => {
    if (focusJobId) document.getElementById(`work-job-${focusJobId}`)?.scrollIntoView?.({ block: "start" });
  }, [focusJobId]);

  return (
    <section aria-labelledby="work-status-board-heading" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="work-status-board-heading" className="text-[17px] font-semibold tracking-[-0.025em] text-ink">Status board</h2>
            <span className="rounded-md bg-surface-3 px-2 py-0.5 text-[12px] font-semibold tabular-nums text-ink-2">{filteredJobs.length + filteredPlanned.length}</span>
          </div>
          <p className="mt-1 text-[12px] text-muted">{filter === "all" ? "Recorded jobs and upcoming schedules are grouped separately." : "Showing recorded jobs only."}</p>
        </div>
        {workItemsExist && <div className="flex items-center gap-1 rounded-xl border border-line bg-surface-2 p-1" role="group" aria-label="Work board view">
          <button type="button" aria-pressed={view === "kanban"} onClick={() => setView("kanban")} className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium", view === "kanban" ? "bg-surface text-primary-ink shadow-soft" : "text-muted hover:text-ink")}><CalendarClock className="size-3.5" aria-hidden />Kanban</button>
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")} className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium", view === "list" ? "bg-surface text-primary-ink shadow-soft" : "text-muted hover:text-ink")}><List className="size-3.5" aria-hidden />Compact list</button>
        </div>}
      </div>

      {planned.length > 0 && <div className={cn("flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2.5", scheduleOperatorEnabled ? "border-success/20 bg-success-soft/60" : "border-warning/30 bg-warning-soft/70")} role="status">
        <AlertTriangle className={cn("size-4 shrink-0", scheduleOperatorEnabled ? "text-success-ink" : "text-warning-ink")} aria-hidden />
        <p className={cn("text-[12px] leading-relaxed", scheduleOperatorEnabled ? "text-success-ink" : "text-warning-ink")}>
          <strong>{scheduleOperatorEnabled ? "Operator switch on." : "Operator switch off."}</strong>{" "}
          {scheduleOperatorEnabled ? "Each enabled schedule still needs to pass safety checks." : "Scheduling is paused. Planned dates won’t start work."}
        </p>
      </div>}

      <nav className="flex flex-wrap items-center gap-1.5" aria-label="Filter AI work">
        {FILTERS.map((item) => <Link prefetch={false} key={item.key} href={item.key === "all" ? "/work" : `/work?status=${item.key}`} aria-current={filter === item.key ? "page" : undefined} className={cn("inline-flex min-h-8 items-center rounded-xl px-3 text-[12px] font-medium", filter === item.key ? "bg-primary-soft text-primary-ink ring-1 ring-inset ring-primary/20" : "text-muted hover:bg-surface-2 hover:text-ink")}>{item.label}</Link>)}
        <span className="ml-auto text-[12px] text-muted">Workspace time zone · {timeZone}</span>
      </nav>

      {focusJobId && !jobs.some((job) => job.id === focusJobId) && <p role="status" className="rounded-xl bg-warning-soft px-4 py-3 text-[13px] text-warning-ink">This job is outside the recent work shown here or is unavailable to your role.</p>}
      {workItemsExist && <div className="rounded-2xl border border-line bg-surface p-3 shadow-soft sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-[min(14rem,100%)] flex-1">
            <span className="sr-only">Search work</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search work and results" className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3 pl-9 text-[16px] sm:h-10 sm:text-[13px] text-ink placeholder:text-faint focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/10" />
          </label>
          <label className="sr-only" htmlFor="work-date-filter">Filter by date</label>
          <select id="work-date-filter" value={dateScope} onChange={(event) => setDateScope(event.target.value as DateScope)} className="h-11 max-w-full rounded-xl border border-line-strong bg-surface px-3 text-[16px] sm:h-10 sm:text-[13px] text-ink-2 focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/10">
            <option value="any">Any date</option>
            <option value="today">Today</option>
            {filter === "all" && planned.length > 0 && <option value="next7">Next 7 days (scheduled)</option>}
            <option value="past30">Past 30 days (created)</option>
          </select>
          <Button variant="secondary" size="sm" onClick={() => router.refresh()} className="h-10">Refresh</Button>
        </div>
        {(workSourceFilter !== "all" || (hasPartnerWork && hasPreviousProfileWork)) && <div className="relative mt-3 flex flex-wrap gap-1.5 pb-1" role="group" aria-label="Filter work source">
          <button type="button" aria-pressed={workSourceFilter === "all"} onClick={() => setWorkSourceFilter("all")} className={cn("h-8 shrink-0 rounded-full border px-3 text-[12px] font-semibold", workSourceFilter === "all" ? "border-primary/20 bg-primary-soft text-primary-ink" : "border-line bg-surface text-muted hover:bg-surface-2")}>All work</button>
          {hasPartnerWork && <button type="button" aria-pressed={workSourceFilter === "growth_partner"} onClick={() => setWorkSourceFilter("growth_partner")} className={cn("inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium", workSourceFilter === "growth_partner" ? "border-primary/20 bg-primary-soft text-primary-ink" : "border-line bg-surface text-muted hover:bg-surface-2")}><span className="flex size-5 items-center justify-center rounded-md bg-primary-soft text-[12px] font-bold text-primary-ink">GP</span>AI Growth Partner</button>}
          {hasPreviousProfileWork && <button type="button" aria-pressed={workSourceFilter === "previous_profiles"} onClick={() => setWorkSourceFilter("previous_profiles")} className={cn("h-8 shrink-0 rounded-full border px-3 text-[12px] font-medium", workSourceFilter === "previous_profiles" ? "border-primary/20 bg-primary-soft text-primary-ink" : "border-line bg-surface text-muted hover:bg-surface-2")}>Previous profile activity</button>}
        </div>}
      </div>}

      {!workItemsExist ? (
        <div className="rounded-2xl border border-line bg-surface">
          <EmptyState icon={<Activity className="size-5" />} compact title={filter === "all" ? "No recorded jobs to show" : "Nothing in this view"}
            description={filter !== "all" ? "Choose All work to see other statuses." : schedulesUnavailable ? "Schedules are unavailable. Refresh to check again." : reviewAvailable
              ? "Choose a review above to check your existing data. Its status and findings will appear here."
              : "Work you have permission to see will appear here once it starts."}
            action={reviewAvailable && filter === "all" ? <a className="inline-flex min-h-10 items-center gap-1 text-[13px] font-medium text-primary-ink hover:underline" href="#work-review">Choose a review <ArrowRight aria-hidden className="size-3.5" /></a> : undefined} />
        </div>
      ) : filteredJobs.length === 0 && filteredPlanned.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface">
          <EmptyState icon={<Search className="size-5" />} title="No work matches these filters" description="Try another term or widen the date range." action={<Button type="button" variant="secondary" size="sm" onClick={clearFilters}>Clear filters</Button>} compact />
        </div>
      ) : view === "kanban" ? (
        <div role="region" aria-label="Work grouped by status">
          <div className={cn("grid min-w-0 items-start gap-3", populatedLanes.length > 1 && "md:grid-cols-2", populatedLanes.length >= 3 && "xl:grid-cols-3")}>
            {populatedLanes.map((lane) => {
              const laneJobs = lane.key === "planned" ? [] : jobsByLane.get(lane.key) ?? [];
              const lanePlanned = lane.key === "planned" ? filteredPlanned : [];
              const count = laneJobs.length + lanePlanned.length;
              return (
                <section key={lane.key} aria-labelledby={`work-lane-${lane.key}`} className="min-w-0 rounded-2xl border border-line bg-surface-2/60 p-2.5">
                  <header className="mb-2 flex items-start justify-between gap-2 px-1 py-1">
                    <div className="min-w-0"><h3 id={`work-lane-${lane.key}`} className="truncate text-[12px] font-semibold text-ink">{lane.label}</h3><p className="mt-0.5 text-[12px] leading-snug text-muted">{lane.hint}</p></div>
                    <span className="inline-flex min-w-6 justify-center rounded-md bg-surface px-1.5 py-0.5 text-[12px] font-semibold tabular-nums text-ink-2">{count}</span>
                  </header>
                  <div className={cn("grid min-w-0 gap-2", populatedLanes.length === 1 && !expanded && count > 1 && "md:grid-cols-2 xl:grid-cols-3")}>
                    {lanePlanned.map((item) => <PlannedCard key={item.key} item={item} operatorEnabled={scheduleOperatorEnabled} timeZone={timeZone} employeeNames={employeeNames} />)}
                    {laneJobs.map((job) => <JobCard key={job.id} job={job} timeZone={timeZone} employeeNames={employeeNames} expanded={expanded === job.id} onToggle={() => setExpanded(expanded === job.id ? null : job.id)} />)}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-line bg-surface">
          <ul className="divide-y divide-line">
            {filteredPlanned.map((item) => <li key={item.key} className="p-3 sm:p-4"><PlannedCard item={item} operatorEnabled={scheduleOperatorEnabled} timeZone={timeZone} employeeNames={employeeNames} /></li>)}
            {filteredJobs.map((job) => <li key={job.id} className="p-3 sm:p-4"><JobCard job={job} timeZone={timeZone} employeeNames={employeeNames} expanded={expanded === job.id} onToggle={() => setExpanded(expanded === job.id ? null : job.id)} /></li>)}
          </ul>
        </div>
      )}

      <p className="flex items-start gap-2 text-[12px] leading-relaxed text-muted"><ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden />Each status reflects the latest saved activity. A planned date does not mean work has started.</p>
    </section>
  );
}
