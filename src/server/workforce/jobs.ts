import "server-only";
import { withSystem, withUser, type Queryable } from "@/server/db";
import { AppError } from "@/server/errors";
import { assertWithinLimits } from "@/server/usage";
import { assertJobAllowed, jobGate } from "@/server/automation/job-gate";
import type { OrgContext } from "@/server/tenancy/context";
import { signalWorkJobCancellation } from "@/server/workforce/work-cancel";
import { capabilityDefinition } from "@/lib/workforce-capabilities";
import { classifyCapability, type EvidenceClass, type EvidenceMarker } from "@/lib/evidence-class";

/**
 * Shared durable work foundation for AI employees.
 *
 * `agent_runs` records one Hermes invocation. A work job records the business task around it:
 * queued -> running -> (waiting_for_approval | blocked | failed | cancelled | completed), with
 * append-only stage/progress/evidence events. The UI must render persisted rows only.
 */

export const WORK_JOB_STATUSES = [
  "queued",
  "running",
  "waiting_for_approval",
  "blocked",
  "failed",
  "cancelled",
  "completed",
] as const;
export type WorkJobStatus = (typeof WORK_JOB_STATUSES)[number];

/** Jobs that have never been claimed are abandoned after this much time in the queue. */
export const STALE_QUEUED_MS = 30 * 60_000;
const STALE_QUEUED_SWEEP_LIMIT = 100;
/** The lease API clamps claims to at least this many seconds. */
export const WORK_JOB_MIN_LEASE_SECONDS = 30;
const SCHEDULE_FAILURES_BEFORE_PAUSE = 3;

export const WORK_JOB_STAGES = [
  "preparing",
  "scanning",
  "analyzing",
  "searching",
  "reviewing",
  "extracting",
  "verifying",
  "qualifying",
  "checking_duplicates",
  "preparing_results",
  "waiting_for_approval",
  "awaiting_connection",
  "completed",
  "blocked",
  "failed",
  "cancelled",
] as const;
export type WorkJobStage = (typeof WORK_JOB_STAGES)[number];

export const WORK_JOB_STAGE_LABELS: Record<WorkJobStage, string> = {
  preparing: "Preparing the work",
  scanning: "Reading persisted workspace records",
  analyzing: "Assessing impact and preparing recommendations",
  searching: "Searching approved public sources",
  reviewing: "Reviewing approved source evidence",
  extracting: "Extracting prospect details and evidence",
  verifying: "Verifying information against sources",
  qualifying: "Qualifying candidates against your criteria",
  checking_duplicates: "Checking candidate companies against existing CRM records",
  preparing_results: "Research completed. Preparing results for review.",
  waiting_for_approval: "Waiting for your approval",
  awaiting_connection: "Waiting for a connection",
  completed: "Completed",
  blocked: "Blocked and needs a person",
  failed: "Failed",
  cancelled: "Stopped",
};

export const WORK_JOB_STATUS_LABELS: Record<WorkJobStatus, string> = {
  queued: "Queued",
  running: "Working",
  waiting_for_approval: "Waiting for approval",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Stopped",
  completed: "Completed",
};

/** Where one drafted message stands right now, from the message's own status (the job's result only holds what was true when the job finished). */
export type DraftLiveStatus = "waiting" | "approved_queued" | "sent" | "blocked" | "discarded" | "unknown";

export function draftLiveStatus(messageStatus: string | null | undefined, blockedReason?: string | null): DraftLiveStatus {
  switch (messageStatus) {
    case "draft":
      return "waiting";
    case "queued":
    case "sending":
      return "approved_queued";
    case "sent":
    case "delivered":
    case "read":
      return "sent";
    case "blocked":
      return blockedReason === "discarded" ? "discarded" : "blocked";
    case "failed":
      return "blocked";
    default:
      return "unknown";
  }
}

/**
 * How many of a job's drafts are in each state. `waiting` is not decided yet, `queued` and `sent` were approved by a person, `blocked` could not go out (blocked, failed, or a
 * message that cannot be found, which is never guessed to be fine), and a draft a person discarded is none of them.
 */
export interface DraftCounts {
  total: number;
  waiting: number;
  queued: number;
  sent: number;
  blocked: number;
}

/** Counts one job's drafts from where each one stands now. */
export function countDraftStatuses(statuses: readonly DraftLiveStatus[]): DraftCounts {
  const count = (status: DraftLiveStatus) => statuses.filter((s) => s === status).length;
  return { total: statuses.length, waiting: count("waiting"), queued: count("approved_queued"), sent: count("sent"), blocked: count("blocked") + count("unknown") };
}

/**
 * What kind of thing a job's result is, computed from its own row and nothing stored. A job that has not finished has produced nothing yet, so it has no class (the panel shows
 * no chip) except one waiting for a decision, which is a proposal. A finished read-only review retrieved records. A finished proposal job (follow-up drafts) stays a proposal until a
 * person has decided its drafts: approved drafts that are only queued are an approved write, and it is a confirmed action only when every approved draft has really been sent.
 */
export function workJobEvidence(job: { id: string; capability: string; status: WorkJobStatus }, drafts?: DraftCounts | null): EvidenceMarker | null {
  if (job.capability === "lead_list_upload" && job.status === "completed") {
    return { v: 1, class: "completed_action", ledger: { kind: "work_job", id: job.id } };
  }
  if (job.capability === "crm_lead_import") {
    if (job.status === "waiting_for_approval") return { v: 1, class: "proposed_change", ledger: { kind: "work_job", id: job.id } };
    if (job.status === "completed") return { v: 1, class: "approved_write", ledger: { kind: "work_job", id: job.id } };
    return null;
  }
  const definition = capabilityDefinition(job.capability);
  if (!definition) return null;
  const marker = (cls: EvidenceClass): EvidenceMarker => ({ v: 1, class: cls, ledger: { kind: "work_job", id: job.id } });
  if (job.status === "waiting_for_approval") return marker("proposed_change");
  if (job.status !== "completed") return null;
  const base = classifyCapability(definition.risk);
  if (base !== "proposed_change" || !drafts) return marker(base);
  const approved = drafts.queued + drafts.sent;
  if (drafts.waiting > 0 || approved === 0) return marker("proposed_change");
  // A draft that could not go out (or cannot be found) keeps the job from reading as confirmed, whatever else was sent.
  return marker(drafts.sent === approved && drafts.blocked === 0 ? "completed_action" : "approved_write");
}

/**
 * The status words for a job. A finished review keeps "Completed" (it ran to the end and read what it read), but finished work that only prepared something must not say it was
 * done: a draft job reads "Ready for review" until a person decides the drafts, and "Completed" is kept for work whose effect is confirmed.
 */
export function workJobStatusLabel(job: { status: WorkJobStatus; recoveryPending: boolean; capability?: string }, evidence: EvidenceMarker | null, drafts?: DraftCounts | null): string {
  if (job.recoveryPending) return "Recovery pending";
  if (job.capability === "crm_lead_import" && job.status === "completed" && evidence?.class === "approved_write") return "Imported to CRM";
  if (job.status === "completed" && evidence) {
    if (evidence.class === "proposed_change") return "Ready for review";
    if (evidence.class === "approved_write") return drafts && drafts.blocked > 0 ? "Some drafts not sent" : "Approved, not yet sent";
  }
  return WORK_JOB_STATUS_LABELS[job.status];
}

export function isTerminalWorkJobStatus(status: WorkJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "blocked";
}

export function workJobStageLabel(stage: string | null | undefined): string | null {
  if (!stage) return null;
  return WORK_JOB_STAGE_LABELS[stage as WorkJobStage] ?? "Working";
}

export interface WorkJobRow {
  id: string;
  org_id: string;
  agent_instance_id: string;
  requested_by: string | null;
  capability: string;
  title: string;
  status: WorkJobStatus;
  stage: string | null;
  progress: Record<string, unknown>;
  input: Record<string, unknown>;
  result: Record<string, unknown>;
  result_summary: string | null;
  result_count: number;
  failure_code: string | null;
  failure_message: string | null;
  attempts: number;
  max_attempts: number;
  idempotency_key: string;
  conversation_id: string | null;
  cancel_requested_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  lease_owner?: string | null;
  lease_expires_at?: Date | string | null;
}

export interface WorkJobEventRow {
  id: string;
  job_id: string;
  kind: "stage" | "progress" | "notice" | "evidence" | "error" | "approval";
  stage: string | null;
  message: string;
  data: Record<string, unknown>;
  created_at: Date;
}

export interface CreateWorkJobInput {
  orgId: string;
  agentId: string;
  requestedBy: string | null;
  capability: string;
  title: string;
  idempotencyKey: string;
  input?: Record<string, unknown>;
  conversationId?: string | null;
  maxAttempts?: number;
}

/** Creates one job for an idempotency key. A duplicate request returns the existing job. */
export async function createWorkJob(db: Queryable, input: CreateWorkJobInput): Promise<{ id: string; created: boolean }> {
  if (input.conversationId) {
    const conversation = await db.query<{ id: string }>(
      "select id from chat_conversations where id = $1 and org_id = $2 and agent_instance_id = $3 and deleted_at is null",
      [input.conversationId, input.orgId, input.agentId],
    );
    if (!conversation.rows[0]) throw new AppError("not_found", "The conversation for this work was not found.");
  }
  const { rows } = await db.query<{ id: string }>(
    `insert into ai_work_jobs (org_id, agent_instance_id, requested_by, capability, title, input, idempotency_key, conversation_id, max_attempts)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
     on conflict (idempotency_key) do nothing
     returning id`,
    [
      input.orgId,
      input.agentId,
      input.requestedBy,
      input.capability,
      input.title.slice(0, 200),
      JSON.stringify(input.input ?? {}),
      input.idempotencyKey,
      input.conversationId ?? null,
      Math.min(10, Math.max(1, input.maxAttempts ?? 2)),
    ],
  );
  if (rows[0]) return { id: rows[0].id, created: true };

  const existing = await db.query<{ id: string; org_id: string; agent_instance_id: string }>(
    "select id, org_id, agent_instance_id from ai_work_jobs where idempotency_key = $1",
    [input.idempotencyKey],
  );
  const row = existing.rows[0];
  if (!row || row.org_id !== input.orgId || row.agent_instance_id !== input.agentId) {
    throw new AppError("conflict", "That work request is already attached to another employee.");
  }
  return { id: row.id, created: false };
}

export async function appendWorkEvent(
  db: Queryable,
  input: { jobId: string; orgId: string; kind: WorkJobEventRow["kind"]; stage?: WorkJobStage | null; message: string; data?: Record<string, unknown>; workerId?: string },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into ai_work_events (job_id, org_id, kind, stage, message, data)
     select j.id, j.org_id, $3, $4, $5, $6::jsonb
       from ai_work_jobs j
      where j.id = $1 and j.org_id = $2
        and ((j.status = 'running' and $7::text is not null and j.lease_owner = $7 and j.lease_expires_at > now())
          or (j.status <> 'running' and $7::text is null))
      for update of j
     returning id::text as id`,
    [input.jobId, input.orgId, input.kind, input.stage ?? null, input.message.slice(0, 500), JSON.stringify(input.data ?? {}), input.workerId ?? null],
  );
  if (!rows[0]) throw new AppError("conflict", "The work changed or its worker lease expired before this update was recorded.");
  return rows[0].id;
}

/** Records a real stage transition and its human-readable event in one transaction. */
export async function recordWorkStage(
  db: Queryable,
  input: {
    jobId: string;
    orgId: string;
    workerId: string;
    stage: WorkJobStage;
    message: string;
    progress?: Record<string, unknown>;
    data?: Record<string, unknown>;
    kind?: WorkJobEventRow["kind"];
  },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with updated as (
       update ai_work_jobs set stage = $3, progress = progress || $4::jsonb
        where id = $1 and org_id = $2 and status = 'running'
          and lease_owner = $5 and lease_expires_at > now()
        returning id, org_id
     )
     insert into ai_work_events (job_id, org_id, kind, stage, message, data)
     select updated.id, updated.org_id, $6, $3, $7, $8::jsonb from updated
     returning id::text as id`,
    [
      input.jobId,
      input.orgId,
      input.stage,
      JSON.stringify(input.progress ?? {}),
      input.workerId,
      input.kind ?? "stage",
      input.message.slice(0, 500),
      JSON.stringify(input.data ?? {}),
    ],
  );
  if (!rows[0]) throw new AppError("conflict", "This work job is no longer running.");
  return rows[0].id;
}

export async function recordWorkProgress(
  db: Queryable,
  input: { jobId: string; orgId: string; workerId: string; message: string; progress: Record<string, unknown>; data?: Record<string, unknown> },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with updated as (
       update ai_work_jobs set progress = progress || $3::jsonb
        where id = $1 and org_id = $2 and status = 'running'
          and lease_owner = $4 and lease_expires_at > now()
        returning id, org_id
     )
     insert into ai_work_events (job_id, org_id, kind, message, data)
     select updated.id, updated.org_id, 'progress', $5, $6::jsonb from updated
     returning id::text as id`,
    [
      input.jobId,
      input.orgId,
      JSON.stringify(input.progress),
      input.workerId,
      input.message.slice(0, 500),
      JSON.stringify({ ...(input.data ?? {}), progress: input.progress }),
    ],
  );
  if (!rows[0]) throw new AppError("conflict", "This work job is no longer running.");
  return rows[0].id;
}

/** Claims a queued job. Only one worker can hold the lease. */
export async function claimWorkJob(
  db: Queryable,
  input: { jobId: string; orgId: string; workerId: string; leaseSeconds?: number },
): Promise<WorkJobRow | null> {
  const lease = Math.min(3600, Math.max(WORK_JOB_MIN_LEASE_SECONDS, input.leaseSeconds ?? 120));
  const { rows } = await db.query<WorkJobRow>(
    `update ai_work_jobs
        set status = 'running', stage = 'preparing', attempts = attempts + 1,
            started_at = coalesce(started_at, now()),
            lease_owner = $3, lease_expires_at = now() + make_interval(secs => $4),
            failure_code = null, failure_message = null
      where id = $1 and org_id = $2 and status = 'queued' and cancel_requested_at is null
        and (lease_expires_at is null or lease_expires_at < now())
      returning *`,
    [input.jobId, input.orgId, input.workerId, lease],
  );
  return rows[0] ?? null;
}

/** Extends the lease and optionally merges progress counters. */
export async function heartbeatWorkJob(
  db: Queryable,
  input: { jobId: string; workerId: string; leaseSeconds?: number; progress?: Record<string, unknown> },
): Promise<boolean> {
  const lease = Math.min(3600, Math.max(WORK_JOB_MIN_LEASE_SECONDS, input.leaseSeconds ?? 120));
  const { rowCount } = await db.query(
    `update ai_work_jobs
        set lease_expires_at = now() + make_interval(secs => $3),
            progress = progress || $4::jsonb
      where id = $1 and lease_owner = $2 and status = 'running' and lease_expires_at > now()`,
    [input.jobId, input.workerId, lease, JSON.stringify(input.progress ?? {})],
  );
  return rowCount > 0;
}

export interface FinishWorkJobInput {
  jobId: string;
  orgId: string;
  workerId: string;
  status: Extract<WorkJobStatus, "completed" | "failed" | "cancelled" | "blocked" | "waiting_for_approval">;
  stage: WorkJobStage;
  result?: Record<string, unknown>;
  resultSummary?: string | null;
  resultCount?: number;
  failureCode?: string | null;
  failureMessage?: string | null;
  now?: Date;
  event?: { kind: WorkJobEventRow["kind"]; stage?: WorkJobStage | null; message: string; data?: Record<string, unknown> };
}

async function notifyWorkJobFailureAndPauseSchedule(db: Queryable, input: { jobId: string; orgId: string; now?: Date }): Promise<void> {
  const reports = await import("@/server/workforce/reports");
  await reports.publishWorkJobFailureReport(db, input);

  const scheduleRows = await db.query<{ id: string }>(
    `select id from ai_work_schedules
      where org_id = $1 and last_job_id = $2 and enabled = true
      for update`,
    [input.orgId, input.jobId],
  );
  const schedule = scheduleRows.rows[0];
  if (!schedule) return;

  const prefix = `schedule:${schedule.id}:`;
  const recent = await db.query<{ status: string }>(
    `select status from ai_work_jobs
      where org_id = $1 and idempotency_key like $2
      order by created_at desc, id desc
      limit $3`,
    [input.orgId, `${prefix}%`, SCHEDULE_FAILURES_BEFORE_PAUSE],
  );
  let failureCount = 0;
  for (const job of recent.rows) {
    if (job.status !== "failed" && job.status !== "blocked") break;
    failureCount += 1;
  }
  if (failureCount < SCHEDULE_FAILURES_BEFORE_PAUSE) return;

  const disabled = await db.query<{ id: string }>(
    `update ai_work_schedules
        set enabled = false, last_skipped_reason = 'consecutive_failures', last_skipped_at = now()
      where id = $1 and org_id = $2 and enabled = true
      returning id`,
    [schedule.id, input.orgId],
  );
  if (!disabled.rows[0]) return;
  await reports.publishScheduleAutoDisabledReport(db, {
    orgId: input.orgId,
    scheduleId: schedule.id,
    jobId: input.jobId,
    failureCount,
    now: input.now,
  });
}

/** Sets a terminal (or approval-waiting) state. Idempotent: a second finish returns false. */
export async function finishWorkJob(db: Queryable, input: FinishWorkJobInput): Promise<boolean> {
  const { rows } = await db.query<{
    id: string; capability: string; status: WorkJobStatus; failure_message: string | null; cancelled_by_request: boolean;
  }>(
    `with finished as (
       update ai_work_jobs
          set status = case when cancel_requested_at is not null and $3 <> 'cancelled' then 'cancelled' else $3 end,
              stage = case when cancel_requested_at is not null and $3 <> 'cancelled' then 'cancelled' else $4 end,
              result = case when cancel_requested_at is not null and $3 <> 'cancelled' then '{}'::jsonb else $5::jsonb end,
              result_summary = case when cancel_requested_at is not null and $3 <> 'cancelled' then null else $6 end,
              result_count = case when cancel_requested_at is not null and $3 <> 'cancelled' then 0 else $7 end,
              failure_code = case when cancel_requested_at is not null and $3 <> 'cancelled' then 'cancelled' else $8 end,
              failure_message = case when cancel_requested_at is not null and $3 <> 'cancelled' then 'The work was stopped before it completed.' else $9 end,
              lease_owner = null, lease_expires_at = null, finished_at = now()
        where id = $1 and org_id = $2 and status in ('running', 'waiting_for_approval', 'blocked')
          and lease_owner = $10 and lease_expires_at > now()
        returning id, org_id, capability, status, failure_message, (cancel_requested_at is not null and $3 <> 'cancelled') as cancelled_by_request
     ),
     finished_event as (
       insert into ai_work_events (job_id, org_id, kind, stage, message, data)
       select f.id, f.org_id,
              case when f.cancelled_by_request then 'notice' else $11::text end,
              case when f.cancelled_by_request then 'cancelled' else $12::text end,
              case when f.cancelled_by_request then 'The work was stopped before it completed.' else left($13::text, 500) end,
              case when f.cancelled_by_request then '{}'::jsonb else $14::jsonb end
         from finished f
        where $13::text is not null or f.cancelled_by_request
       returning id
     )
     select f.id, f.capability, f.status, f.failure_message, f.cancelled_by_request
       from finished f cross join (select count(*) from finished_event) event_count`,
    [
      input.jobId,
      input.orgId,
      input.status,
      input.stage,
      JSON.stringify(input.result ?? {}),
      input.resultSummary?.slice(0, 1000) ?? null,
      Math.max(0, Math.floor(input.resultCount ?? 0)),
      input.failureCode?.slice(0, 80) ?? null,
      input.failureMessage?.slice(0, 1000) ?? null,
      input.workerId,
      input.event?.kind ?? null,
      input.event?.stage ?? null,
      input.event?.message ?? null,
      JSON.stringify(input.event?.data ?? {}),
    ],
  );
  const finished = rows[0];
  if (!finished) return false;
  // A worker can stop before the research handler runs. Only settle a still-active request,
  // preserving any more specific outcome the handler already recorded.
  if (finished.capability === "lead_research" && ["failed", "blocked", "cancelled"].includes(finished.status)) {
    await db.query(
      `update lead_research_requests
          set status = $3, failure_reason = $4, completed_at = case when $3 = 'waiting_for_agent' then null else now() end
        where org_id = $1 and work_job_id = $2 and status in ('queued', 'running')`,
      [input.orgId, finished.id, finished.status === "blocked" ? "waiting_for_agent" : finished.status, finished.failure_message?.slice(0, 500) ?? null],
    );
  }
  if (finished.status === "failed" || finished.status === "blocked") {
    await notifyWorkJobFailureAndPauseSchedule(db, { jobId: input.jobId, orgId: input.orgId, now: input.now });
  }
  // A persisted stop wins over a worker's late result, and false prevents success-only follow-up
  // (such as publishing a review report) from running after this update.
  return !finished.cancelled_by_request;
}

/** Locks a live lease while a worker persists a capability-specific side effect. */
export async function lockActiveWorkJobLease(
  db: Queryable,
  input: { jobId: string; orgId: string; workerId: string; allowCancelRequested?: boolean },
): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(
    `select id from ai_work_jobs
      where id = $1 and org_id = $2 and status = 'running'
        and lease_owner = $3 and lease_expires_at > now()
        and ($4::boolean or cancel_requested_at is null)
      for update`,
    [input.jobId, input.orgId, input.workerId, input.allowCancelRequested ?? false],
  );
  return rows.length > 0;
}

/** Requests cancellation. A queued job is cancelled immediately; a running job is signalled. */
export async function requestWorkJobCancel(db: Queryable, input: { jobId: string; orgId: string }): Promise<"cancelled" | "cancel_requested"> {
  const { rows } = await db.query<{ status: WorkJobStatus; lease_owner: string | null; lease_active: boolean }>(
    `select status, lease_owner,
            (lease_owner is not null and lease_expires_at is not null and lease_expires_at > now()) as lease_active
       from ai_work_jobs where id = $1 and org_id = $2 for update`,
    [input.jobId, input.orgId],
  );
  const row = rows[0];
  if (!row) throw new AppError("not_found", "Work job not found.");
  if (isTerminalWorkJobStatus(row.status)) throw new AppError("conflict", "This work has already finished.");
  if (row.status === "queued" || row.status === "waiting_for_approval") {
    const res = await db.query(
      `update ai_work_jobs set status = 'cancelled', stage = 'cancelled', cancel_requested_at = now(),
              lease_owner = null, lease_expires_at = null, finished_at = now()
        where id = $1 and org_id = $2 and status in ('queued', 'waiting_for_approval')`,
      [input.jobId, input.orgId],
    );
    if (res.rowCount) {
      await appendWorkEvent(db, { jobId: input.jobId, orgId: input.orgId, kind: "notice", stage: "cancelled", message: "Work was stopped before it continued." });
      return "cancelled";
    }
  }
  await db.query(
    "update ai_work_jobs set cancel_requested_at = coalesce(cancel_requested_at, now()) where id = $1 and org_id = $2 and status = 'running'",
    [input.jobId, input.orgId],
  );
  if (row.status === "running" && row.lease_active && row.lease_owner) {
    await appendWorkEvent(db, {
      jobId: input.jobId,
      orgId: input.orgId,
      workerId: row.lease_owner,
      kind: "notice",
      message: "Stop requested. The employee will stop at the next safe point.",
    });
  }
  return "cancel_requested";
}

/** Re-queues a finished job. The next claim increments the attempt count; the input is unchanged. */
export async function retryWorkJob(db: Queryable, input: { jobId: string; orgId: string }): Promise<boolean> {
  const { rows } = await db.query<{ capability: string }>(
    `update ai_work_jobs
        set status = 'queued', stage = null, lease_owner = null, lease_expires_at = null,
            cancel_requested_at = null, failure_code = null, failure_message = null,
            finished_at = null, max_attempts = greatest(max_attempts, attempts + 1)
      where id = $1 and org_id = $2 and status in ('failed', 'blocked', 'cancelled')
      returning capability`,
    [input.jobId, input.orgId],
  );
  if (!rows[0]) return false;
  if (rows[0].capability === "lead_research") {
    await db.query(
      `update lead_research_requests
          set status = 'queued', failure_reason = null, completed_at = null
        where org_id = $1 and work_job_id = $2 and status in ('waiting_for_agent', 'failed', 'cancelled')`,
      [input.orgId, input.jobId],
    );
  }
  await appendWorkEvent(db, { jobId: input.jobId, orgId: input.orgId, kind: "notice", message: "Work was queued to run again." });
  return true;
}

export async function getWorkJob(db: Queryable, orgId: string, jobId: string): Promise<WorkJobRow | null> {
  const { rows } = await db.query<WorkJobRow>("select * from ai_work_jobs where id = $1 and org_id = $2", [jobId, orgId]);
  return rows[0] ?? null;
}

export async function listWorkJobEvents(
  db: Queryable,
  input: { orgId: string; jobId: string; afterId?: string | null; limit?: number },
): Promise<WorkJobEventRow[]> {
  const after = input.afterId && /^\d+$/.test(input.afterId) ? input.afterId : null;
  const limit = Math.min(200, Math.max(1, input.limit ?? 100));
  const { rows } = await db.query<WorkJobEventRow>(
    `select id::text as id, job_id, kind, stage, message, data, created_at
       from ai_work_events
      where org_id = $1 and job_id = $2 and ($3::bigint is null or id > $3::bigint)
      order by id asc limit $4`,
    [input.orgId, input.jobId, after, limit],
  );
  return rows;
}

export async function listActiveWorkJobsForAgent(db: Queryable, orgId: string, agentId: string): Promise<WorkJobRow[]> {
  const { rows } = await db.query<WorkJobRow>(
    `select * from ai_work_jobs
      where org_id = $1 and agent_instance_id = $2 and status in ('queued', 'running', 'waiting_for_approval', 'blocked')
      order by created_at asc limit 20`,
    [orgId, agentId],
  );
  return rows;
}

/** Queued jobs the tick worker may run. */
export async function listRunnableWorkJobs(limit = 3): Promise<WorkJobRow[]> {
  const { rows } = await withSystem((db) =>
    db.query<WorkJobRow>(
      `select * from ai_work_jobs
        where status = 'queued' and cancel_requested_at is null
        order by created_at asc limit $1`,
      [Math.min(10, Math.max(1, limit))],
    ),
  );
  return rows;
}

/** Cancels old queued jobs that no worker has ever claimed, with durable failure and event evidence. */
export async function staleQueuedJobs(db: Queryable, olderThanMs: number, onlyJobIds?: readonly string[]): Promise<string[]> {
  if (onlyJobIds && onlyJobIds.length === 0) return [];
  const ageMs = Number.isFinite(olderThanMs) ? Math.max(0, Math.floor(olderThanMs)) : STALE_QUEUED_MS;
  const jobIds = onlyJobIds ? [...onlyJobIds] : null;
  const { rows } = await db.query<{ id: string; org_id: string; capability: string }>(
    `with stale as (
       select id
         from ai_work_jobs
        where status = 'queued' and attempts = 0 and started_at is null
          and lease_owner is null and lease_expires_at is null and cancel_requested_at is null
          and created_at <= now() - ($1::double precision * interval '1 millisecond')
          and ($2::uuid[] is null or id = any($2::uuid[]))
        order by created_at asc
        for update skip locked
        limit case when $2::uuid[] is null then $3::int else cardinality($2::uuid[]) end
     ), cancelled as (
       update ai_work_jobs j
          set status = 'cancelled', stage = 'cancelled', failure_code = 'stale_queued',
              failure_message = 'This work was queued for over 30 minutes without a worker claim and was cancelled as stale.',
              lease_owner = null, lease_expires_at = null, finished_at = now()
         from stale s
        where j.id = s.id and j.status = 'queued' and j.cancel_requested_at is null
        returning j.id, j.org_id, j.capability
     )
     select id, org_id, capability from cancelled`,
    [ageMs, jobIds, STALE_QUEUED_SWEEP_LIMIT],
  );
  for (const job of rows) {
    await appendWorkEvent(db, {
      jobId: job.id,
      orgId: job.org_id,
      kind: "notice",
      stage: "cancelled",
      message: "This work was queued for over 30 minutes without a worker claim and was cancelled as stale.",
    });
    if (job.capability === "lead_research") {
      await db.query(
        `update lead_research_requests set status = 'failed',
                failure_reason = 'The research was queued for over 30 minutes without a worker claim and was cancelled as stale.',
                completed_at = now()
          where org_id = $1 and work_job_id = $2 and status in ('queued', 'running', 'waiting_for_agent')`,
        [job.org_id, job.id],
      );
    }
  }
  return rows.map((job) => job.id);
}

/**
 * Recovery for a crashed or stopped worker. A lost lease is retried while attempts remain, then
 * failed with an honest reason. Cancel requests left by a dead worker are settled here. Never
 * deletes evidence and never claims the work succeeded.
 */
export async function recoverExpiredWorkJobs(): Promise<{ retried: number; failed: number; cancelled: number; requeuedIds: string[] }> {
  return withSystem(async (db) => {
    const { rows } = await db.query<{
      id: string; org_id: string; attempts: number; max_attempts: number; cancel_requested_at: Date | null; stage: string | null; capability: string;
    }>(
      `select id, org_id, attempts, max_attempts, cancel_requested_at, stage, capability
         from ai_work_jobs
        where status = 'running'
          and (lease_owner is null or lease_expires_at is null or lease_expires_at <= now())
        order by case when lease_owner is null or lease_expires_at is null then 0 else 1 end,
                 lease_expires_at asc nulls first
        for update skip locked
        limit 20`,
    );
    const settleResearchRequest = async (job: { id: string; org_id: string; capability: string }, status: "cancelled" | "failed", reason: string) => {
      if (job.capability !== "lead_research") return;
      await db.query(
        `update lead_research_requests set status = $3, failure_reason = $4, completed_at = now()
          where org_id = $1 and work_job_id = $2 and status in ('queued', 'running', 'waiting_for_agent')`,
        [job.org_id, job.id, status, reason],
      );
    };
    let retried = 0;
    let failed = 0;
    let cancelled = 0;
    const requeuedIds: string[] = [];
    for (const job of rows) {
      if (job.cancel_requested_at) {
        await db.query(
          `update ai_work_jobs set status = 'cancelled', stage = 'cancelled', lease_owner = null, lease_expires_at = null, finished_at = now()
            where id = $1 and org_id = $2`,
          [job.id, job.org_id],
        );
        await appendWorkEvent(db, { jobId: job.id, orgId: job.org_id, kind: "notice", stage: "cancelled", message: "Work was stopped." });
        await settleResearchRequest(job, "cancelled", "The research was stopped.");
        cancelled += 1;
      } else if (job.attempts < job.max_attempts) {
        await db.query(
          `update ai_work_jobs set status = 'queued', stage = null, lease_owner = null, lease_expires_at = null
            where id = $1 and org_id = $2`,
          [job.id, job.org_id],
        );
        await appendWorkEvent(db, {
          jobId: job.id,
          orgId: job.org_id,
          kind: "notice",
          message: "The worker stopped unexpectedly. The work was queued to retry; no result was claimed.",
        });
        retried += 1;
        requeuedIds.push(job.id);
      } else {
        const failedJob = await db.query(
          `update ai_work_jobs set status = 'failed', stage = 'failed', failure_code = 'worker_lost',
                  failure_message = 'The worker stopped before the work completed.', lease_owner = null, lease_expires_at = null, finished_at = now()
            where id = $1 and org_id = $2
            returning id`,
          [job.id, job.org_id],
        );
        await appendWorkEvent(db, {
          jobId: job.id,
          orgId: job.org_id,
          kind: "error",
          stage: "failed",
          message: "The worker stopped before the work completed. It was not retried automatically because its attempts were exhausted.",
        });
        await settleResearchRequest(job, "failed", "The worker stopped before the research completed.");
        if (failedJob.rows[0]) await notifyWorkJobFailureAndPauseSchedule(db, { jobId: job.id, orgId: job.org_id });
        failed += 1;
      }
    }
    // A queued cancellation may have been written while no worker was looking.
    const queuedCancel = await db.query<{ id: string; org_id: string; capability: string }>(
      `update ai_work_jobs set status = 'cancelled', stage = 'cancelled', finished_at = now()
        where status = 'queued' and cancel_requested_at is not null
        returning id, org_id, capability`,
    );
    for (const job of queuedCancel.rows) {
      await appendWorkEvent(db, { jobId: job.id, orgId: job.org_id, kind: "notice", stage: "cancelled", message: "Work was stopped before it started." });
      await settleResearchRequest(job, "cancelled", "The research was stopped before it started.");
      cancelled += 1;
    }
    return { retried, failed, cancelled, requeuedIds };
  });
}

// ---------------------------------------------------------------------------
// Authenticated views and actions (row-level security plus explicit checks)
// ---------------------------------------------------------------------------

export interface WorkJobView {
  id: string;
  capability: string;
  title: string;
  status: WorkJobStatus;
  statusLabel: string;
  recoveryPending: boolean;
  /** What kind of thing this work produced (computed on read, never stored). Null until it has produced something. */
  evidence: EvidenceMarker | null;
  stage: string | null;
  stageLabel: string | null;
  progress: Record<string, unknown>;
  result: Record<string, unknown>;
  resultSummary: string | null;
  resultCount: number;
  failureCode: string | null;
  failureMessage: string | null;
  failureHref?: string | null;
  attempts: number;
  cancelRequested: boolean;
  canCancel: boolean;
  canRetry: boolean;
  /** Completed review plus tasks.manage: a finding can become an internal follow-up task. */
  canCreateTask: boolean;
  conversationId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  events: Array<{ id: string; kind: WorkJobEventRow["kind"]; stage: string | null; stageLabel: string | null; message: string; data: Record<string, unknown>; createdAt: string }>;
}

function canViewJob(ctx: OrgContext, job: WorkJobRow): boolean {
  if (job.requested_by === ctx.user.id) return true;
  return ctx.can("activity.view");
}

function canStopJob(ctx: OrgContext, job: WorkJobRow): boolean {
  if (!ctx.can("agents.use") || !canViewJob(ctx, job)) return false;
  // A requester may still stop their own research after losing authority to start another run.
  return job.capability !== "lead_research" || job.requested_by === ctx.user.id || ctx.can("leads.research");
}

function canRetryJob(ctx: OrgContext, job: WorkJobRow): boolean {
  if (!ctx.can("agents.use") || !canViewJob(ctx, job)) return false;
  const definition = capabilityDefinition(job.capability);
  if (!definition || !ctx.can(definition.requiredPermission)) return false;
  return (definition.additionalPermissions ?? []).every((permission) => ctx.can(permission));
}

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A follow-up draft job's result lists the drafts as they were when the job finished, all "draft". This reads each draft's message now (its status and the reason it was blocked,
 * never its body, and only messages of this workspace) and adds `liveStatus` and `liveDetail` to each, so the panel never keeps saying "draft" after a person approved, sent or
 * discarded it. Any other job's result is returned as it is. A draft whose message cannot be found is "unknown", not guessed.
 */
async function withLiveDraftStatus(orgId: string, job: WorkJobRow): Promise<{ value: Record<string, unknown>; counts: DraftCounts | null }> {
  const base = job.result ?? {};
  if (job.capability !== "pipeline_followup_drafts" || !Array.isArray(base.drafts)) return { value: base, counts: null };
  const drafts = (base.drafts as unknown[]).filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item));
  const ids = [...new Set(drafts.map((draft) => draft.messageId).filter((id): id is string => typeof id === "string" && MESSAGE_ID.test(id)))];
  const live = await readLiveDrafts(orgId, ids);
  const statuses: DraftLiveStatus[] = [];
  const withStatus = drafts.map((draft) => {
    const message = typeof draft.messageId === "string" ? live.get(draft.messageId) : undefined;
    const status = draftLiveStatus(message?.status, message?.reason);
    statuses.push(status);
    return { ...draft, liveStatus: status, liveDetail: status === "blocked" ? (message?.detail ?? message?.reason ?? null)?.slice(0, 200) ?? null : null };
  });
  return { value: { ...base, drafts: withStatus }, counts: countDraftStatuses(statuses) };
}

interface LiveDraft {
  status: string;
  reason: string | null;
  detail: string | null;
}

/** The current status (and the recorded reason, never the body) of drafted messages of this workspace. An id from another workspace finds nothing. */
async function readLiveDrafts(orgId: string, ids: readonly string[]): Promise<Map<string, LiveDraft>> {
  const live = new Map<string, LiveDraft>();
  if (!ids.length) return live;
  const { rows } = await withSystem((db) =>
    db.query<{ id: string; status: string; blocked_reason: string | null; status_detail: string | null }>(
      "select id, status, blocked_reason, status_detail from conversation_messages where org_id = $1 and id = any($2::uuid[])",
      [orgId, ids],
    ),
  );
  for (const row of rows) live.set(row.id, { status: row.status, reason: row.blocked_reason, detail: row.status_detail });
  return live;
}

/**
 * Draft counts for a list of finished follow-up jobs, for the screens that list many jobs (the work board, the calendar). `draftMessageIds` is each job's drafts' message ids in
 * order (null for a draft with no usable id). The statuses are read once with trusted access to this workspace's messages, status only, so a person who cannot open a draft's
 * conversation still sees the draft counted the way the job panel counts it; a draft that cannot be found counts as not sent, never as fine.
 */
export async function loadDraftCountsForJobs(orgId: string, jobs: ReadonlyArray<{ id: string; draftMessageIds: unknown }>): Promise<Map<string, DraftCounts>> {
  const lists = new Map<string, Array<string | null>>();
  for (const job of jobs) {
    if (!Array.isArray(job.draftMessageIds)) continue;
    lists.set(job.id, job.draftMessageIds.map((id) => (typeof id === "string" && MESSAGE_ID.test(id) ? id : null)));
  }
  const ids = [...new Set([...lists.values()].flat().filter((id): id is string => id !== null))];
  const live = await readLiveDrafts(orgId, ids);
  const out = new Map<string, DraftCounts>();
  for (const [jobId, list] of lists) {
    out.set(jobId, countDraftStatuses(list.map((id) => {
      const message = id ? live.get(id) : undefined;
      return draftLiveStatus(message?.status, message?.reason);
    })));
  }
  return out;
}

/** SQL for the column `draft_message_ids` that `loadDraftCountsForJobs` reads (the job table is aliased `j`). Null for any job that is not a finished follow-up draft job. */
export const DRAFT_MESSAGE_IDS_SQL = `case when j.capability = 'pipeline_followup_drafts' and j.status = 'completed' and jsonb_typeof(j.result -> 'drafts') = 'array'
  then (select coalesce(jsonb_agg(d ->> 'messageId'), '[]'::jsonb) from jsonb_array_elements(j.result -> 'drafts') d) end`;

export async function getWorkJobView(ctx: OrgContext, jobId: string, options: { afterId?: string | null } = {}): Promise<WorkJobView | null> {
  if (!ctx.can("agents.use") && !ctx.can("activity.view")) throw new AppError("forbidden", "Your role can't view AI work.");
  const data = await withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<WorkJobRow & { lease_active: boolean }>(
      `select j.*,
              (j.lease_owner is not null and j.lease_expires_at is not null and j.lease_expires_at > now()) as lease_active
         from ai_work_jobs j
        where j.id = $1 and j.org_id = $2`,
      [jobId, ctx.org.orgId],
    );
    const job = rows[0];
    if (!job) return null;
    const events = await listWorkJobEvents(db, { orgId: ctx.org.orgId, jobId, afterId: options.afterId, limit: 200 });
    return { job, events };
  });
  if (!data) return null;
  if (!canViewJob(ctx, data.job)) throw new AppError("forbidden", "You don't have access to this work.");
  const job = data.job;
  const recoveryPending = job.status === "running" && !job.lease_active;
  const elapsedEnd = job.finished_at ? new Date(job.finished_at).getTime() : Date.now();
  const started = job.started_at ? new Date(job.started_at).getTime() : null;
  const result = await withLiveDraftStatus(ctx.org.orgId, job);
  const evidence = workJobEvidence(job, result.counts);
  return {
    id: job.id,
    capability: job.capability,
    title: job.title,
    status: job.status,
    statusLabel: job.failure_code === "awaiting_connection"
      ? "Waiting for connection"
      : workJobStatusLabel({ status: job.status, recoveryPending, capability: job.capability }, evidence, result.counts),
    recoveryPending,
    evidence,
    stage: job.stage,
    stageLabel: workJobStageLabel(job.stage),
    progress: job.progress ?? {},
    result: result.value,
    resultSummary: job.result_summary,
    resultCount: job.result_count,
    failureCode: job.failure_code,
    failureMessage: job.failure_message,
    failureHref: job.failure_code === "awaiting_connection"
      ? [...data.events].reverse().map((event) => event.data?.href).find((href): href is string => typeof href === "string" && href.startsWith("/") && !href.startsWith("//") && !href.includes("\\")) ?? null
      : null,
    attempts: job.attempts,
    cancelRequested: Boolean(job.cancel_requested_at),
    canCancel: job.capability !== "crm_lead_import" && !isTerminalWorkJobStatus(job.status) && !job.cancel_requested_at && canStopJob(ctx, job),
    canRetry: job.capability !== "crm_lead_import" && ["failed", "blocked", "cancelled"].includes(job.status) && canRetryJob(ctx, job)
      && (await withSystem((db) => jobGate(db, { orgId: ctx.org.orgId, agentId: job.agent_instance_id }))).allowed,
    canCreateTask: job.status === "completed" && ctx.can("tasks.manage"),
    conversationId: job.conversation_id,
    createdAt: new Date(job.created_at).toISOString(),
    startedAt: job.started_at ? new Date(job.started_at).toISOString() : null,
    finishedAt: job.finished_at ? new Date(job.finished_at).toISOString() : null,
    elapsedMs: started === null ? null : Math.max(0, elapsedEnd - started),
    events: data.events.map((event) => ({
      id: event.id,
      kind: event.kind,
      stage: event.stage,
      stageLabel: workJobStageLabel(event.stage),
      message: event.message,
      data: event.data ?? {},
      createdAt: new Date(event.created_at).toISOString(),
    })),
  };
}

export async function cancelWorkJob(ctx: OrgContext, jobId: string): Promise<"cancelled" | "cancel_requested"> {
  const result = await withSystem(async (db) => {
    const job = await getWorkJob(db, ctx.org.orgId, jobId);
    if (!job) throw new AppError("not_found", "Work job not found.");
    if (job.capability === "crm_lead_import") throw new AppError("forbidden", "Use the CRM import approval to decide this Work Board item.");
    if (!canStopJob(ctx, job)) throw new AppError("forbidden", "You can't stop this work.");
    const outcome = await requestWorkJobCancel(db, { jobId, orgId: ctx.org.orgId });
    if (outcome === "cancelled") {
      await db.query(
        `update lead_research_requests
            set status = 'cancelled', failure_reason = 'The research was stopped before it started.', completed_at = now()
          where org_id = $1 and work_job_id = $2 and status in ('queued', 'running')`,
        [ctx.org.orgId, jobId],
      );
    }
    return outcome;
  });
  signalWorkJobCancellation(jobId);
  return result;
}

export async function retryWorkJobForUser(ctx: OrgContext, jobId: string): Promise<void> {
  await withSystem(async (db) => {
    const job = await getWorkJob(db, ctx.org.orgId, jobId);
    if (!job) throw new AppError("not_found", "Work job not found.");
    if (job.capability === "crm_lead_import") throw new AppError("forbidden", "Request a new CRM import approval before retrying this work.");
    if (!canRetryJob(ctx, job)) throw new AppError("forbidden", "You can't retry this work.");
    await assertJobAllowed(db, { orgId: ctx.org.orgId, agentId: job.agent_instance_id });
    if (job.capability === "lead_research") await assertWithinLimits(ctx.org.orgId, "lead_research", db);
    const retried = await retryWorkJob(db, { jobId, orgId: ctx.org.orgId });
    if (!retried) throw new AppError("conflict", "This work can't be retried from its current state.");
  });
  const { kickWorkJob } = await import("@/server/workforce/work-kick");
  kickWorkJob(jobId);
}
