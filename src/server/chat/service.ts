import "server-only";
import crypto from "node:crypto";
import { after } from "next/server";
import { readSystem, withSystem, withUser, type Queryable } from "@/server/db";
import { logSafeServerDiagnostic } from "@/server/diagnostics";
import { AppError } from "@/server/errors";
import { SavedQuestionConflict } from "@/server/chat/saved-question-conflict";
import { env } from "@/server/env";
import { redactSecrets } from "@/server/aqi/ops/redact";
import { recordAudit } from "@/server/audit";
import { consumeRateLimit, RATE_LIMITS } from "@/server/security/rate-limit";
import { assertWithinLimits, recordUsage, reserveUsage } from "@/server/usage";
import { notifyOrgRoles } from "@/server/notifications";
import { canChat, AGENT_BY_KEY, isAgentRoleKey, isWorkforceRoleKey, type AgentStatus, type WorkforceRoleKey, workforceRoleShortName } from "@/lib/agents";
import { RUNTIME_ONLINE_STATUSES } from "@/lib/employee-runtime";
import {
  getCapabilities,
  getRunStatus,
  HermesError,
  startAgentRun,
  assertAgentRunPreflight,
  AgentRunNotReadyError,
  stopRun,
  streamRunEvents,
  toolActivityLabel,
  type HermesConnection,
  type StartRunInput,
} from "@/server/integrations/hermes/client";
import { buildRunInstructions, loadConnection, markAgentDegraded, runHealthCheck } from "@/server/workforce/service";
import { prepareInternalEmployeeContext } from "@/server/workforce/internal-capability-context";
import { prepareEmployeeEvidence } from "@/server/workforce/employee-evidence";
import { insertEvidenceBlock } from "@/lib/employee-evidence";
import { fitClientChatInstructions, fitRecord, type ClientPromptFitRecord } from "@/server/workforce/client-prompt";
import { ACTION_CLAIM_CORRECTION, findUnbackedActionClaims, withActionClaimCorrection } from "@/lib/action-claims";
import { classifyBookingResult, classifyModelTurn, parseEvidenceMarker, serverMarker, systemNoticeMarker, type EvidenceMarker, type ServerEvidenceMarker } from "@/lib/evidence-class";
import { parseGrowthPartnerMemoryCommand } from "@/lib/ai-growth-partner-memory";
import { forgetGrowthPartnerMemoryFromChat, rememberGrowthPartnerMemoryFromChat } from "@/server/ai-growth-partner/memory";
import { markEmployeeKnowledgeUsed } from "@/server/workforce/knowledge";
import { kickWorkJob } from "@/server/workforce/work-kick";
import { createResearchRequest, getTargeting, requestCrmImport, saveTargeting } from "@/server/leads/service";
import { parseResearchAssignment, researchClarification } from "@/lib/research-intent";
import { targetingSchema } from "@/lib/leads-targeting";
import { parseWorkforceChatCrmIntent } from "@/lib/workforce-chat-crm-intent";
import { parseWorkforceChatTaskIntent, type WorkforceChatTaskIntent } from "@/lib/workforce-chat-task-intent";
import { parseWorkforceChatAppointmentPolicyIntent, type WorkforceChatAppointmentPolicyIntent } from "@/lib/workforce-chat-appointment-policy-intent";
import { parseWorkforceChatCalendarCreateIntent, type WorkforceChatCalendarCreateIntent } from "@/lib/workforce-chat-calendar-create-intent";
import { parseWorkforceChatBookingIntent, type WorkforceChatBookingIntent } from "@/lib/workforce-chat-booking-intent";
import { parseWorkforceChatAppointmentChangeIntent, type WorkforceChatAppointmentChangeIntent } from "@/lib/workforce-chat-appointment-change-intent";
import { parseWorkforceChatTargetingIntent } from "@/lib/workforce-chat-targeting-intent";
import { parseWorkforceChatBusinessBrainIntent } from "@/lib/workforce-chat-business-brain-intent";
import { parseWorkforceChatGoalIntent } from "@/lib/workforce-chat-goal-intent";
import { parseWorkforceChatPreferencesIntent } from "@/lib/workforce-chat-preferences-intent";
import { parseWorkforceChatAssignment } from "@/lib/workforce-chat-assignment";
import { parseWorkforceChatReadIntent } from "@/lib/workforce-chat-read-intent";
import { runChatReadIntent } from "@/server/chat/read-intents";
import { workforceChatRefusal } from "@/lib/workforce-chat-guardrail";
import { explicitlyAddressedWorkforceRole, isAutomationBuilderRequest, parseNamedWorkforceHandoff } from "@/lib/workforce-chat-routing";
import { capabilityDefinition, isCapabilityKey, type CapabilityKey } from "@/lib/workforce-capabilities";
import {
  isScheduleConfirmation,
  parseWorkforceChatScheduleIntent,
  type WorkforceChatScheduleIntent,
  type WorkforceScheduleCadence,
  type WorkforceScheduleWindow,
} from "@/lib/workforce-chat-schedule-intent";
import { nextWorkforceScheduleOccurrence, validateWorkforceScheduleRule, type WorkforceScheduleRule } from "@/lib/workforce-schedule-recurrence";
import { describeBusinessHours, validateBusinessHours, type Weekday } from "@/lib/messaging";
import { hoursKey } from "@/lib/onboarding/business-profile";
import { parseWorkforceChatMessagingHoursIntent } from "@/lib/workforce-chat-messaging-hours-intent";
import { formatSlot } from "@/lib/appointments";
import { saveScheduleInTransaction, setScheduleEnabledInTransaction, type ScheduleCadence } from "@/server/workforce/schedules";
import { dispatchCapabilityJob } from "@/server/workforce/capability-dispatch";
import { getAvailability } from "@/server/appointments/availability";
import { requestBooking, type BookingResult } from "@/server/appointments/booking";
import { appointmentChangeExpected, customerChangePolicyNote } from "@/server/appointments/changes";
import { bookedAppointmentStatus } from "@/server/calendars/agent-booking";
import { bookingIsNative } from "@/server/calendars/agent-booking";
import { createAppointmentType, createCalendar, listCalendars, listSchedulingPeople, updateAppointmentType } from "@/server/calendars/setup";
import { getPolicyView, savePolicy } from "@/server/appointments/settings";
import { createContact, DuplicateContactError } from "@/server/crm/contacts";
import { createOpportunity } from "@/server/crm/opportunities";
import { createTaskInTx } from "@/server/crm/tasks";
import { assertCan, auditActor, crmWrite, memberActor } from "@/server/crm/actor";
import { moveOpportunityInTx } from "@/server/crm/opportunities";
import type { BookedAppointmentStatus } from "@/server/appointments/confirmation-watch";
import { createApproval } from "@/server/approvals/service";
import { createWorkforceChatHandoff } from "@/server/chat/workforce-handoff";
import { toolInventoryReady } from "@/lib/hermes-tool-inventory";
import { abortChannel, forgetConversationChannels, openChannel, publish } from "@/server/chat/hub";
import type { OrgContext } from "@/server/tenancy/context";
import { enforceAgentAction, recordActionDenied } from "@/server/workforce/action-policy";
import { abilityRefusal, capabilityNeed, type AbilityNeed } from "@/server/workforce/abilities";
import { CHAT_ACTION_ABILITIES } from "@/lib/employee-tool-policy";
import { HERMES_INFERENCE_ONLY_CHAT_CANARY } from "@/lib/hermes-inference-only";
import { requestInferenceOnly } from "@/server/integrations/hermes/inference-only";
import { agentSettingsSchema, aiPreferencesSchema } from "@/lib/agent-settings";
import { getProfile, updateAiPreferences } from "@/server/settings/service";
import { parseWorkforceChatOutboundControlIntent } from "@/lib/workforce-chat-outbound-control-intent";
import { setClientPause } from "@/server/automation/controls";
import { listGrowthPartnerGoalProgress, saveGrowthPartnerGoal } from "@/server/ai-growth-partner/goals";
import { getGrowthPartnerControlState, PARTNER_CHAT_HOLD_SQL, saveGrowthPartnerBusinessBrainFactDraft, type PartnerChatHold } from "@/server/ai-growth-partner/service";
import { getMessagingSettings, updateMessagingSettings } from "@/server/messaging/inbox";
import { isValidTimeZone, zonedDate } from "@/lib/calendars/slots";

const MAX_MESSAGE = 8000;
const MAX_REPLY = 64000;
const HISTORY_TURNS = 20;
const HEALTH_MAX_AGE_MS = 10 * 60 * 1000;
const SCHEDULE_PREVIEW_TTL_MS = 15 * 60 * 1000;
const BOOKING_PREVIEW_TTL_MS = 15 * 60 * 1000;
const APPOINTMENT_CHANGE_PREVIEW_TTL_MS = 15 * 60 * 1000;
const CHAT_TASK_PREVIEW_TTL_MS = 15 * 60 * 1000;

function chatIdentityLabel(role: WorkforceRoleKey): string {
  return role === "growth_partner" ? "Your AI Growth Partner" : `The ${workforceRoleShortName(role)} profile`;
}

type PendingChatSchedule = {
  version: 1;
  proposalId: string;
  status: "pending" | "accepted" | "cancelled" | "expired";
  requestedBy: string;
  agentInstanceId: string;
  agentRole: WorkforceRoleKey;
  capability: CapabilityKey;
  title: string;
  cadence: WorkforceScheduleCadence;
  recurrenceRule: WorkforceScheduleRule | null;
  timezone: string;
  payload: Record<string, unknown>;
  businessHours: Record<string, unknown>;
  updateExisting: boolean;
  setEnabledOnly: boolean;
  enabledAfterSave: boolean;
  expectedExistingSchedule: { id: string; updatedAt: string } | null;
  expiresAt: string;
  scheduleId?: string | null;
  acceptedAt?: string;
};

type PendingChatBooking = {
  version: 1;
  proposalId: string;
  status: "pending" | "processing" | "accepted" | "cancelled" | "expired";
  requestedBy: string;
  agentInstanceId: string;
  contactId: string;
  contactName: string;
  contactTimeZone: string | null;
  workspaceTimeZone: string;
  timeZone: string;
  calendarId: string;
  startAt: string;
  expiresAt: string;
  processingAt?: string;
  bookingId?: string | null;
  bookingStatus?: BookingResult["status"];
  acceptedAt?: string;
};

type PendingChatAppointmentChange = {
  version: 1;
  proposalId: string;
  status: "pending" | "processing" | "accepted" | "cancelled" | "expired";
  requestedBy: string;
  agentInstanceId: string;
  operation: "cancel" | "reschedule";
  appointmentId: string;
  contactId: string;
  contactName: string;
  provider: "ghl" | "native";
  timeZone: string;
  expected: { version: number; contactId: string; startAt: string; endAt: string; status: "new" | "confirmed"; provider: "ghl" | "native"; lastEventAt: string | null };
  newStartAt: string | null;
  expiresAt: string;
  processingAt?: string;
  approvalId?: string | null;
  acceptedAt?: string;
};

type PendingChatTask = {
  version: 1;
  proposalId: string;
  status: "pending" | "accepted" | "cancelled" | "expired";
  requestedBy: string;
  agentInstanceId: string;
  agentRole: "growth_partner";
  title: string;
  dueDate: string;
  dueAt: string;
  timezone: string;
  contactId: string | null;
  contactName: string | null;
  expiresAt: string;
  taskId: string | null;
};

type ChatScheduleAction =
  | { kind: "confirm" | "cancel" }
  | Exclude<WorkforceChatScheduleIntent, { kind: "none" }>;

function parsePendingChatSchedule(value: unknown): PendingChatSchedule | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    item.version !== 1
    || !uuid.test(String(item.proposalId ?? ""))
    || !["pending", "accepted", "cancelled", "expired"].includes(String(item.status))
    || typeof item.requestedBy !== "string"
    || !uuid.test(String(item.agentInstanceId ?? ""))
    || typeof item.agentRole !== "string"
    || !isWorkforceRoleKey(item.agentRole)
    || !isCapabilityKey(String(item.capability ?? ""))
    || typeof item.title !== "string"
    || !["hourly", "daily", "weekly"].includes(String(item.cadence))
    || typeof item.timezone !== "string"
    || item.timezone.length < 1
    || item.timezone.length > 64
    || typeof item.expiresAt !== "string"
    || !Number.isFinite(Date.parse(item.expiresAt))
    || typeof item.payload !== "object"
    || item.payload === null
    || Array.isArray(item.payload)
    || (item.updateExisting !== undefined && typeof item.updateExisting !== "boolean")
    || (item.setEnabledOnly !== undefined && typeof item.setEnabledOnly !== "boolean")
    || (item.enabledAfterSave !== undefined && typeof item.enabledAfterSave !== "boolean")
  ) return null;

  const cadence = item.cadence as WorkforceScheduleCadence;
  const recurrenceRule = item.recurrenceRule === null ? null : validateWorkforceScheduleRule(item.recurrenceRule);
  const setEnabledOnly = item.setEnabledOnly === true;
  if (setEnabledOnly && item.updateExisting !== true) return null;
  if (!setEnabledOnly && ((cadence === "hourly" && item.recurrenceRule !== null) || (cadence !== "hourly" && !recurrenceRule))) return null;
  if (recurrenceRule && ((recurrenceRule.kind === "daily" && cadence !== "daily") || (recurrenceRule.kind === "weekly" && cadence !== "weekly"))) return null;
  let expectedExistingSchedule: PendingChatSchedule["expectedExistingSchedule"] = null;
  if (item.expectedExistingSchedule !== null) {
    if (typeof item.expectedExistingSchedule !== "object" || item.expectedExistingSchedule === null || Array.isArray(item.expectedExistingSchedule)) return null;
    const existing = item.expectedExistingSchedule as Record<string, unknown>;
    if (!uuid.test(String(existing.id ?? "")) || typeof existing.updatedAt !== "string" || !Number.isFinite(Date.parse(existing.updatedAt))) return null;
    expectedExistingSchedule = { id: existing.id as string, updatedAt: existing.updatedAt };
  }
  if (setEnabledOnly && !expectedExistingSchedule) return null;
  const businessHours = validateBusinessHours(item.businessHours);
  if (!businessHours) return null;
  if (item.status === "accepted" && !uuid.test(String(item.scheduleId ?? ""))) return null;

  return {
    version: 1,
    proposalId: item.proposalId as string,
    status: item.status as PendingChatSchedule["status"],
    requestedBy: item.requestedBy,
    agentInstanceId: item.agentInstanceId as string,
    agentRole: item.agentRole,
    capability: item.capability as CapabilityKey,
    title: item.title,
    cadence,
    recurrenceRule,
    timezone: item.timezone,
    payload: item.payload as Record<string, unknown>,
    businessHours: businessHours as unknown as Record<string, unknown>,
    updateExisting: item.updateExisting === true,
    setEnabledOnly,
    enabledAfterSave: item.enabledAfterSave === true,
    expectedExistingSchedule,
    expiresAt: item.expiresAt,
    scheduleId: typeof item.scheduleId === "string" ? item.scheduleId : null,
    acceptedAt: typeof item.acceptedAt === "string" ? item.acceptedAt : undefined,
  };
}

function parsePendingChatBooking(value: unknown): PendingChatBooking | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validZone = (zone: unknown): zone is string => {
    if (typeof zone !== "string" || zone.length < 1 || zone.length > 64) return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  };
  const bookingStatuses: readonly string[] = ["booked", "awaiting_approval", "needs_manual", "unavailable", "failed"];
  if (
    item.version !== 1
    || !uuid.test(String(item.proposalId ?? ""))
    || !["pending", "processing", "accepted", "cancelled", "expired"].includes(String(item.status))
    || typeof item.requestedBy !== "string"
    || !uuid.test(String(item.agentInstanceId ?? ""))
    || !uuid.test(String(item.contactId ?? ""))
    || typeof item.contactName !== "string"
    || item.contactName.length < 1
    || item.contactName.length > 200
    || (item.contactTimeZone !== null && !validZone(item.contactTimeZone))
    || !validZone(item.workspaceTimeZone)
    || !validZone(item.timeZone)
    || typeof item.calendarId !== "string"
    || !/^[A-Za-z0-9_-]{1,80}$/.test(item.calendarId)
    || typeof item.startAt !== "string"
    || !Number.isFinite(Date.parse(item.startAt))
    || new Date(item.startAt).toISOString() !== item.startAt
    || typeof item.expiresAt !== "string"
    || !Number.isFinite(Date.parse(item.expiresAt))
    || (item.processingAt !== undefined && (typeof item.processingAt !== "string" || !Number.isFinite(Date.parse(item.processingAt))))
    || (item.bookingId !== undefined && item.bookingId !== null && !uuid.test(String(item.bookingId)))
    || (item.bookingStatus !== undefined && !bookingStatuses.includes(String(item.bookingStatus)))
    || (item.acceptedAt !== undefined && (typeof item.acceptedAt !== "string" || !Number.isFinite(Date.parse(item.acceptedAt))))
  ) return null;
  if (item.status === "accepted" && (!uuid.test(String(item.bookingId ?? "")) || !bookingStatuses.includes(String(item.bookingStatus ?? "")))) return null;
  return {
    version: 1,
    proposalId: item.proposalId as string,
    status: item.status as PendingChatBooking["status"],
    requestedBy: item.requestedBy,
    agentInstanceId: item.agentInstanceId as string,
    contactId: item.contactId as string,
    contactName: item.contactName,
    contactTimeZone: item.contactTimeZone as string | null,
    workspaceTimeZone: item.workspaceTimeZone,
    timeZone: item.timeZone,
    calendarId: item.calendarId as string,
    startAt: item.startAt,
    expiresAt: item.expiresAt,
    processingAt: typeof item.processingAt === "string" ? item.processingAt : undefined,
    bookingId: typeof item.bookingId === "string" ? item.bookingId : null,
    bookingStatus: item.bookingStatus as BookingResult["status"] | undefined,
    acceptedAt: typeof item.acceptedAt === "string" ? item.acceptedAt : undefined,
  };
}

function parsePendingChatAppointmentChange(value: unknown): PendingChatAppointmentChange | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validInstant = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  const validZone = (v: unknown): v is string => {
    if (typeof v !== "string" || v.length < 1 || v.length > 64) return false;
    try { new Intl.DateTimeFormat("en-US", { timeZone: v }); return true; } catch { return false; }
  };
  if (
    item.version !== 1
    || !uuid.test(String(item.proposalId ?? ""))
    || !["pending", "processing", "accepted", "cancelled", "expired"].includes(String(item.status))
    || typeof item.requestedBy !== "string" || !uuid.test(String(item.agentInstanceId ?? ""))
    || (item.operation !== "cancel" && item.operation !== "reschedule")
    || !uuid.test(String(item.appointmentId ?? "")) || !uuid.test(String(item.contactId ?? ""))
    || typeof item.contactName !== "string" || item.contactName.length < 1 || item.contactName.length > 200
    || (item.provider !== "ghl" && item.provider !== "native") || !validZone(item.timeZone)
    || typeof item.expected !== "object" || item.expected === null || Array.isArray(item.expected)
    || (item.newStartAt !== null && !validInstant(item.newStartAt))
    || (item.operation === "cancel" && item.newStartAt !== null)
    || (item.operation === "reschedule" && item.newStartAt === null)
    || typeof item.expiresAt !== "string" || !Number.isFinite(Date.parse(item.expiresAt))
    || (item.processingAt !== undefined && (typeof item.processingAt !== "string" || !Number.isFinite(Date.parse(item.processingAt))))
    || (item.approvalId !== undefined && item.approvalId !== null && !uuid.test(String(item.approvalId)))
    || (item.acceptedAt !== undefined && (typeof item.acceptedAt !== "string" || !Number.isFinite(Date.parse(item.acceptedAt))))
  ) return null;
  const expected = item.expected as Record<string, unknown>;
  if (
    !Number.isInteger(expected.version)
    || !uuid.test(String(expected.contactId ?? ""))
    || !validInstant(expected.startAt) || !validInstant(expected.endAt)
    || (expected.status !== "new" && expected.status !== "confirmed")
    || expected.provider !== item.provider
    || (expected.lastEventAt !== null && !validInstant(expected.lastEventAt))
  ) return null;
  if (item.status === "accepted" && !uuid.test(String(item.approvalId ?? ""))) return null;
  return {
    version: 1,
    proposalId: item.proposalId as string,
    status: item.status as PendingChatAppointmentChange["status"],
    requestedBy: item.requestedBy,
    agentInstanceId: item.agentInstanceId as string,
    operation: item.operation,
    appointmentId: item.appointmentId as string,
    contactId: item.contactId as string,
    contactName: item.contactName,
    provider: item.provider as PendingChatAppointmentChange["provider"],
    timeZone: item.timeZone as string,
    expected: {
      version: expected.version as number,
      contactId: expected.contactId as string,
      startAt: expected.startAt as string,
      endAt: expected.endAt as string,
      status: expected.status,
      provider: expected.provider as PendingChatAppointmentChange["provider"],
      lastEventAt: expected.lastEventAt as string | null,
    },
    newStartAt: item.newStartAt as string | null,
    expiresAt: item.expiresAt,
    processingAt: typeof item.processingAt === "string" ? item.processingAt : undefined,
    approvalId: typeof item.approvalId === "string" ? item.approvalId : null,
    acceptedAt: typeof item.acceptedAt === "string" ? item.acceptedAt : undefined,
  };
}

function parsePendingChatTask(value: unknown): PendingChatTask | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isoDate = typeof item.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate)
    && Number.isFinite(Date.parse(`${item.dueDate}T00:00:00.000Z`))
    && new Date(`${item.dueDate}T00:00:00.000Z`).toISOString().slice(0, 10) === item.dueDate;
  if (
    item.version !== 1
    || !uuid.test(String(item.proposalId ?? ""))
    || !["pending", "accepted", "cancelled", "expired"].includes(String(item.status))
    || typeof item.requestedBy !== "string"
    || !uuid.test(String(item.agentInstanceId ?? ""))
    || item.agentRole !== "growth_partner"
    || typeof item.title !== "string"
    || !item.title.trim()
    || item.title.length > 200
    || !isoDate
    || typeof item.dueAt !== "string"
    || !Number.isFinite(Date.parse(item.dueAt))
    || typeof item.timezone !== "string"
    || !isValidTimeZone(item.timezone)
    || (item.contactId !== null && !uuid.test(String(item.contactId)))
    || (item.contactName !== null && (typeof item.contactName !== "string" || !item.contactName.trim() || item.contactName.length > 200))
    || ((item.contactId === null) !== (item.contactName === null))
    || typeof item.expiresAt !== "string"
    || !Number.isFinite(Date.parse(item.expiresAt))
    || (item.taskId !== null && !uuid.test(String(item.taskId)))
    || (item.status === "accepted" && !uuid.test(String(item.taskId ?? "")))
  ) return null;
  const dueAt = new Date(item.dueAt as string).toISOString();
  if (zonedDate(Date.parse(dueAt), item.timezone as string) !== item.dueDate) return null;
  return {
    version: 1,
    proposalId: item.proposalId as string,
    status: item.status as PendingChatTask["status"],
    requestedBy: item.requestedBy,
    agentInstanceId: item.agentInstanceId as string,
    agentRole: "growth_partner",
    title: item.title,
    dueDate: item.dueDate as string,
    dueAt,
    timezone: item.timezone,
    contactId: item.contactId as string | null,
    contactName: item.contactName as string | null,
    expiresAt: item.expiresAt,
    taskId: item.taskId as string | null,
  };
}

function schedulePermissionAllowed(ctx: OrgContext, role: WorkforceRoleKey, capability: string): boolean {
  const definition = capabilityDefinition(capability);
  return Boolean(
    definition
    && definition.allowedRoles.includes(role)
    && ctx.can("agents.use")
    && ctx.can("agents.configure")
    && ctx.can(definition.requiredPermission)
    && (definition.additionalPermissions ?? []).every((permission) => ctx.can(permission)),
  );
}

function scheduleCadenceLabel(cadence: WorkforceScheduleCadence, rule: WorkforceScheduleRule | null): string {
  if (cadence === "hourly") return "every hour";
  if (cadence === "daily") return `daily at ${rule?.localTime ?? "the selected time"}`;
  const weekdays = rule?.kind === "weekly" ? rule.weekdays : [];
  const names: Record<string, string> = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
  return `every ${weekdays.map((day) => names[day]).join(" and ")} at ${rule?.localTime ?? "the selected time"}`;
}

function scheduleWorkWindow(businessHours: unknown, rule: WorkforceScheduleRule | null): WorkforceScheduleWindow | null {
  if (!rule) return null;
  const activeDays: Weekday[] = rule.kind === "daily" ? ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] : rule.weekdays;
  if (!activeDays.length) return null;
  const hours = validateBusinessHours(businessHours);
  if (!hours) return null;
  const windows = activeDays.map((day) => hours[day] ?? []);
  if (windows.some((dayWindows) => dayWindows.length !== 1)) return null;
  const first = windows[0][0];
  if (!first || windows.some((dayWindows) => dayWindows[0][0] !== first[0] || dayWindows[0][1] !== first[1])) return null;
  return { startTime: first[0], endTime: first[1] };
}

function formatScheduleClock(time: string): string {
  const [hourText, minute] = time.split(":");
  const hour = Number(hourText);
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? "PM" : "AM"}`;
}

function scheduleWorkWindowNotice(businessHours: unknown, rule: WorkforceScheduleRule | null): string {
  const window = scheduleWorkWindow(businessHours, rule);
  if (!window || !rule) return "";
  return ` The allowed work window is ${formatScheduleClock(window.startTime)}–${formatScheduleClock(window.endTime)} on scheduled days, with one run at ${formatScheduleClock(rule.localTime)}.`;
}

/**
 * What is stored with a reply the server wrote. A reply nobody marked is a system notice, and a server-composed reply is never a model response whatever a caller passes: only the
 * run's own placeholder row (inserted where the run starts) carries that class.
 */
function serverEvidenceJson(marker?: ServerEvidenceMarker): string {
  const cls: string | undefined = marker?.class;
  return JSON.stringify(!marker || cls === "model_response" ? systemNoticeMarker() : marker);
}

/**
 * The class of a booking reply from what the calendar service returned, naming the row that backs it. A booking that waits for the host's confirmation is an approved write (it is on
 * the calendar), not a completed action, until a person confirms it.
 */
function bookingResultEvidence(status: BookingResult["status"], ids: { bookingId?: string | null; approvalId?: string | null }, appointmentStatus?: BookedAppointmentStatus): ServerEvidenceMarker {
  const cls = classifyBookingResult(status, appointmentStatus);
  if (cls === "system_notice") return serverMarker(cls);
  if (status === "awaiting_approval" && ids.approvalId) return serverMarker(cls, { kind: "approval", id: ids.approvalId });
  return ids.bookingId ? serverMarker(cls, { kind: "appointment_booking", id: ids.bookingId }) : serverMarker(cls);
}

type ChatPreviewRequest = {
  agentId: string;
  conversationId: string;
  userMessageId: string | null;
  expectedPreviewId?: string | null;
};

const PREVIEW_CHANGED = "This request doesn’t match the latest preview. Nothing was changed. Review the current preview or ask for a new one.";
const OTHER_PREVIEW = "Another member has a preview waiting for a decision. Ask them to finish or discard it, or try again after it expires.";

// A shared conversation has one slot per type of preview. A second member cannot
// replace a live preview, and a new tab cannot authorize a different proposal.
function belongsToAnotherMember(
  pending: { status: string; requestedBy: string; expiresAt: string } | null, userId: string,
) {
  return pending?.status === "pending" && pending.requestedBy !== userId && Date.parse(pending.expiresAt) > Date.now();
}

// Save the assistant message and its preview in the same transaction. The UUID
// shown to the browser is the proposal ID, so a stale confirmation fails closed.
async function savePreviewReply(
  db: Queryable,
  ctx: OrgContext,
  input: ChatPreviewRequest,
  content: string,
  evidence?: ServerEvidenceMarker,
  assistantMessageId: string = crypto.randomUUID(),
): Promise<SendResult> {
  await db.query(
    `insert into chat_messages (id, conversation_id, org_id, role, content, status, evidence)
     values ($1, $2, $3, 'assistant', $4, 'complete', $5::jsonb)`,
    [assistantMessageId, input.conversationId, ctx.org.orgId, content, serverEvidenceJson(evidence)],
  );
  await db.query("update chat_conversations set last_message_at = now() where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId]);
  await recordUsage(db, { orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId, kind: "agent_message" });
  return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
}

type AppointmentPreviewSlot = "pending_workforce_booking" | "pending_workforce_appointment_change";

// Calendar checks may leave the database transaction. Invalidate the requester's
// previous preview before doing that work, including when the new request fails.
async function retireAppointmentPreview(ctx: OrgContext, input: ChatPreviewRequest, slot: AppointmentPreviewSlot) {
  await withSystem((db) => db.query(
    `update chat_conversations set ${slot} = null
      where id = $1 and org_id = $2 and agent_instance_id = $3 and deleted_at is null
        and (user_id = $4::uuid or growth_partner_id is not null)
        and ${slot}->>'status' = 'pending' and ${slot}->>'requestedBy' = $4::uuid::text`,
    [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
  ));
}

// A late discard, expiry or invalid marker must never overwrite a new proposal,
// a claim being processed, or an approval that finished on a different server.
async function replaceAppointmentPreview(
  ctx: OrgContext, input: ChatPreviewRequest, slot: AppointmentPreviewSlot,
  original: unknown, replacement: PendingChatBooking | PendingChatAppointmentChange | null,
) {
  const { rows } = await withSystem((db) => db.query(
    `update chat_conversations set ${slot} = $5::jsonb
      where id = $1 and org_id = $2 and agent_instance_id = $3 and deleted_at is null
        and ${slot} = $4::jsonb returning id`,
    [input.conversationId, ctx.org.orgId, input.agentId, JSON.stringify(original), replacement ? JSON.stringify(replacement) : null],
  ));
  return rows.length === 1;
}

async function handleChatScheduleAction(
  ctx: OrgContext,
  input: ChatPreviewRequest & { agentRole: WorkforceRoleKey; action: ChatScheduleAction },
): Promise<SendResult> {
  return withSystem(async (db) => {
    const { rows: conversations } = await db.query<{
      id: string;
      pending_workforce_schedule: unknown;
    }>(
      `select id, pending_workforce_schedule from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and deleted_at is null
          and (user_id = $4 or ($5::boolean and exists (
            select 1 from ai_growth_partners p
             where p.id = chat_conversations.growth_partner_id
               and p.org_id = chat_conversations.org_id
               and p.runtime_agent_instance_id = chat_conversations.agent_instance_id
          )))
        for update`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id, input.agentRole === "growth_partner"],
    );
    const conversation = conversations[0];
    if (!conversation) throw new AppError("not_found", "Conversation not found.");

    const reply = (content: string, evidence?: ServerEvidenceMarker) => savePreviewReply(db, ctx, input, content, evidence);

    const rawPending = conversation.pending_workforce_schedule;
    const pending = parsePendingChatSchedule(rawPending);
    if (rawPending !== null && !pending) {
      await db.query("update chat_conversations set pending_workforce_schedule = null where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId]);
      return reply("I couldn't verify the saved schedule preview, so I discarded it. No schedule was saved. Please request a fresh preview.");
    }

    if (input.action.kind !== "confirm" && input.action.kind !== "cancel" && pending?.status === "pending" && pending.requestedBy === ctx.user.id) {
      await db.query("update chat_conversations set pending_workforce_schedule = null where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId]);
    }
    if (input.action.kind === "clarification") return reply(input.action.message);

    if (input.action.kind === "proposal" || input.action.kind === "update_existing" || input.action.kind === "set_existing_enabled") {
      const action = input.action;
      const setEnabledOnly = action.kind === "set_existing_enabled";
      const updateExisting = action.kind === "update_existing" || setEnabledOnly;
      const capability = action.capability;
      const definition = capabilityDefinition(capability);
      const resumeRequested = action.kind === "set_existing_enabled" && action.enabled;
      if (!definition || !schedulePermissionAllowed(ctx, input.agentRole, capability)) {
        return reply(`Your current workspace role can't ${updateExisting ? "manage" : "create"} this AI schedule. No schedule was changed.`);
      }
      const switchedOff = !setEnabledOnly || resumeRequested
        ? await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: `capability:${capability}`, need: capabilityNeed(capability) }, db)
        : null;
      if (switchedOff) return reply(switchedOff);

      const { rows: orgRows } = await db.query<{ timezone: string }>("select timezone from organizations where id = $1", [ctx.org.orgId]);
      const workspaceTimezone = orgRows[0]?.timezone;
      if (!workspaceTimezone || workspaceTimezone !== ctx.org.timezone) {
        return reply("The workspace timezone changed while this request was being prepared. Refresh and request a new schedule preview.");
      }
      let timezone = workspaceTimezone;
      const { rows: scheduleRows } = await db.query<{
        id: string;
        updated_at: string;
        enabled: boolean;
        timezone: string;
        interval_minutes: number;
        business_hours: unknown;
        cadence: WorkforceScheduleCadence;
        recurrence_rule: unknown;
        payload: unknown;
      }>(
        `select s.id, s.updated_at::text as updated_at, s.enabled, s.timezone, s.interval_minutes, s.business_hours, s.cadence, s.recurrence_rule, s.payload
           from ai_work_schedules s
           join agent_instances a on a.id = s.agent_instance_id and a.org_id = s.org_id
          where s.org_id = $1 and a.id = $2 and a.role_key = $3 and s.capability = $4
          limit 1`,
        [ctx.org.orgId, input.agentId, input.agentRole, capability],
      );
      const existing = scheduleRows[0] ?? null;
      if (updateExisting && !existing) {
        return reply(`I couldn't find a saved ${definition.label.toLocaleLowerCase("en-US")} schedule to change. No schedule was changed. Ask me to schedule that work first.`);
      }
      const existingHours = existing ? validateBusinessHours(existing.business_hours) : {};
      let cadence: WorkforceScheduleCadence;
      let recurrenceRule: WorkforceScheduleRule | null;
      let payload: Record<string, unknown>;
      let enabledAfterSave = false;
      let setEnabledOnlyForPreview = false;
      let proposedBusinessHours: unknown = existingHours ?? {};
      if (action.kind === "set_existing_enabled") {
        if (existing!.enabled === action.enabled) {
          return reply(`The saved ${definition.label.toLocaleLowerCase("en-US")} schedule is already ${action.enabled ? "enabled" : "paused"}. No schedule was changed.`);
        }
        timezone = existing!.timezone;
        cadence = existing!.cadence;
        recurrenceRule = validateWorkforceScheduleRule(existing!.recurrence_rule);
        const storedPayload = typeof existing!.payload === "object" && existing!.payload !== null && !Array.isArray(existing!.payload)
          ? existing!.payload as Record<string, unknown>
          : {};
        if (action.enabled) {
          if (cadence !== "hourly" && !recurrenceRule) {
            return reply(`The saved ${definition.label.toLocaleLowerCase("en-US")} recurrence needs correction before it can be resumed. No schedule was changed.`);
          }
          if (capability === "lead_research") {
            const assignment = typeof storedPayload.prompt === "string" ? parseResearchAssignment(storedPayload.prompt) : null;
            if (!assignment || assignment.missing.length || !assignment.target || !assignment.location || !assignment.quantity) {
              return reply("The saved research assignment couldn't be verified, so I didn't resume it. Review its targeting and quantity in Work Board → Schedules.");
            }
          }
        }
        payload = storedPayload;
        enabledAfterSave = action.enabled;
        setEnabledOnlyForPreview = true;
        proposedBusinessHours = {};
      } else if (action.kind === "update_existing") {
        const currentRule = validateWorkforceScheduleRule(existing?.recurrence_rule);
        const legacyDaily = !currentRule && existing?.cadence === "daily";
        if (!currentRule && !legacyDaily && action.cadence !== "daily" && !(action.cadence === "weekly" && action.weekdays?.length)) {
          return reply(`The saved ${definition.label.toLocaleLowerCase("en-US")} schedule doesn't have a valid daily or weekday run time, so I couldn't change it safely. Name the cadence and weekdays to replace an older interval schedule. No schedule was changed.`);
        }
        if (action.cadence === "daily") {
          recurrenceRule = { kind: "daily", localTime: action.localTime };
        } else if (action.cadence === "weekly") {
          const weekdays = action.weekdays ?? (currentRule?.kind === "weekly" ? currentRule.weekdays : []);
          if (!weekdays.length) return reply("I couldn't determine which weekdays to use. Name at least one day, such as every Monday. No schedule was changed.");
          recurrenceRule = { kind: "weekly", localTime: action.localTime, weekdays };
        } else if (currentRule) {
          recurrenceRule = { ...currentRule, localTime: action.localTime };
        } else if (legacyDaily) {
          recurrenceRule = { kind: "daily", localTime: action.localTime };
        } else {
          return reply("Name the schedule cadence and weekdays to replace this older interval schedule. No schedule was changed.");
        }
        cadence = recurrenceRule.kind;
        if (action.window) {
          const activeDays: Weekday[] = recurrenceRule.kind === "daily"
            ? ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
            : recurrenceRule.weekdays;
          proposedBusinessHours = Object.fromEntries(activeDays.map((day) => [day, [[action.window!.startTime, action.window!.endTime]]]));
        }
        const storedPayload = typeof existing?.payload === "object" && existing.payload !== null && !Array.isArray(existing.payload)
          ? existing.payload as Record<string, unknown>
          : {};
        if (capability === "lead_research") {
          const assignment = typeof storedPayload.prompt === "string" ? parseResearchAssignment(storedPayload.prompt) : null;
          if (!assignment || assignment.missing.length || !assignment.target || !assignment.location || !assignment.quantity) {
            return reply("The saved research assignment couldn't be verified, so I didn't change its schedule. Review its targeting and quantity in Work Board → Schedules.");
          }
          payload = { prompt: assignment.prompt, target: assignment.target, location: assignment.location, quantity: assignment.quantity };
        } else {
          payload = {};
        }
        enabledAfterSave = existing?.enabled === true;
      } else {
        cadence = action.cadence;
        recurrenceRule = action.recurrenceRule;
        payload = action.payload;
      }
      let nextLabel: string | null = null;
      if (!setEnabledOnlyForPreview || enabledAfterSave) {
        let nextRun: Date;
        try {
          nextRun = recurrenceRule
            ? nextWorkforceScheduleOccurrence(recurrenceRule, timezone, new Date())
            : new Date(Date.now() + (existing?.interval_minutes ?? 60) * 60 * 1000);
        } catch {
          return reply("I couldn't calculate the next time in the schedule timezone. No schedule was saved; check the timezone and try again.");
        }
        try {
          nextLabel = new Intl.DateTimeFormat("en-US", {
            weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timezone,
          }).format(nextRun);
        } catch {
          return reply("The schedule timezone is invalid, so I can't prepare a schedule preview. No schedule was saved.");
        }
      }

      if (belongsToAnotherMember(pending, ctx.user.id)) return reply(OTHER_PREVIEW);
      const proposal: PendingChatSchedule = {
        version: 1,
        proposalId: crypto.randomUUID(),
        status: "pending",
        requestedBy: ctx.user.id,
        agentInstanceId: input.agentId,
        agentRole: input.agentRole,
        capability,
        title: definition.label,
        cadence,
        recurrenceRule,
        timezone,
        payload,
        businessHours: (proposedBusinessHours ?? {}) as Record<string, unknown>,
        updateExisting,
        setEnabledOnly: setEnabledOnlyForPreview,
        enabledAfterSave,
        expectedExistingSchedule: existing ? { id: existing.id, updatedAt: existing.updated_at } : null,
        expiresAt: new Date(Date.now() + SCHEDULE_PREVIEW_TTL_MS).toISOString(),
      };
      await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId,
        ctx.org.orgId,
        JSON.stringify(proposal),
      ]);
      const existingNotice = setEnabledOnlyForPreview
        ? ` The existing schedule is currently ${existing?.enabled ? "enabled" : "paused"}${capability === "lead_research" ? " and its research assignment will be preserved." : "."}`
        : updateExisting
        ? ` The existing schedule will be updated in place${capability === "lead_research" ? ", with its research assignment preserved" : ""}. It is currently ${existing?.enabled ? "enabled" : "paused"} and will remain ${enabledAfterSave ? "enabled" : "paused"}.`
        : existing
          ? ` An existing schedule for this review${existing.enabled ? " is currently enabled" : ""} will be replaced and saved paused if it hasn't changed.`
        : "";
      const activationNotice = setEnabledOnlyForPreview && enabledAfterSave
        ? " After confirmation it will be enabled. Workspace schedule automation, source settings and usage limits must still permit work when the scheduled run starts."
        : setEnabledOnlyForPreview
          ? " After confirmation it will be paused. A job already created remains on the AI Work Board and is checked under its own controls."
          : updateExisting && enabledAfterSave
        ? " After confirmation it will stay enabled in Schedules; workspace schedule automation must also be enabled."
        : updateExisting
          ? " It will stay paused after confirmation."
          : " It will be saved paused and won't run until you enable it in Schedules; workspace schedule automation must also be enabled.";
      const operationLabel = setEnabledOnlyForPreview ? (enabledAfterSave ? "Resume" : "Pause") : "Schedule";
      const nextNotice = nextLabel ? ` The next planned time is ${nextLabel} (${timezone}).` : "";
      const content = `${operationLabel} preview for ${definition.label}: ${scheduleCadenceLabel(proposal.cadence, proposal.recurrenceRule)} in ${timezone}.${scheduleWorkWindowNotice(proposal.businessHours, proposal.recurrenceRule)}${nextNotice}${existingNotice}${activationNotice} Reply exactly “confirm schedule” to save it, or “cancel schedule” to discard it. This preview expires in 15 minutes.`;
      return savePreviewReply(db, ctx, input, content, serverMarker("proposed_change"), proposal.proposalId);
    }

    if (!pending) {
      return reply(input.action.kind === "confirm"
        ? "There is no pending schedule preview to confirm. No schedule was saved."
        : "There is no pending schedule preview to discard. No schedule was saved.");
    }
    if (pending.requestedBy !== ctx.user.id || pending.agentInstanceId !== input.agentId || pending.agentRole !== input.agentRole) {
      return reply("I couldn't match this preview to the current employee and requester. No schedule was saved; request a new preview.");
    }
    if (pending.status === "pending" && input.expectedPreviewId !== pending.proposalId) return reply(PREVIEW_CHANGED);

    if (input.action.kind === "cancel") {
      if (pending.status === "accepted" && pending.scheduleId) {
        const { rows: savedRows } = await db.query<{ enabled: boolean }>(
          "select enabled from ai_work_schedules where id = $1 and org_id = $2",
          [pending.scheduleId, ctx.org.orgId],
        );
        if (!savedRows[0]) return reply("This preview was already used, but its saved schedule no longer exists. No new schedule was created.");
        return reply(`This preview was already used. Its schedule is currently ${savedRows[0].enabled ? "enabled" : "paused"}; canceling the preview does not change it.`);
      }
      if (pending.status === "pending") {
        pending.status = "cancelled";
        await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
          input.conversationId, ctx.org.orgId, JSON.stringify(pending),
        ]);
      }
      return reply(pending.status === "expired"
        ? "This schedule preview has expired. No schedule was saved."
        : "Schedule preview discarded. No schedule was saved.");
    }

    const definition = capabilityDefinition(pending.capability);
    if (!definition || !schedulePermissionAllowed(ctx, input.agentRole, pending.capability)) {
      return reply(`Your current workspace role can't ${pending.setEnabledOnly ? "manage" : "create"} this AI schedule. No schedule was changed.`);
    }
    if (pending.status === "accepted" && pending.scheduleId) {
      const { rows: savedRows } = await db.query<{ enabled: boolean }>(
        "select enabled from ai_work_schedules where id = $1 and org_id = $2",
        [pending.scheduleId, ctx.org.orgId],
      );
      if (!savedRows[0]) return reply("This preview was already used, but its saved schedule no longer exists. Request a new preview; no duplicate was created.");
      return reply(`This schedule was already saved. It is currently ${savedRows[0].enabled ? "enabled" : "paused"}; no duplicate was created.`);
    }
    if (pending.status === "cancelled") return reply("This schedule preview was discarded. No schedule was saved.");
    if (pending.status === "expired" || Date.parse(pending.expiresAt) <= Date.now()) {
      pending.status = "expired";
      await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId, ctx.org.orgId, JSON.stringify(pending),
      ]);
      return reply("This schedule preview has expired. No schedule was saved; request a fresh preview.");
    }
    // A switch-off after a resume/create preview blocks confirmation. Pausing remains available as a safety action.
    const switchedOffNow = !pending.setEnabledOnly || pending.enabledAfterSave
      ? await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: `capability:${pending.capability}`, need: capabilityNeed(pending.capability) }, db)
      : null;
    if (switchedOffNow) return reply(switchedOffNow);
    if (!pending.setEnabledOnly && !validateWorkforceScheduleRule(pending.recurrenceRule) && pending.cadence !== "hourly") {
      return reply("I couldn't verify the recurrence in this preview. No schedule was saved; request a fresh preview.");
    }
    const { rows: orgRows } = await db.query<{ timezone: string }>("select timezone from organizations where id = $1", [ctx.org.orgId]);
    if (!pending.setEnabledOnly && (!orgRows[0]?.timezone || orgRows[0].timezone !== pending.timezone || ctx.org.timezone !== pending.timezone)) {
      pending.status = "expired";
      await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId, ctx.org.orgId, JSON.stringify(pending),
      ]);
      return reply("The workspace timezone changed after this preview. No schedule was saved; request a fresh preview.");
    }

    let saved: { id: string; enabled: boolean };
    try {
      if (pending.setEnabledOnly) {
        if (!pending.expectedExistingSchedule) throw new AppError("conflict", "The saved schedule changed after this preview. Review the current schedule and request a fresh preview.");
        saved = await setScheduleEnabledInTransaction(
          db,
          ctx,
          pending.expectedExistingSchedule.id,
          pending.enabledAfterSave,
          pending.expectedExistingSchedule,
        );
      } else {
        saved = await saveScheduleInTransaction(db, ctx, {
          capability: pending.capability,
          agentRole: pending.agentRole,
          cadence: pending.cadence as ScheduleCadence,
          enabled: pending.enabledAfterSave,
          businessHours: pending.businessHours,
          payload: pending.payload,
          recurrenceRule: pending.recurrenceRule,
          expectedExistingSchedule: pending.expectedExistingSchedule,
        });
      }
    } catch (error) {
      if (!(error instanceof AppError) || !["conflict", "agent_unavailable", "forbidden", "invalid_input", "not_found"].includes(error.code)) throw error;
      pending.status = "expired";
      await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId, ctx.org.orgId, JSON.stringify(pending),
      ]);
      const reason = error.code === "conflict"
        ? "The saved schedule changed after this preview. No changes were made; request a fresh preview."
        : `I couldn't save this schedule: ${error.message} No schedule was changed.`;
      return reply(reason);
    }

    pending.status = "accepted";
    pending.scheduleId = saved.id;
    pending.acceptedAt = new Date().toISOString();
    await db.query("update chat_conversations set pending_workforce_schedule = $3::jsonb where id = $1 and org_id = $2", [
      input.conversationId, ctx.org.orgId, JSON.stringify(pending),
    ]);
    let nextLabel = "the planned time shown in the preview";
    try {
      const nextRun = pending.recurrenceRule
        ? nextWorkforceScheduleOccurrence(pending.recurrenceRule, pending.timezone, new Date())
        : new Date(Date.now() + 60 * 60 * 1000);
      nextLabel = new Intl.DateTimeFormat("en-US", {
        weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: pending.timezone,
      }).format(nextRun);
    } catch {
      // Saving is already durable in this transaction; the prior preview contains the exact time.
    }
    const content = pending.setEnabledOnly
      ? saved.enabled
        ? `Resumed ${definition.label} in ${pending.timezone}. The next planned time is ${nextLabel} (${pending.timezone}). Workspace schedule automation, source settings and usage limits must still permit work when the scheduled run starts.`
        : `Paused ${definition.label}. No future scheduled jobs will be created. A job already created remains on the AI Work Board and is checked under its own controls.`
      : pending.updateExisting
        ? `Updated ${definition.label} to ${scheduleCadenceLabel(pending.cadence, pending.recurrenceRule)} in ${pending.timezone}.${scheduleWorkWindowNotice(pending.businessHours, pending.recurrenceRule)} The next planned time is ${nextLabel} (${pending.timezone}). The schedule is ${saved.enabled ? "still enabled" : "paused"}; workspace schedule automation must also be enabled for it to run.`
      : `Saved ${definition.label} ${scheduleCadenceLabel(pending.cadence, pending.recurrenceRule)} in ${pending.timezone}, paused. The next planned time is ${nextLabel} (${pending.timezone}). It won't run until you enable it in Schedules, and workspace schedule automation must also be enabled.`;
    return reply(content, serverMarker("approved_write", { kind: "schedule", id: saved.id }));
  });
}

export interface ConversationSummary {
  id: string;
  title: string;
  last_message_at: Date | null;
  created_at: Date;
}

export interface ChatMessageRow {
  id: string;
  role: "user" | "assistant" | "notice";
  author_user_id: string | null;
  content: string;
  status: "streaming" | "complete" | "failed" | "cancelled" | "superseded";
  run_id: string | null;
  work_job_id: string | null;
  error_code: string | null;
  /** What kind of reply this is. Null for a row written before the marker existed, and for any marker that does not parse. */
  evidence: EvidenceMarker | null;
  created_at: Date;
}

async function persistChatAssistantMessage(
  input: {
    orgId: string; userId: string; agentId: string; conversationId: string; content: string; workJobId?: string | null;
    refusal?: { role: WorkforceRoleKey; reason: string };
    /** Defaults to a system notice. */
    evidence?: ServerEvidenceMarker;
  },
): Promise<string> {
  return withSystem(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into chat_messages (conversation_id, org_id, role, content, status, work_job_id, evidence)
       values ($1, $2, 'assistant', $3, 'complete', $4, $5::jsonb) returning id`,
      [input.conversationId, input.orgId, input.content, input.workJobId ?? null, serverEvidenceJson(input.evidence)],
    );
    await db.query("update chat_conversations set last_message_at = now() where id = $1 and org_id = $2", [input.conversationId, input.orgId]);
    await recordUsage(db, { orgId: input.orgId, userId: input.userId, agentId: input.agentId, kind: "agent_message" });
    if (input.refusal) {
      await recordAudit({
        orgId: input.orgId,
        actorUserId: input.userId,
        actorKind: "user",
        action: "workforce.chat_request_refused",
        targetType: "agent_instance",
        targetId: input.agentId,
        result: "denied",
        metadata: { role: input.refusal.role, reason: input.refusal.reason },
      }, db);
    }
    return rows[0].id;
  });
}

function appointmentBookingPermissionsAllowed(ctx: OrgContext): boolean {
  return ctx.can("agents.use") && ctx.can("contacts.view") && ctx.can("appointments.view") && ctx.can("appointments.book");
}

function chatSafeText(value: string): string {
  return value.replace(/[\\`*_{}\[\]()#+\-.!|>]/g, "\\$&");
}

/**
 * What a staff member is told about a booking that landed, by the appointment's own state. "Confirmed" is said only when the appointment is confirmed; one that waits for the host is
 * on the calendar but not confirmed, and an unreadable state is never described as either.
 */
function bookedReplyText(contactName: string, slot: string, appointmentStatus: BookedAppointmentStatus | undefined): string {
  if (appointmentStatus === "new") return `${slot} for ${contactName} is on the calendar but the host has not confirmed it yet. The host can confirm it in [Appointments](/appointments).`;
  if (appointmentStatus === "confirmed") return `The calendar confirmed ${contactName} for ${slot}. [View Appointments](/appointments).`;
  return `${contactName}'s booking for ${slot} was recorded, but I couldn't read its current state. Check [Appointments](/appointments) before telling the customer anything.`;
}

function bookingResultReply(result: BookingResult, pending: PendingChatBooking): string {
  const slot = formatSlot(pending.startAt, pending.timeZone);
  const contactName = chatSafeText(pending.contactName);
  if (result.status === "booked") return bookedReplyText(contactName, slot, result.appointmentStatus);
  if (result.status === "awaiting_approval") {
    return `I submitted ${contactName}'s appointment request for ${slot}. It is not booked yet; an owner or admin must approve it. [Review approvals](/approvals).`;
  }
  if (result.status === "needs_manual") {
    return `The calendar could not complete ${contactName}'s booking automatically. A person needs to add it manually before it is confirmed. [Open Appointments](/appointments).`;
  }
  if (result.status === "unavailable") {
    return `I couldn't submit that appointment for ${contactName}: ${chatSafeText(result.detail.slice(0, 500))} No appointment was confirmed.`;
  }
  return `The calendar could not complete that booking: ${chatSafeText(result.reason.slice(0, 500))}. No appointment was confirmed.`;
}

/**
 * The refusal text when the employee's "Allowed actions" no longer cover what this chat action needs, or null when it may go ahead. It is asked where the work starts (the preview) and
 * again where it is applied (the confirmation), so a switch-off after the preview blocks the confirmation. The denial is recorded on the connection the caller gives (inside the
 * caller's transaction, where the refusal reply is also written) or on its own. An unreadable setting refuses: work the owner may have switched off is never started on a guess.
 */
async function chatAbilityRefusal(ctx: OrgContext, input: { agentId: string; agentRole: WorkforceRoleKey; actionId: string; need: AbilityNeed }, db?: Queryable): Promise<string | null> {
  const run = async (q: Queryable) => {
    const refusal = await abilityRefusal(q, { orgId: ctx.org.orgId, agentId: input.agentId, roleKey: input.agentRole, need: input.need });
    if (!refusal) return null;
    await recordActionDenied({
      orgId: ctx.org.orgId, agentId: input.agentId, actionId: input.actionId, actorUserId: ctx.user.id, actorKind: "user", role: input.agentRole, reason: `${refusal.reason}: ${refusal.abilities.join(", ")}`,
    }, q);
    return refusal.message;
  };
  return db ? run(db) : withSystem(run);
}

const chatActionNeed = (actionId: string): AbilityNeed => ({ anyOf: CHAT_ACTION_ABILITIES[actionId] ?? [] });

/** Whether the employee's role (read from its row) may take this chat action. A refusal is recorded by the policy; nothing is thrown into the conversation. */
async function chatActionAllowed(ctx: OrgContext, agentId: string, actionId: string): Promise<boolean> {
  try {
    await enforceAgentAction({ orgId: ctx.org.orgId, agentId, actionId, actorUserId: ctx.user.id, actorKind: "user" });
    return true;
  } catch {
    return false;
  }
}

async function handleChatTargetingIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatTargetingIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "update") return reply("I couldn't identify a safe lead-targeting change. No settings were changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:targeting_update"))) {
    return reply("The AI Growth Partner's research permission is switched off, so I couldn't change lead targeting. No settings were changed.");
  }
  if (!ctx.can("leads.research")) {
    return reply("Only a workspace owner or admin can change saved lead-targeting rules. No settings were changed.");
  }

  try {
    const current = await getTargeting(ctx);
    const next = targetingSchema.parse({ ...current, industries: [input.intent.industry], regions: [input.intent.region] });
    await saveTargeting(ctx, next, current);
    const saved = await getTargeting(ctx);
    if (JSON.stringify(saved.industries) !== JSON.stringify(next.industries) || JSON.stringify(saved.regions) !== JSON.stringify(next.regions)) {
      return reply("I couldn't verify the saved targeting rules after the update, so I can't confirm the change. Please check Growth Partner Settings before starting research.");
    }
    const unchanged = JSON.stringify(current.industries) === JSON.stringify(next.industries) && JSON.stringify(current.regions) === JSON.stringify(next.regions);
    const state = unchanged ? "Those lead-targeting rules were already saved" : "Saved lead targeting";
    return reply(`${state}: industry ${chatSafeText(input.intent.industry)}; region ${chatSafeText(input.intent.region)}. New lead research and scheduled research will use these workspace rules.`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The targeting service could not save the change just now.";
    return reply(`I couldn't update saved lead targeting: ${chatSafeText(message)} No settings were confirmed as changed.`);
  }
}

async function handleChatBusinessBrainIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatBusinessBrainIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "draft") return reply("I couldn't identify one supported Business Brain field. No draft was saved.");
  if (ctx.org.kind !== "client") return reply("Business Brain edits are available in client workspaces. No draft was saved.");
  if (!ctx.can("agents.configure")) return reply("Only a workspace owner or admin can save Business Brain changes from chat. No draft was created.");

  try {
    const before = await getGrowthPartnerControlState(ctx);
    const baseVersion = before?.draftVersion ?? before?.currentVersion;
    const brain = before?.draftBusinessBrain ?? before?.currentBusinessBrain;
    if (!before || baseVersion === null || baseVersion === undefined || !brain) {
      return reply("The Business Brain does not have a saved version to edit yet. Finish Partner setup and generate its first version, then try again.");
    }
    const existing = brain.sections[input.intent.section][input.intent.key];
    if (!existing) return reply("That Business Brain fact is no longer available. Refresh the AI Growth Partner page and try again.");

    let expectedValue: unknown = input.intent.valueText;
    if (Array.isArray(existing.value)) {
      expectedValue = input.intent.valueText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
    } else if (typeof existing.value === "object" && existing.value !== null) {
      try {
        expectedValue = JSON.parse(input.intent.valueText);
      } catch {
        return reply("That Business Brain field uses structured data. Save its value on the AI Growth Partner page as JSON; no draft was created.");
      }
      if (typeof expectedValue !== "object" || expectedValue === null || Array.isArray(expectedValue)) {
        return reply("That Business Brain field needs a JSON object. No draft was created.");
      }
    }

    const matches = existing.state === "client_confirmed" && existing.clientOverride
      && JSON.stringify(existing.value) === JSON.stringify(expectedValue);
    if (matches) {
      return before.draftVersion
        ? reply(`Those ${input.intent.label} are already saved in Business Brain draft version ${before.draftVersion}. Review and activate that draft on the AI Growth Partner page.`)
        : reply(`Those ${input.intent.label} are already active in Business Brain version ${before.currentVersion}. No new draft was created.`);
    }

    const saved = await saveGrowthPartnerBusinessBrainFactDraft(ctx, {
      baseVersion,
      section: input.intent.section,
      key: input.intent.key,
      valueText: input.intent.valueText,
    }, { submittedFrom: "permanent_growth_partner_chat" });
    const after = await getGrowthPartnerControlState(ctx);
    const verifiedFact = after?.draftBusinessBrain?.sections[input.intent.section][input.intent.key];
    const verified = after?.draftVersion === saved.version
      && after.currentVersion === before.currentVersion
      && verifiedFact?.state === "client_confirmed"
      && verifiedFact.clientOverride
      && JSON.stringify(verifiedFact.value) === JSON.stringify(expectedValue);
    if (!verified) {
      return reply(`I saved Business Brain draft version ${saved.version}, but could not verify its saved value and active version. Check the AI Growth Partner page before activating it.`, systemNoticeMarker());
    }
    return reply(`Saved ${input.intent.label} in Business Brain draft version ${saved.version}. It is not active yet; review and activate it on the AI Growth Partner page when it is correct.`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The Business Brain service could not confirm the saved draft.";
    return reply(`I couldn't save that Business Brain change. ${chatSafeText(message)} No draft was confirmed.`, systemNoticeMarker());
  }
}

async function handleChatMessagingHoursIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatMessagingHoursIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "update") return reply("I couldn't identify a complete Messaging hours change. No settings were changed.");
  if (ctx.org.kind !== "client") return reply("Messaging hours can only be changed in a client workspace. No settings were changed.");
  if (!ctx.can("messaging.configure")) return reply("Only a workspace owner or manager can change Messaging hours. No settings were changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:messaging_hours_update"))) {
    return reply("This AI Growth Partner can't change Messaging hours from chat right now. No settings were changed.");
  }

  const expected = describeBusinessHours(input.intent.businessHours);
  const hasConfirmedHours = (brain: NonNullable<Awaited<ReturnType<typeof getGrowthPartnerControlState>>>["currentBusinessBrain"] | null | undefined) => {
    const fact = brain?.sections.businessOperations.operatingHours;
    return fact?.state === "client_confirmed" && fact.clientOverride && fact.value === expected;
  };
  try {
    const beforeSettings = await getMessagingSettings(ctx);
    const beforeControl = await getGrowthPartnerControlState(ctx);
    const settingsAlreadyMatch = hoursKey(beforeSettings.businessHours) === hoursKey(input.intent.businessHours);
    const activeAlreadyMatches = hasConfirmedHours(beforeControl?.currentBusinessBrain);
    const draftAlreadyMatches = !beforeControl?.draftBusinessBrain || hasConfirmedHours(beforeControl.draftBusinessBrain);
    if (settingsAlreadyMatch && activeAlreadyMatches && draftAlreadyMatches) {
      return reply(`Messaging hours are already saved as ${expected} and match the active Business Brain${beforeControl?.draftVersion ? ` and draft version ${beforeControl.draftVersion}` : ""}. These hours control Messaging follow-up windows and replies when business-hours-only is enabled; calendar host availability is separate.`);
    }

    await updateMessagingSettings(ctx, { businessHours: input.intent.businessHours });
    const [afterSettings, afterControl] = await Promise.all([
      getMessagingSettings(ctx),
      getGrowthPartnerControlState(ctx),
    ]);
    if (hoursKey(afterSettings.businessHours) !== hoursKey(input.intent.businessHours)) {
      return reply("Messaging hours were submitted, but I couldn't verify the saved schedule afterward. Check Messaging settings before relying on the change.", systemNoticeMarker());
    }

    if (!afterControl?.currentVersion || !afterControl.currentBusinessBrain) {
      return reply(`Saved Messaging hours as ${expected}. Partner setup has no active Business Brain version yet, so there was nothing active to sync. These hours control Messaging follow-up windows and replies when business-hours-only is enabled; calendar host availability is separate.`, serverMarker("approved_write"));
    }
    if (!hasConfirmedHours(afterControl.currentBusinessBrain)) {
      return reply("Messaging hours were saved, but I couldn't verify them in the active Business Brain. Check the AI Growth Partner page before relying on its operating-hours context.", systemNoticeMarker());
    }
    if (beforeControl?.draftBusinessBrain && !hasConfirmedHours(afterControl.draftBusinessBrain)) {
      return reply("Messaging hours and the active Business Brain were updated, but I couldn't verify the saved draft was rebased. Review the draft on the AI Growth Partner page before activating it.", systemNoticeMarker());
    }

    const draftNote = afterControl.draftVersion ? ` Draft version ${afterControl.draftVersion} was also aligned.` : "";
    return reply(`Saved Messaging hours as ${expected} and synchronized the active Business Brain${afterControl.currentVersion ? ` version ${afterControl.currentVersion}` : ""}.${draftNote} These hours control Messaging follow-up windows and replies when business-hours-only is enabled; calendar host availability is separate.`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The Messaging settings service could not verify the saved schedule.";
    return reply(`I couldn't confirm the Messaging hours change. ${chatSafeText(message)} No change was confirmed.`, systemNoticeMarker());
  }
}

async function handleChatGoalIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatGoalIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "set") return reply("I couldn't identify one supported Growth Partner goal. No goal was changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:partner_goal_update"))) {
    return reply("The AI Growth Partner can't update measurable goals from chat right now. No goal was changed.");
  }
  if (!ctx.can("agents.configure")) {
    return reply("Only a workspace owner or admin can change shared AI Growth Partner goals. No goal was changed.");
  }

  const { metric, cadence, targetValue } = input.intent;
  let persistedRevision: number | null = null;
  try {
    const before = await listGrowthPartnerGoalProgress(ctx);
    const existing = before.find((goal) => goal.metric === metric && goal.cadence === cadence);
    if (existing?.enabled && existing.targetValue === targetValue) {
      return reply(`That ${existing.metricLabel.toLocaleLowerCase("en-US")} goal is already set to ${targetValue} per ${cadence === "weekly" ? "week" : "month"}. Current progress is measured on your AI Growth Partner page and the AI Work Board.`);
    }

    const saved = await saveGrowthPartnerGoal(ctx, {
      metric,
      cadence,
      targetValue,
      baseRevision: existing?.revision ?? null,
    });
    persistedRevision = saved.revision;
    const after = await listGrowthPartnerGoalProgress(ctx);
    const confirmed = after.find((goal) => goal.metric === metric && goal.cadence === cadence);
    if (!confirmed || !confirmed.enabled || confirmed.targetValue !== targetValue || confirmed.revision !== saved.revision) {
      return reply("The goal was saved, but I couldn't verify its active value afterward. Check the AI Growth Partner page before relying on it.", systemNoticeMarker());
    }
    return reply(
      `Saved the ${confirmed.metricLabel.toLocaleLowerCase("en-US")} goal: ${targetValue} per ${cadence === "weekly" ? "week" : "month"}. This is a target, not a guarantee. Measured progress appears on your AI Growth Partner page and the AI Work Board.`,
      serverMarker("approved_write"),
    );
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The goal service could not confirm the saved value.";
    return persistedRevision === null
      ? reply(`I couldn't change the Growth Partner goal. ${chatSafeText(message)} No change was confirmed.`, systemNoticeMarker())
      : reply(`The goal was saved at revision ${persistedRevision}, but I couldn't verify it afterward. Check the AI Growth Partner page before relying on it.`, systemNoticeMarker());
  }
}

async function handleChatPreferencesIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatPreferencesIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "update") return reply("I couldn't identify a supported persistent preference. No settings were changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:partner_preferences_update"))) {
    return reply("This Growth Partner can't change persistent preferences from chat right now. No settings were changed.");
  }
  if (!ctx.can("agents.configure")) {
    return reply("Only a workspace owner or admin can change persistent AI Growth Partner preferences. No settings were changed.");
  }

  const preferences = input.intent.preferences;
  const preferenceKeys = Object.keys(preferences) as Array<keyof typeof preferences>;
  const summary = () => [
    preferences.tone ? `${preferences.tone} tone` : null,
    preferences.replyLength ? `${preferences.replyLength} replies` : null,
    preferences.language ? `${preferences.language} replies` : null,
  ].filter(Boolean).join(", ");

  try {
    const profile = await getProfile(ctx);
    const current = aiPreferencesSchema.parse(profile?.ai_preferences ?? {});
    const result = await updateAiPreferences(
      ctx,
      { ...current, ...preferences, applyToEmployees: true },
      { growthPartnerOnly: true },
    );
    const active = await withSystem(async (db) => (await db.query<{ settings: unknown }>(
      `select v.settings from agent_instances a
       join agent_config_versions v on v.id = a.active_config_version_id and v.org_id = a.org_id
       where a.org_id = $1 and a.role_key = 'growth_partner' and a.enabled limit 1`,
      [ctx.org.orgId],
    )).rows[0] ?? null);
    if (!active) return reply(`Saved ${summary()} as workspace defaults, but the AI Growth Partner has no active settings version yet. Finish Partner setup before relying on this change.`, serverMarker("approved_write"));

    if (result.held.includes("growth_partner")) {
      return reply(`Saved ${summary()}, but the new Growth Partner settings are waiting for review. Current behavior remains active until they are approved.`, systemNoticeMarker());
    }
    const parsed = agentSettingsSchema.safeParse(active.settings);
    if (!parsed.success) return reply("The Growth Partner settings could not be verified after saving. Please check Growth Partner Settings before relying on the change.", systemNoticeMarker());
    const appliedKeys = preferenceKeys.filter((key) => parsed.data[key] === preferences[key]);
    const kept = result.skipped.some((item) => item.role === "growth_partner" && item.why === "client_edit");
    if (appliedKeys.length === preferenceKeys.length) {
      const message = result.updated.includes("growth_partner")
        ? `Saved and applied ${summary()} for future conversations.${kept ? " Other client-edited settings were kept." : ""}`
        : `Those preferences are already saved and active for the AI Growth Partner.`;
      return reply(message, result.updated.includes("growth_partner") ? serverMarker("approved_write") : undefined);
    }
    if (appliedKeys.length > 0) {
      const applied = [
        preferences.tone && appliedKeys.includes("tone") ? `${preferences.tone} tone` : null,
        preferences.replyLength && appliedKeys.includes("replyLength") ? `${preferences.replyLength} replies` : null,
        preferences.language && appliedKeys.includes("language") ? `${preferences.language} replies` : null,
      ].filter(Boolean).join(", ");
      return reply(`Applied ${applied}. The Growth Partner's own wording for another requested preference was kept; update it in Growth Partner Settings if you want to replace it.`, serverMarker("approved_write"));
    }
    return reply("I saved the workspace defaults, but the Growth Partner's own settings were kept. Change the client-edited values in Growth Partner Settings if you want to replace them.", systemNoticeMarker());
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The settings service could not save the change just now.";
    return reply(`I didn't change the Growth Partner's persistent preferences. ${chatSafeText(message)}`, systemNoticeMarker());
  }
}

async function handleChatOutboundControlIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatOutboundControlIntent> },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (input.intent.kind !== "change") return reply("I couldn't identify a supported outbound safety-control change. No setting was changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:outbound_control"))) {
    return reply("The AI Growth Partner can't change outbound safety controls from chat right now. No setting was changed.");
  }
  if (!ctx.can("automation.pause")) {
    return reply("Only a workspace owner or admin can pause or resume all outbound AI actions. No setting was changed.");
  }

  const readPaused = async () => withSystem(async (db) => {
    const { rows } = await db.query<{ active: boolean }>(
      "select active from automation_pauses where org_id = $1 and scope = 'outbound'",
      [ctx.org.orgId],
    );
    return rows[0]?.active === true;
  });
  const wasPaused = await readPaused();
  if (wasPaused === input.intent.paused) {
    return reply(`All outbound AI actions are already ${input.intent.paused ? "paused" : "resumed"}. No setting changed.`);
  }

  try {
    const state = await setClientPause(ctx, {
      scope: "outbound",
      paused: input.intent.paused,
      reason: "Changed by an authorized member in the AI Growth Partner conversation.",
    });
    if (state.pauses.outbound.active !== input.intent.paused) {
      return reply("I couldn't verify the outbound safety-control state after the request. Check Safety controls before relying on a change.", systemNoticeMarker());
    }
    const content = input.intent.paused
      ? "Paused all outbound AI actions for this workspace. Queued sends are blocked until an owner or admin resumes them in Safety controls. No message was sent by this setting change."
      : "Resumed all outbound AI actions for this workspace. Queued work can proceed only after its usual permission, approval and channel checks pass.";
    return reply(content, serverMarker("approved_write"));
  } catch (error) {
    const verifiedPaused = await readPaused();
    if (verifiedPaused === input.intent.paused) {
      return reply(
        `The outbound safety-control setting now reads ${verifiedPaused ? "paused" : "resumed"}, but I couldn't verify the full audit and notification step. Check Activity and Safety controls before relying on the change.`,
        systemNoticeMarker(),
      );
    }
    const message = error instanceof AppError ? error.message : "The outbound safety-control service could not save the change just now.";
    return reply(`I couldn't change outbound AI actions: ${chatSafeText(message)} No setting was confirmed as changed.`, systemNoticeMarker());
  }
}

async function handleChatTaskIntent(
  ctx: OrgContext,
  input: ChatPreviewRequest & { intent: Exclude<WorkforceChatTaskIntent, { kind: "none" }> },
): Promise<SendResult> {
  const intent = input.intent;
  const needsTaskPermission = intent.kind === "proposal" || intent.kind === "confirm";
  const disabled = needsTaskPermission && !(await chatActionAllowed(ctx, input.agentId, "chat:task_create"));

  return withSystem(async (db) => {
    const { rows: conversations } = await db.query<{ id: string; pending_workforce_task: unknown }>(
      `select id, pending_workforce_task from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and deleted_at is null
          and (user_id = $4 or ($5::boolean and exists (
            select 1 from ai_growth_partners p
             where p.id = chat_conversations.growth_partner_id
               and p.org_id = chat_conversations.org_id
               and p.runtime_agent_instance_id = chat_conversations.agent_instance_id
          )))
        for update`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id, true],
    );
    const conversation = conversations[0];
    if (!conversation) throw new AppError("not_found", "Conversation not found.");

    const reply = (content: string, evidence?: ServerEvidenceMarker) => savePreviewReply(db, ctx, input, content, evidence);
    const rawPending = conversation.pending_workforce_task;
    const pending = parsePendingChatTask(rawPending);
    if (rawPending !== null && !pending) {
      await db.query("update chat_conversations set pending_workforce_task = null where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId]);
      if (intent.kind === "clarification") return reply(intent.message);
      return reply("I couldn't verify the saved task preview, so I discarded it. No task was created. Please request a fresh preview.");
    }

    if ((intent.kind === "proposal" || intent.kind === "clarification") && pending?.status === "pending" && pending.requestedBy === ctx.user.id) {
      await db.query("update chat_conversations set pending_workforce_task = null where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId]);
    }
    if (disabled) return reply("The AI Growth Partner's task permission is switched off, so I couldn't prepare or create a task. No task was changed.");
    if (needsTaskPermission && !ctx.can("tasks.manage")) {
      return reply("Your workspace role can't create CRM tasks. Ask an owner or admin to prepare this follow-up. No task was created.");
    }
    if (intent.kind === "clarification") return reply(intent.message);

    if (intent.kind === "cancel") {
      if (!pending) return reply("There is no task preview to cancel. No task was created.");
      if (pending.requestedBy !== ctx.user.id) return reply("That task preview belongs to another workspace user. No task was changed.");
      if (pending.status === "pending" && input.expectedPreviewId !== pending.proposalId) return reply(PREVIEW_CHANGED);
      if (pending.status === "accepted" && pending.taskId) {
        return reply(`That task was already created, so this chat command didn't cancel it. [Open the task](/crm/tasks?task=${pending.taskId}) to change its status.`);
      }
      if (pending.status !== "pending") return reply("There is no active task preview to cancel. No task was created.");
      pending.status = "cancelled";
      await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(pending)]);
      return reply("Cancelled the task preview. No task was created.");
    }

    if (intent.kind === "proposal") {
      const switchedOff = await chatAbilityRefusal(ctx, {
        agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:task_create", need: chatActionNeed("chat:task_create"),
      }, db);
      if (switchedOff) return reply(switchedOff);
      if (intent.contactName && !ctx.can("contacts.view")) {
        return reply("Your workspace role can't view CRM contacts, so I couldn't verify that task link. No preview was saved and no task was created.");
      }
      const { rows: orgRows } = await db.query<{ timezone: string }>("select timezone from organizations where id = $1", [ctx.org.orgId]);
      if (!orgRows[0]?.timezone || orgRows[0].timezone !== ctx.org.timezone || orgRows[0].timezone !== intent.timezone) {
        return reply("The workspace time zone changed while I was preparing this request. No preview was saved; repeat the request to use the current time zone.");
      }

      let contact: { id: string; name: string } | null = null;
      if (intent.contactName) {
        const { rows } = await db.query<{ id: string; name: string }>(
          `select id, coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name
             from contacts
            where org_id = $1 and deleted_at is null and archived_at is null
              and lower(btrim(coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')))) = lower($2)
            order by id limit 2`,
          [ctx.org.orgId, intent.contactName],
        );
        if (rows.length > 1) return reply(`More than one active CRM contact is named “${chatSafeText(intent.contactName)}”. Give a more specific contact name. No task preview was saved.`);
        if (!rows[0]) return reply(`I couldn't find one active CRM contact named “${chatSafeText(intent.contactName)}”. Check CRM or remove the contact link, then request a new preview. No task was created.`);
        contact = rows[0];
      }

      if (belongsToAnotherMember(pending, ctx.user.id)) return reply(OTHER_PREVIEW);
      const now = new Date();
      const next: PendingChatTask = {
        version: 1,
        proposalId: crypto.randomUUID(),
        status: "pending",
        requestedBy: ctx.user.id,
        agentInstanceId: input.agentId,
        agentRole: "growth_partner",
        title: intent.title,
        dueDate: intent.dueDate,
        dueAt: intent.dueAt,
        timezone: intent.timezone,
        contactId: contact?.id ?? null,
        contactName: contact?.name ?? null,
        expiresAt: new Date(now.getTime() + CHAT_TASK_PREVIEW_TTL_MS).toISOString(),
        taskId: null,
      };
      await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(next)]);
      const dueLabel = new Intl.DateTimeFormat("en-US", {
        weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: next.timezone,
      }).format(new Date(next.dueAt));
      const contactLabel = contact ? ` Link: ${chatSafeText(contact.name)}.` : "";
      return savePreviewReply(db, ctx, input, `Task preview: “${chatSafeText(next.title)}”, due ${dueLabel} (${next.timezone}).${contactLabel} Nothing has been created. Reply “confirm task” to create it, or “cancel task” to discard this preview.`, serverMarker("proposed_change"), next.proposalId);
    }

    const switchedOff = await chatAbilityRefusal(ctx, {
      agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:task_create", need: chatActionNeed("chat:task_create"),
    }, db);
    if (switchedOff) return reply(switchedOff);
    if (!pending) return reply("There is no task preview to confirm. Ask me to prepare one first; no task was created.");
    if (pending.requestedBy !== ctx.user.id || pending.agentInstanceId !== input.agentId) {
      return reply("That task preview is no longer available to confirm. No task was created.");
    }
    if (pending.status === "pending" && input.expectedPreviewId !== pending.proposalId) return reply(PREVIEW_CHANGED);
    if (pending.status === "accepted" && pending.taskId) {
      return reply(`That task was already created. [Open the task](/crm/tasks?task=${pending.taskId}).`, serverMarker("record_retrieval", { kind: "task", id: pending.taskId }));
    }
    if (pending.status !== "pending") {
      return reply("That task preview is no longer available to confirm. No task was created.");
    }
    const now = new Date();
    if (Date.parse(pending.expiresAt) <= now.getTime() || Date.parse(pending.dueAt) <= now.getTime()) {
      pending.status = "expired";
      await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(pending)]);
      return reply("That task preview has expired or its due time has passed. No task was created; request a new preview with a future due date.");
    }
    const { rows: orgRows } = await db.query<{ timezone: string }>("select timezone from organizations where id = $1", [ctx.org.orgId]);
    if (!orgRows[0]?.timezone || orgRows[0].timezone !== pending.timezone || orgRows[0].timezone !== ctx.org.timezone) {
      pending.status = "expired";
      await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(pending)]);
      return reply("The workspace time zone changed after the preview. It has expired; no task was created. Request a fresh preview.");
    }
    if (pending.contactId) {
      if (!ctx.can("contacts.view")) return reply("Your workspace role can't view the linked CRM contact, so I couldn't confirm this task. No task was created.");
      const contact = await db.query<{ name: string }>(
        `select coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name
           from contacts where id = $1 and org_id = $2 and deleted_at is null and archived_at is null for share`,
        [pending.contactId, ctx.org.orgId],
      );
      if (contact.rows[0]?.name !== pending.contactName) {
        pending.status = "expired";
        await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(pending)]);
        return reply(contact.rows[0]
          ? "The linked CRM contact was renamed. Review the contact and request a fresh preview. No task was created."
          : "The linked CRM contact is no longer active. This preview has expired. No task was created.");
      }
    }

    try {
      const actor = memberActor(ctx);
      assertCan(actor, "tasks.manage");
      if (pending.contactId) assertCan(actor, "contacts.view");
      const task = await createTaskInTx(db, actor, {
        title: pending.title,
        dueAt: pending.dueAt,
        contactId: pending.contactId,
      }, {
        source: "user",
        idempotencyKey: `growth-partner-chat-task:${pending.proposalId}`,
      });
      if (task.created) {
        await recordAudit({
          orgId: ctx.org.orgId,
          actorUserId: ctx.user.id,
          actorKind: "user",
          agentInstanceId: input.agentId,
          action: "crm.task_created_from_growth_partner_chat",
          targetType: "task",
          targetId: task.id,
          result: "success",
          metadata: { conversationId: input.conversationId, dueDate: pending.dueDate, timezone: pending.timezone, linkedContact: Boolean(pending.contactId) },
        }, db);
      }
      pending.status = "accepted";
      pending.taskId = task.id;
      await db.query("update chat_conversations set pending_workforce_task = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(pending)]);
      return reply(`Created “${chatSafeText(pending.title)}”, due ${new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: pending.timezone }).format(new Date(pending.dueAt))}${pending.contactName ? ` for ${chatSafeText(pending.contactName)}` : ""}. [Open the task](/crm/tasks?task=${task.id}).`, serverMarker("approved_write", { kind: "task", id: task.id }));
    } catch (error) {
      if (!(error instanceof AppError) || !["forbidden", "invalid_input", "not_found", "conflict"].includes(error.code)) throw error;
      return reply(`I couldn't create that task: ${chatSafeText(error.message)} No task was confirmed as created.`);
    }
  });
}

async function handleChatCrmIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: ReturnType<typeof parseWorkforceChatCrmIntent> },
): Promise<SendResult> {
  const intent = input.intent;
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (intent.kind === "clarification") return reply(intent.message);
  if (intent.kind === "import_approved_lead") {
    if (!(await chatActionAllowed(ctx, input.agentId, "chat:crm_lead_import"))) {
      return reply("The AI Growth Partner's lead review permission is switched off, so I couldn't request a CRM import. No CRM record was changed.");
    }
    const switchedOff = await chatAbilityRefusal(ctx, {
      agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:crm_lead_import", need: chatActionNeed("chat:crm_lead_import"),
    });
    if (switchedOff) return reply(switchedOff);
    if (!ctx.can("leads.view") || !ctx.can("leads.review")) {
      return reply("Only a workspace owner or admin with lead review access can request this CRM import. No CRM record was changed.");
    }

    type LeadCandidate = {
      id: string;
      business_name: string;
      review_status: string;
      qualification_state: string | null;
      duplicate_status: string;
      crm_sync_status: string;
    };
    const resolved = await withSystem(async (db) => {
      let threadCandidates: LeadCandidate[] = [];
      if (input.userMessageId) {
        const { rows } = await db.query<LeadCandidate>(
          `with latest_research as (
             select j.id as job_id
               from chat_messages m
               join ai_work_jobs j on j.id = m.work_job_id and j.org_id = m.org_id
               join lead_research_requests r on r.work_job_id = j.id and r.org_id = j.org_id
               join chat_messages current_message on current_message.id = $3 and current_message.org_id = m.org_id
              where m.org_id = $2 and m.conversation_id = $1 and m.id <> $3
                and m.work_job_id is not null and m.created_at < current_message.created_at
                and j.capability = 'lead_research' and j.conversation_id = $1
              order by m.created_at desc limit 1
           )
           select l.id, l.business_name, l.review_status, l.qualification_state, l.duplicate_status, l.crm_sync_status
             from latest_research latest
             join lead_research_requests r on r.work_job_id = latest.job_id and r.org_id = $2
             join leads l on l.research_request_id = r.id and l.org_id = r.org_id
            order by l.created_at desc, l.id
            limit 2`,
          [input.conversationId, ctx.org.orgId, input.userMessageId],
        );
        threadCandidates = rows;
      }
      if (threadCandidates.length) return { source: "thread" as const, candidates: threadCandidates };
      const { rows } = await db.query<LeadCandidate>(
        `select id, business_name, review_status, qualification_state, duplicate_status, crm_sync_status
           from leads
          where org_id = $1 and review_status = 'approved' and qualification_state = 'evidence_backed'
            and duplicate_status = 'no_match' and crm_sync_status in ('not_synced', 'blocked', 'failed', 'awaiting_approval')
          order by created_at desc, id
          limit 2`,
        [ctx.org.orgId],
      );
      return { source: "workspace" as const, candidates: rows };
    });

    if (resolved.candidates.length !== 1) {
      if (resolved.candidates.length > 1) {
        return reply("I found more than one approved lead that could match. Name the business you mean so I can prepare the correct CRM import approval. No CRM record was changed.");
      }
      return reply("I couldn't find one approved, evidence-backed lead that is ready for CRM review. Review a researched lead first, then ask me to create a CRM contact for that approved prospect. No CRM record was changed.");
    }

    const lead = resolved.candidates[0]!;
    if (lead.review_status !== "approved") {
      return reply(`“${chatSafeText(lead.business_name)}” still needs lead review before CRM import. [Review leads](/leads). No CRM record was changed.`);
    }
    if (lead.qualification_state !== "evidence_backed" || lead.duplicate_status !== "no_match") {
      return reply(`“${chatSafeText(lead.business_name)}” is not verified as evidence-backed and duplicate-free, so I can't request a CRM import. Review its evidence in [Leads](/leads). No CRM record was changed.`);
    }
    const findPendingApproval = async () => withSystem(async (db) => (await db.query<{ id: string }>(
      `select id from approval_requests
        where org_id = $1 and kind = 'lead_import' and status = 'pending'
          and action -> 'leadIds' = $2::jsonb
        order by created_at desc limit 1`,
      [ctx.org.orgId, JSON.stringify([lead.id])],
    )).rows[0]?.id ?? null);
    if (lead.crm_sync_status === "awaiting_approval") {
      const approvalId = await findPendingApproval();
      return approvalId
        ? reply(`A CRM import for “${chatSafeText(lead.business_name)}” is already waiting for an owner or admin. [Review the CRM import approval](/approvals).`)
        : reply(`“${chatSafeText(lead.business_name)}” is marked as awaiting CRM approval, but I couldn't verify a pending approval. Open [Approvals](/approvals) before requesting anything else; no CRM record was changed.`);
    }
    if (lead.crm_sync_status === "synced") {
      return reply(`“${chatSafeText(lead.business_name)}” is already imported into the CRM. [Open CRM](/crm).`);
    }
    if (!["not_synced", "blocked", "failed"].includes(lead.crm_sync_status)) {
      return reply(`“${chatSafeText(lead.business_name)}” isn't in a state that can be safely imported. Check [Leads](/leads); no CRM record was changed.`);
    }

    try {
      const approvalId = await requestCrmImport(ctx, [lead.id]);
      const verified = await withSystem(async (db) => (await db.query<{ id: string; status: string; kind: string }>(
        `select id, status, kind from approval_requests
          where id = $1 and org_id = $2 and kind = 'lead_import'
            and status = 'pending' and action -> 'leadIds' = $3::jsonb`,
        [approvalId, ctx.org.orgId, JSON.stringify([lead.id])],
      )).rows[0] ?? null);
      if (!verified) return reply(`The import request for “${chatSafeText(lead.business_name)}” was submitted, but I couldn't verify its pending approval. Check [Approvals](/approvals) and [AI Work Board](/work) before repeating it.`);
      return reply(`Prepared the CRM import for “${chatSafeText(lead.business_name)}”. An owner or admin must approve it before any CRM record is created. [Review the CRM import approval](/approvals).`, serverMarker("proposed_change", { kind: "approval", id: verified.id }));
    } catch (error) {
      if (error instanceof AppError && error.code === "conflict") {
        const approvalId = await findPendingApproval();
        if (approvalId) return reply(`A CRM import for “${chatSafeText(lead.business_name)}” is already waiting for an owner or admin. [Review the CRM import approval](/approvals).`);
      }
      const message = error instanceof AppError ? error.message : "The CRM import service could not prepare an approval just now.";
      return reply(`I couldn't prepare the CRM import approval: ${chatSafeText(message)} No CRM record was created.`);
    }
  }
  if (intent.kind !== "create_contact") return reply("I couldn't identify a safe CRM contact request. No record was changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:crm_contact_create"))) {
    return reply("The AI Growth Partner's CRM contact permission is switched off, so I couldn't create a contact. No record was changed.");
  }
  const switchedOff = await chatAbilityRefusal(ctx, {
    agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:crm_contact_create", need: chatActionNeed("chat:crm_contact_create"),
  });
  if (switchedOff) return reply(switchedOff);
  if (!ctx.can("contacts.view") || !ctx.can("contacts.create")) {
    return reply("Your workspace role needs permission to view and create CRM contacts before I can check for duplicates. No record was changed.");
  }

  try {
    const matches = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; name: string }>(
      `select id, coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name
         from contacts
        where org_id = $1 and deleted_at is null and archived_at is null
          and lower(btrim(coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')))) = lower($2)
        order by id limit 2`,
      [ctx.org.orgId, intent.displayName],
    )).rows);
    if (matches.length > 1) {
      return reply(`More than one active CRM contact is named “${chatSafeText(intent.displayName)}”. No contact was created; use a more specific name before trying again.`);
    }
    if (matches[0]) {
      return reply(`A contact named “${chatSafeText(matches[0].name)}” is already in the CRM, so I didn't create another. [Open the contact](/crm/contacts/${matches[0].id}).`);
    }

    const actor = memberActor(ctx);
    const created = await createContact(actor, {
      displayName: intent.displayName,
      email: intent.email,
      phone: intent.phone,
      source: "AI Growth Partner chat",
    });
    if (!created.created) {
      return reply("That email or phone already belongs to an existing contact. No new contact was created; check CRM before deciding whether to update it.");
    }
    const verified = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; name: string }>(
      `select id, coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name
         from contacts where id = $1 and org_id = $2 and deleted_at is null and archived_at is null`,
      [created.id, ctx.org.orgId],
    )).rows[0] ?? null);
    if (!verified || verified.id !== created.id) {
      return reply("The CRM accepted the contact, but I couldn't verify the saved record in your workspace. Please check CRM before relying on it.");
    }
    return reply(`Added ${chatSafeText(verified.name)} to the CRM. No message was sent. [Open the contact](/crm/contacts/${verified.id}).`, serverMarker("approved_write"));
  } catch (error) {
    if (error instanceof DuplicateContactError) {
      return reply(`That email or phone already belongs to a CRM contact. No duplicate was created. [Open the existing contact](/crm/contacts/${error.existingContactId}).`);
    }
    const message = error instanceof AppError ? error.message : "The CRM couldn't save this contact just now.";
    return reply(`I couldn't create the CRM contact: ${chatSafeText(message)} No successful change was confirmed.`);
  }
}

async function handleChatOpportunityCreateIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: Extract<ReturnType<typeof parseWorkforceChatCrmIntent>, { kind: "create_opportunity" }> },
): Promise<SendResult> {
  const intent = input.intent;
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (!(await chatActionAllowed(ctx, input.agentId, "chat:crm_opportunity_create"))) {
    return reply("The AI Growth Partner's CRM opportunity permission is switched off, so I couldn't create a deal. No record was changed.");
  }
  const switchedOff = await chatAbilityRefusal(ctx, {
    agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:crm_opportunity_create", need: chatActionNeed("chat:crm_opportunity_create"),
  });
  if (switchedOff) return reply(switchedOff);
  if (!ctx.can("contacts.view") || !ctx.can("sales.view") || !ctx.can("opportunities.create")) {
    return reply("Your workspace role needs permission to view contacts and sales records and create opportunities before I can make that change. No record was changed.");
  }
  if (!input.userMessageId) return reply("I couldn't verify the saved chat request, so I didn't create the CRM opportunity.");

  try {
    const contactMatches = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; name: string }>(
      `select id, coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name
         from contacts
        where org_id = $1 and deleted_at is null and archived_at is null
          and lower(btrim(coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')))) = lower($2)
        order by id limit 2`,
      [ctx.org.orgId, intent.contactName],
    )).rows);
    if (contactMatches.length > 1) {
      return reply(`More than one active CRM contact is named “${chatSafeText(intent.contactName)}”. No opportunity was created; use a more specific contact name.`);
    }
    const contact = contactMatches[0];
    if (!contact) return reply(`I couldn't find an active CRM contact named “${chatSafeText(intent.contactName)}” in this workspace. No opportunity was created; add or confirm the contact first.`);

    const duplicates = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string }>(
      `select id from crm_opportunities
        where org_id = $1 and provider = 'native' and archived_at is null and status = 'open'
          and contact_id = $2 and lower(btrim(name)) = lower($3)
        order by id limit 2`,
      [ctx.org.orgId, contact.id, intent.name],
    )).rows);
    if (duplicates.length) {
      return reply(`An open opportunity named “${chatSafeText(intent.name)}” is already linked to ${chatSafeText(contact.name)}, so I didn't create another. [Open the opportunity](/crm/opportunities/${duplicates[0].id}).`);
    }

    const created = await createOpportunity(memberActor(ctx), {
      name: intent.name,
      contactId: contact.id,
      ...(intent.value === null ? {} : { value: intent.value }),
      source: "AI Growth Partner chat",
    }, { idempotencyKey: `growth-partner-chat:${input.userMessageId}` });
    const verified = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; name: string; contact_id: string | null }>(
      `select id, name, contact_id from crm_opportunities
        where id = $1 and org_id = $2 and provider = 'native' and archived_at is null`,
      [created.id, ctx.org.orgId],
    )).rows[0] ?? null);
    if (!verified || verified.id !== created.id || verified.contact_id !== contact.id || verified.name !== intent.name) {
      return reply("The CRM accepted the opportunity, but I couldn't verify its saved contact and name in this workspace. Check the CRM before relying on it.", systemNoticeMarker());
    }
    return reply(`Created the CRM opportunity “${chatSafeText(verified.name)}” for ${chatSafeText(contact.name)}. No customer message was sent directly. [Open the opportunity](/crm/opportunities/${verified.id}).`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The CRM couldn't save this opportunity just now.";
    return reply(`I couldn't create the CRM opportunity: ${chatSafeText(message)} No successful change was confirmed.`, systemNoticeMarker());
  }
}

async function handleChatOpportunityMoveIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: Extract<ReturnType<typeof parseWorkforceChatCrmIntent>, { kind: "move_opportunity" }> },
): Promise<SendResult> {
  const intent = input.intent;
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (!(await chatActionAllowed(ctx, input.agentId, "chat:crm_opportunity_move"))) {
    return reply("The AI Growth Partner's CRM update permission is switched off, so I couldn't move the opportunity. No record was changed.");
  }
  const switchedOff = await chatAbilityRefusal(ctx, {
    agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:crm_opportunity_move", need: chatActionNeed("chat:crm_opportunity_move"),
  });
  if (switchedOff) return reply(switchedOff);
  if (!ctx.can("contacts.view") || !ctx.can("sales.view") || !ctx.can("opportunities.edit")) {
    return reply("Your workspace role needs permission to view contacts and sales records and update opportunities before I can move this deal. No record was changed.");
  }
  if (!input.userMessageId) return reply("I couldn't verify the saved chat request, so I didn't move the CRM opportunity.");

  try {
    const matches = await withUser(ctx.user.id, async (db) => (await db.query<{
      id: string; name: string; contact_id: string; contact_name: string; pipeline_ref: string; stage_ref: string; stage_name: string; status: "open" | "won" | "lost"; version: number;
    }>(
      `select o.id, o.name, o.contact_id, coalesce(nullif(c.display_name, ''), nullif(concat_ws(' ', c.first_name, c.last_name), '')) as contact_name,
              o.pipeline_ref, o.stage_ref, o.stage_name, o.status, o.version
         from crm_opportunities o
         join contacts c on c.id = o.contact_id and c.org_id = o.org_id
        where o.org_id = $1 and o.provider = 'native' and o.archived_at is null and o.status in ('open', 'won', 'lost')
          and c.deleted_at is null and c.archived_at is null
          and lower(btrim(o.name)) = lower($2)
          and lower(btrim(coalesce(nullif(c.display_name, ''), nullif(concat_ws(' ', c.first_name, c.last_name), '')))) = lower($3)
        order by o.id limit 2`,
      [ctx.org.orgId, intent.name, intent.contactName],
    )).rows);
    if (matches.length > 1) {
      return reply(`More than one active opportunity named “${chatSafeText(intent.name)}” is linked to ${chatSafeText(intent.contactName)}. No stage was changed; use the CRM to identify the correct record.`);
    }
    const opportunity = matches[0];
    if (!opportunity) {
      return reply(`I couldn't find an active native CRM opportunity named “${chatSafeText(intent.name)}” for ${chatSafeText(intent.contactName)} in this workspace. No stage was changed.`);
    }

    const stages = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; name: string; kind: "open" | "won" | "lost" }>(
      `select id, name, kind from crm_pipeline_stages
        where org_id = $1 and pipeline_id = $2 and archived_at is null and lower(btrim(name)) = lower($3)
        order by id limit 2`,
      [ctx.org.orgId, opportunity.pipeline_ref, intent.stageName],
    )).rows);
    if (stages.length > 1) return reply(`More than one stage is named “${chatSafeText(intent.stageName)}” in this pipeline. No stage was changed; use its exact unique stage name.`);
    const target = stages[0];
    if (!target) return reply(`I couldn't find a stage named “${chatSafeText(intent.stageName)}” in this opportunity's pipeline. No stage was changed.`);
    if (intent.lostReason && target.kind !== "lost") {
      return reply("A loss reason is only used when moving an opportunity to a Lost stage. No stage was changed.");
    }
    if (target.kind === "lost" && !intent.lostReason) {
      return reply("To move this opportunity to a Lost stage, include the reason after “because.” No stage was changed.");
    }
    if (opportunity.status !== "open" && target.kind !== "open" && target.kind !== opportunity.status) {
      return reply("This opportunity is already closed with a different outcome. Move it to an open stage first, if you have permission, before changing its outcome. No stage was changed.");
    }

    const actor = memberActor(ctx);
    assertCan(actor, "opportunities.edit");
    const moved = await crmWrite(actor, async (db) => {
      const result = await moveOpportunityInTx(db, actor, opportunity.id, {
        stageId: target.id,
        lostReason: intent.lostReason,
        expectedVersion: opportunity.version,
      });
      if (result.changed) {
        await recordAudit({
          orgId: ctx.org.orgId,
          ...auditActor(actor),
          action: "crm.opportunity_stage_changed",
          targetType: "crm_opportunity",
          targetId: opportunity.id,
          result: "success",
          metadata: { fromStage: opportunity.stage_name, toStage: target.name, fromStatus: opportunity.status, toStatus: result.status, version: result.version },
        }, db);
      }
      return result;
    });
    const verified = await withUser(ctx.user.id, async (db) => (await db.query<{ id: string; stage_name: string; status: "open" | "won" | "lost"; version: number }>(
      `select id, stage_name, status, version from crm_opportunities
        where id = $1 and org_id = $2 and provider = 'native' and archived_at is null`,
      [opportunity.id, ctx.org.orgId],
    )).rows[0] ?? null);
    if (!verified || verified.id !== opportunity.id || verified.stage_name !== target.name || verified.status !== moved.status || verified.version !== moved.version) {
      return reply("The CRM processed the stage change, but I couldn't verify its saved result in this workspace. Check the opportunity before relying on it.", systemNoticeMarker());
    }
    if (!moved.changed) return reply(`“${chatSafeText(opportunity.name)}” is already in the ${chatSafeText(target.name)} stage. No change was needed.`);
    const outcome = moved.status === "won" ? " and marked it Won" : moved.status === "lost" ? " and marked it Lost" : "";
    return reply(`Moved “${chatSafeText(opportunity.name)}” for ${chatSafeText(opportunity.contact_name)} to ${chatSafeText(target.name)}${outcome}. [Open the opportunity](/crm/opportunities/${opportunity.id}).`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The CRM couldn't move this opportunity just now.";
    return reply(`I couldn't move the CRM opportunity: ${chatSafeText(message)} No successful change was confirmed.`, systemNoticeMarker());
  }
}

function normalizeSchedulingName(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

async function handleChatCalendarCreateIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: WorkforceChatCalendarCreateIntent },
): Promise<SendResult> {
  const intent = input.intent;
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (intent.kind === "clarification") return reply(intent.message);
  if (intent.kind !== "create") return reply("I couldn't identify a safe calendar-creation request. No calendar settings were changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:calendar_create"))) {
    return reply("The AI Growth Partner's calendar-creation permission is switched off, so I couldn't create a calendar. No settings were changed.");
  }
  const switchedOff = await chatAbilityRefusal(ctx, {
    agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:calendar_create", need: chatActionNeed("chat:calendar_create"),
  });
  if (switchedOff) return reply(switchedOff);
  if (!ctx.can("calendars.manage")) return reply("Your workspace role needs calendar-management permission to create a calendar. No settings were changed.");
  if (!ctx.can("appointments.view")) return reply("Your workspace role needs permission to view scheduling members before I can safely assign calendar hosts. No settings were changed.");

  let createdCalendarId: string | null = null;
  try {
    const actor = memberActor(ctx);
    const people = await listSchedulingPeople(actor);
    if (!intent.hostTarget) {
      const available = people.slice(0, 12).map((person) => person.name).join(", ");
      return reply(`Which active team members should host “${chatSafeText(intent.calendarName)}”?${available ? ` I can assign: ${chatSafeText(available)}.` : " I couldn't find active scheduling members."} No calendar settings were changed.`);
    }

    const target = intent.hostTarget.replace(/^(?:our|the)\s+/i, "").trim();
    const teamMatch = target.match(/^(.+?)\s+(?:team|department)$/i);
    let hosts: typeof people = [];
    if (teamMatch) {
      const group = normalizeSchedulingName(teamMatch[1]);
      hosts = people.filter((person) => {
        const role = normalizeSchedulingName(person.role);
        return role === group || role.startsWith(`${group} `);
      });
      if (!hosts.length) {
        const available = people.slice(0, 12).map((person) => `${person.name} (${person.role})`).join(", ");
        return reply(`I couldn't match “${chatSafeText(target)}” to an active workspace team role. Please name the hosts${available ? `; active members include ${chatSafeText(available)}` : ""}. No calendar settings were changed.`);
      }
    } else {
      const names = target.split(/\s*,\s*|\s+and\s+/i).map((name) => name.trim()).filter(Boolean);
      if (!names.length || names.length > 20) return reply("Please name one to twenty active team members who should host this calendar. No settings were changed.");
      for (const name of names) {
        const matches = people.filter((person) => normalizeSchedulingName(person.name) === normalizeSchedulingName(name));
        if (matches.length !== 1) {
          const reason = matches.length > 1 ? `“${name}” matches more than one active member` : `I couldn't find an active member named “${name}”`;
          return reply(`${reason}. Please use each host's exact workspace name. No calendar settings were changed.`);
        }
        hosts.push(matches[0]);
      }
    }
    hosts = [...new Map(hosts.map((person) => [person.id, person])).values()];

    const calendars = await listCalendars(actor);
    const duplicate = calendars.find((calendar) => normalizeSchedulingName(calendar.name) === normalizeSchedulingName(intent.calendarName));
    if (duplicate) {
      return reply(`A calendar named “${chatSafeText(duplicate.name)}” already exists, so I didn't create a duplicate. Review it in [Calendar & Types](/work/calendar).`);
    }

    const calendar = await createCalendar(actor, {
      name: intent.calendarName,
      members: hosts.map((person) => ({ userId: person.id })),
      assignment: hosts.length > 1 ? "round_robin" : "single",
      roundRobinMode: "balanced",
      public: false,
    });
    createdCalendarId = calendar.id;
    const type = await createAppointmentType(actor, calendar.id, {
      name: intent.appointmentTypeName,
      durationMinutes: intent.durationMinutes,
      minNoticeMinutes: 120,
      maxDaysAhead: 60,
      locationKind: "none",
      requiresConfirmation: true,
      public: false,
    });
    const refreshed = await listCalendars(actor);
    const verified = refreshed.find((item) => item.id === calendar.id);
    const verifiedType = verified?.types.find((item) => item.id === type.id);
    if (!verified || verified.public || !verifiedType || verifiedType.public || verifiedType.durationMinutes !== intent.durationMinutes) {
      return reply(`The calendar service created “${chatSafeText(intent.calendarName)}”, but I couldn't verify its private appointment setup. Check [Calendar & Types](/work/calendar) before using it.`);
    }
    const hostNames = hosts.map((person) => chatSafeText(person.name)).join(", ");
    const defaultNote = verified.isDefault ? " It is the workspace's default calendar." : "";
    return reply(`Created the private “${chatSafeText(verified.name)}” calendar for ${hostNames}, with a hidden ${chatSafeText(verifiedType.name)} appointment type (${verifiedType.durationMinutes} minutes). The booking page and appointment type are both hidden, existing host hours were left unchanged, and new bookings require confirmation.${defaultNote} Review it in [Calendar & Types](/work/calendar).`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The calendar service couldn't complete that change just now.";
    if (createdCalendarId) {
      return reply(`The private calendar was created, but I couldn't finish or verify its appointment type: ${chatSafeText(message)} Check [Calendar & Types](/work/calendar) before using it.`);
    }
    return reply(`I couldn't create the calendar: ${chatSafeText(message)} No successful calendar change was confirmed.`);
  }
}

function appointmentPolicyValue(type: { durationMinutes: number; minNoticeMinutes: number; maxDaysAhead: number }, field: "durationMinutes" | "minNoticeMinutes" | "maxDaysAhead"): number {
  return type[field];
}

function appointmentPolicyLabel(field: "durationMinutes" | "minNoticeMinutes" | "maxDaysAhead"): string {
  return field === "durationMinutes" ? "appointment duration" : field === "minNoticeMinutes" ? "minimum notice" : "booking window";
}

function appointmentPolicyPhrase(field: "durationMinutes" | "minNoticeMinutes" | "maxDaysAhead", value: number): string {
  if (field === "durationMinutes") return `${value} minutes`;
  if (field === "minNoticeMinutes") return value % 1440 === 0 ? `${value / 1440} days` : value % 60 === 0 ? `${value / 60} hours` : `${value} minutes`;
  return `${value} days`;
}

async function handleChatAppointmentPolicyIntent(
  ctx: OrgContext,
  input: { agentId: string; conversationId: string; userMessageId: string | null; intent: WorkforceChatAppointmentPolicyIntent },
): Promise<SendResult> {
  const intent = input.intent;
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId, userId: ctx.user.id, agentId: input.agentId,
      conversationId: input.conversationId, content, evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (intent.kind === "clarification") return reply(intent.message);
  if (intent.kind !== "update") return reply("I couldn't identify a supported appointment booking rule. No calendar settings were changed.");
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:appointment_policy_update"))) {
    return reply("The AI Growth Partner's appointment-settings permission is switched off, so I couldn't change booking rules. No calendar settings were changed.");
  }
  const switchedOff = await chatAbilityRefusal(ctx, {
    agentId: input.agentId, agentRole: "growth_partner", actionId: "chat:appointment_policy_update", need: chatActionNeed("chat:appointment_policy_update"),
  });
  if (switchedOff) return reply(switchedOff);

  try {
    const native = await withSystem((db) => bookingIsNative(db, ctx.org.orgId));
    if (native) {
      if (!ctx.can("calendars.manage")) return reply("Your workspace role needs calendar-management permission to change appointment type rules. No calendar settings were changed.");
      const actor = memberActor(ctx);
      const calendars = await listCalendars(actor);
      const allTypes = calendars.flatMap((calendar) => calendar.types.map((type) => ({ calendar, type })));
      const matches = intent.appointmentTypeName
        ? allTypes.filter(({ type }) => type.name.trim().toLocaleLowerCase("en-US") === intent.appointmentTypeName!.trim().toLocaleLowerCase("en-US"))
        : allTypes;
      if (intent.appointmentTypeName && matches.length === 0) {
        return reply(`I couldn't find an appointment type named “${chatSafeText(intent.appointmentTypeName)}”. No calendar settings were changed; check [Calendar & Types](/work/calendar) and use the exact type name.`);
      }
      const candidates = intent.appointmentTypeName ? matches : allTypes.filter(({ calendar }) => calendar.status === "active");
      if (candidates.length === 0) return reply("There isn't an active appointment type to update yet. Create and activate one in [Calendar & Types](/work/calendar), then try again.");
      if (candidates.length > 1) {
        const choices = candidates.slice(0, 5).map(({ calendar, type }) => `“${chatSafeText(type.name)}” in ${chatSafeText(calendar.name)}`).join(", ");
        return reply(`Which appointment type should I update? I found ${choices}${candidates.length > 5 ? ", and others" : ""}. No calendar settings were changed.`);
      }

      const selected = candidates[0];
      const patch = intent.field === "durationMinutes" ? { durationMinutes: intent.value }
        : intent.field === "minNoticeMinutes" ? { minNoticeMinutes: intent.value }
          : { maxDaysAhead: intent.value };
      await updateAppointmentType(actor, selected.type.id, patch);
      const refreshed = await listCalendars(actor);
      const verified = refreshed.flatMap((calendar) => calendar.types.map((type) => ({ calendar, type }))).find(({ type }) => type.id === selected.type.id);
      if (!verified || appointmentPolicyValue(verified.type, intent.field) !== intent.value) {
        return reply("The calendar service returned, but I couldn't verify the saved appointment rule. Check [Calendar & Types](/work/calendar) before relying on it.");
      }
      const draftNote = verified.calendar.status === "draft" ? " The calendar is still a draft, so customer booking availability changes after it is activated." : " New availability checks use this rule; existing bookings weren't changed.";
      return reply(`Updated ${chatSafeText(verified.type.name)} ${appointmentPolicyLabel(intent.field)} to ${appointmentPolicyPhrase(intent.field, intent.value)} in ${chatSafeText(verified.calendar.name)}.${draftNote} [Open Calendar & Types](/work/calendar).`, serverMarker("approved_write"));
    }

    if (!ctx.can("appointments.manage")) return reply("Your workspace role needs appointment-management permission to change booking rules. No calendar settings were changed.");
    if (intent.appointmentTypeName) {
      return reply("This workspace uses booking rules for the connected calendar as a whole, not per appointment type. Rephrase the request for the workspace-wide rule; no settings were changed.");
    }
    const current = await getPolicyView(ctx);
    if (!current.calendars.length) return reply("I couldn't find an active connected booking calendar for this workspace. Connect one before changing its booking rules; no settings were changed.");
    if (intent.field === "durationMinutes" && intent.value > 480) return reply("This connected calendar accepts appointment lengths up to 8 hours. No settings were changed.");
    if (intent.field === "minNoticeMinutes" && intent.value > 20160) return reply("This connected calendar accepts minimum notice up to 14 days. No settings were changed.");
    if (intent.field === "maxDaysAhead" && intent.value > 31) return reply("This connected calendar accepts booking windows up to 31 days. No settings were changed.");
    const save = intent.field === "durationMinutes" ? { slotMinutes: intent.value }
      : intent.field === "minNoticeMinutes" ? { minNoticeMinutes: intent.value }
        : { maxDaysAhead: intent.value };
    await savePolicy(ctx, save);
    const saved = await getPolicyView(ctx);
    const actual = intent.field === "durationMinutes" ? saved.slotMinutes
      : intent.field === "minNoticeMinutes" ? saved.minNoticeMinutes
        : saved.maxDaysAhead;
    if (actual !== intent.value) return reply("The booking service returned, but I couldn't verify the saved rule. Check [Appointments](/appointments) before relying on it.");
    return reply(`Updated workspace-wide ${appointmentPolicyLabel(intent.field)} to ${appointmentPolicyPhrase(intent.field, intent.value)}. New availability checks use this rule; existing bookings weren't changed. [Open Appointments](/appointments).`, serverMarker("approved_write"));
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The calendar settings service couldn't save that change just now.";
    return reply(`I couldn't update the appointment rule: ${chatSafeText(message)} No successful change was confirmed.`);
  }
}

async function handleChatBookingIntent(
  ctx: OrgContext,
  input: ChatPreviewRequest & { agentRole: WorkforceRoleKey; intent: WorkforceChatBookingIntent },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: input.agentId,
      conversationId: input.conversationId,
      content,
      evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "proposal" || input.intent.kind === "clarification") {
    await retireAppointmentPreview(ctx, input, "pending_workforce_booking");
  }
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:booking_request"))) return reply(`${chatIdentityLabel(input.agentRole)} can't prepare appointment requests. No booking was made.`);
  if (input.intent.kind === "none") return reply("I couldn't prepare that appointment request. No booking was made.");
  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (!appointmentBookingPermissionsAllowed(ctx)) {
    return reply("To prepare or submit an appointment request, your workspace role needs permission to view contacts and calendars and book appointments. No booking was made.");
  }

  if (input.intent.kind === "proposal") {
    const proposalIntent = input.intent;
    const switchedOff = await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: "chat:booking_request", need: chatActionNeed("chat:booking_request") });
    if (switchedOff) return reply(switchedOff);
    const matches = await withUser(ctx.user.id, async (db) => {
      const { rows } = await db.query<{ id: string; name: string; timezone: string | null }>(
        `select id, coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name, timezone
           from contacts
          where org_id = $1 and deleted_at is null and archived_at is null
            and lower(btrim(coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')))) = lower($2)
          order by id limit 2`,
        [ctx.org.orgId, proposalIntent.contactName],
      );
      return rows;
    });
    if (matches.length === 0) return reply(`I couldn't find an active CRM contact named “${chatSafeText(proposalIntent.contactName)}” exactly. Check the contact's display name and try again. No booking preview was created.`);
    if (matches.length > 1) return reply(`More than one active contact is named “${chatSafeText(proposalIntent.contactName)}”. Use a unique CRM display name before requesting a booking. No preview was created.`);

    const contact = matches[0];
    const timeZone = contact.timezone ?? ctx.org.timezone;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(proposalIntent.startAt));
    } catch {
      return reply("That contact or workspace has an invalid timezone. Update the contact or workspace timezone, then request a new preview. No booking was created.");
    }
    const startAt = new Date(proposalIntent.startAt);
    let availability;
    try {
      availability = await getAvailability(ctx.org.orgId, {
        from: new Date(startAt.getTime() - 60_000),
        to: new Date(startAt.getTime() + 60_000),
        timeZone,
        limit: 200,
      });
    } catch {
      return reply("I couldn't verify the requested time against the live calendar, so I didn't create a preview. Check the calendar connection and try again.");
    }
    if (!availability.ok) return reply(`I couldn't prepare a booking preview: ${chatSafeText(availability.detail.slice(0, 500))} No booking was made.`);
    const slot = availability.slots.find((candidate) => new Date(candidate.start).getTime() === startAt.getTime());
    if (!slot) return reply(`The calendar does not currently offer ${formatSlot(proposalIntent.startAt, timeZone)}. I did not reserve or book a time. Ask for a listed available slot and try again.`);

    const proposal: PendingChatBooking = {
      version: 1,
      proposalId: crypto.randomUUID(),
      status: "pending",
      requestedBy: ctx.user.id,
      agentInstanceId: input.agentId,
      contactId: contact.id,
      contactName: contact.name,
      contactTimeZone: contact.timezone,
      workspaceTimeZone: ctx.org.timezone,
      timeZone,
      calendarId: availability.calendarId,
      startAt: startAt.toISOString(),
      expiresAt: new Date(Date.now() + BOOKING_PREVIEW_TTL_MS).toISOString(),
    };
    const stored = await withSystem(async (db) => {
      const { rows } = await db.query<{ id: string; pending_workforce_booking: unknown }>(
        `select id, pending_workforce_booking from chat_conversations
          where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null
          for update`,
        [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
      );
      if (!rows[0]) throw new AppError("not_found", "Conversation not found.");
      const existing = parsePendingChatBooking(rows[0].pending_workforce_booking);
      if (existing?.status === "processing") return "busy" as const;
      if (belongsToAnotherMember(existing, ctx.user.id)) return "other" as const;
      await db.query("update chat_conversations set pending_workforce_booking = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId, ctx.org.orgId, JSON.stringify(proposal),
      ]);
      await recordAudit({
        orgId: ctx.org.orgId,
        actorUserId: ctx.user.id,
        actorKind: "user",
        action: "workforce.chat_booking_previewed",
        targetType: "contact",
        targetId: contact.id,
        result: "success",
        metadata: { agentRole: input.agentRole, startAt: proposal.startAt, timeZone },
      }, db);
      return savePreviewReply(db, ctx, input,
        `Appointment preview for ${chatSafeText(contact.name)}: ${formatSlot(proposal.startAt, timeZone)}. This does not hold or book the slot. Reply “confirm booking” to submit it; the calendar will be checked again and the workspace approval rules still apply. This preview expires in 15 minutes.`, serverMarker("proposed_change"), proposal.proposalId);
    });
    if (stored === "other") return reply(OTHER_PREVIEW);
    if (stored === "busy") return reply("A booking request is already being processed in this conversation. Check Appointments before requesting another one.");
    return stored;
  }

  const initial = await withSystem(async (db) => {
    const { rows } = await db.query<{ pending_workforce_booking: unknown }>(
      `select pending_workforce_booking from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
    );
    return rows[0]?.pending_workforce_booking ?? null;
  });
  const pending = parsePendingChatBooking(initial);
  if (initial !== null && !pending) {
    if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_booking", initial, null)) return reply(PREVIEW_CHANGED);
    return reply("I couldn't verify the saved appointment preview, so I discarded it. No booking was made. Please request a fresh preview.");
  }
  if (!pending) return reply(input.intent.kind === "confirm"
    ? "There is no pending appointment preview to confirm. No booking was made."
    : "There is no pending appointment preview to discard. No appointment was changed.");
  if (pending.requestedBy !== ctx.user.id || pending.agentInstanceId !== input.agentId || (input.agentRole !== "appointment_setter" && input.agentRole !== "growth_partner")) {
    return reply("I couldn't match this preview to the current employee and requester. No booking was made; request a fresh preview.");
  }
  if (pending.status === "pending" && input.expectedPreviewId !== pending.proposalId) return reply(PREVIEW_CHANGED);

  if (input.intent.kind === "cancel") {
    if (pending.status === "accepted") return reply("This preview was already submitted. It cannot cancel or change that appointment. Use Appointments to review the booking.");
    if (pending.status === "processing") return reply("The booking request is already being processed, so I can't discard it now. Check Appointments before taking further action.");
    if (pending.status === "pending") {
      pending.status = "cancelled";
      if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_booking", initial, pending)) return reply(PREVIEW_CHANGED);
    }
    return reply(pending.status === "expired"
      ? "This appointment preview has expired. No booking was made."
      : "Appointment preview discarded. No booking was made.");
  }

  if (pending.status === "accepted" && pending.bookingId && pending.bookingStatus) {
    // The state is read now: the host may have confirmed it since, and an appointment waiting for the host is never repeated as confirmed.
    const appointmentStatus = pending.bookingStatus === "booked" ? await bookedAppointmentStatus(ctx.org.orgId, pending.bookingId) : undefined;
    const earlier = bookingResultEvidence(pending.bookingStatus, { bookingId: pending.bookingId }, appointmentStatus);
    if (pending.bookingStatus === "booked") {
      const when = formatSlot(pending.startAt, pending.timeZone);
      if (appointmentStatus === "new") return reply(`This appointment was already submitted. ${when} for ${chatSafeText(pending.contactName)} is on the calendar but the host has not confirmed it yet. [View Appointments](/appointments).`, earlier);
      if (appointmentStatus === "confirmed") return reply(`This appointment was already submitted and the calendar confirmed it for ${when}. [View Appointments](/appointments).`, earlier);
      return reply("This appointment was already submitted, but I couldn't read its current state. Check Appointments before telling the customer anything.", earlier);
    }
    if (pending.bookingStatus === "awaiting_approval") return reply(`This appointment request is already waiting for an owner or admin's approval; it is not booked yet. [Review approvals](/approvals).`, earlier);
    if (pending.bookingStatus === "needs_manual") return reply("This appointment request was already submitted and still needs a person to add it to the calendar. [Open Appointments](/appointments).", earlier);
    return reply("This appointment preview was already used. Check Appointments before requesting a new time.");
  }
  if (pending.status === "cancelled") return reply("This appointment preview was discarded. No booking was made.");
  if (pending.status === "processing") {
    const processingAt = Date.parse(pending.processingAt ?? "");
    if (Number.isFinite(processingAt) && Date.now() - processingAt > 10 * 60_000) {
      pending.status = "expired";
      if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_booking", initial, pending)) return reply(PREVIEW_CHANGED);
      return reply("I couldn't confirm the result of the earlier booking request. Check Appointments before retrying so you don't create a duplicate.");
    }
    return reply("The booking request is still being processed. Check Appointments before sending another request.");
  }
  if (pending.status === "expired" || Date.parse(pending.expiresAt) <= Date.now()) {
    pending.status = "expired";
    if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_booking", initial, pending)) return reply(PREVIEW_CHANGED);
    return reply("This appointment preview has expired. No booking was made; request a fresh preview.");
  }

  // A switch-off after the preview blocks the confirmation: the preview stays, nothing is booked and no approval is created.
  const switchedOffNow = await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: "chat:booking_request", need: chatActionNeed("chat:booking_request") });
  if (switchedOffNow) return reply(switchedOffNow);

  const currentContact = await withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<{ name: string; timezone: string | null }>(
      `select coalesce(nullif(display_name, ''), nullif(concat_ws(' ', first_name, last_name), '')) as name, timezone
         from contacts where id = $1 and org_id = $2 and deleted_at is null and archived_at is null`,
      [pending.contactId, ctx.org.orgId],
    );
    return rows[0] ?? null;
  });
  const workspaceTimeZone = await withSystem(async (db) => {
    const { rows } = await db.query<{ timezone: string }>("select timezone from organizations where id = $1", [ctx.org.orgId]);
    return rows[0]?.timezone ?? null;
  });
  const currentTimeZone = currentContact?.timezone ?? workspaceTimeZone;
  if (
    !currentContact
    || currentContact.name !== pending.contactName
    || currentContact.timezone !== pending.contactTimeZone
    || workspaceTimeZone !== pending.workspaceTimeZone
    || currentTimeZone !== pending.timeZone
  ) {
    pending.status = "expired";
    if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_booking", initial, pending)) return reply(PREVIEW_CHANGED);
    return reply("The contact or workspace timezone changed after this preview. No booking was made; request a fresh preview.");
  }

  const claimed = await withSystem(async (db) => {
    const { rows } = await db.query<{ pending_workforce_booking: unknown }>(
      `select pending_workforce_booking from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null
        for update`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
    );
    const current = parsePendingChatBooking(rows[0]?.pending_workforce_booking);
    if (!current || current.proposalId !== input.expectedPreviewId || current.status !== "pending" ||
        current.requestedBy !== ctx.user.id || current.agentInstanceId !== input.agentId || Date.parse(current.expiresAt) <= Date.now()) return null;
    current.status = "processing";
    current.processingAt = new Date().toISOString();
    await db.query("update chat_conversations set pending_workforce_booking = $3::jsonb where id = $1 and org_id = $2", [
      input.conversationId, ctx.org.orgId, JSON.stringify(current),
    ]);
    return current;
  });
  if (!claimed) return reply("This appointment preview changed while I was confirming it. No second booking was submitted; request a fresh preview or check Appointments.");

  let result: BookingResult;
  try {
    result = await requestBooking({
      orgId: ctx.org.orgId,
      contactId: claimed.contactId,
      calendarId: claimed.calendarId,
      startAt: new Date(claimed.startAt),
      title: `Appointment with ${claimed.contactName}`,
      actor: { kind: "ai", agentId: input.agentId },
      requestSource: "staff_chat",
      requestedByUserId: ctx.user.id,
    });
  } catch {
    claimed.status = "expired";
    await withSystem((db) => db.query("update chat_conversations set pending_workforce_booking = $3::jsonb where id = $1 and org_id = $2 and pending_workforce_booking->>'proposalId' = $4", [
      input.conversationId, ctx.org.orgId, JSON.stringify(claimed), claimed.proposalId,
    ]));
    return reply("I couldn't confirm the calendar result. Check Appointments before retrying so you don't create a duplicate.");
  }

  claimed.bookingId = "bookingId" in result && typeof result.bookingId === "string" ? result.bookingId : null;
  claimed.bookingStatus = result.status;
  const accepted = result.status === "booked" || result.status === "awaiting_approval" || result.status === "needs_manual";
  claimed.status = accepted && claimed.bookingId ? "accepted" : "expired";
  claimed.acceptedAt = accepted ? new Date().toISOString() : undefined;
  await withSystem((db) => db.query("update chat_conversations set pending_workforce_booking = $3::jsonb where id = $1 and org_id = $2 and pending_workforce_booking->>'proposalId' = $4", [
    input.conversationId, ctx.org.orgId, JSON.stringify(claimed), claimed.proposalId,
  ]));
  return reply(bookingResultReply(result, claimed), bookingResultEvidence(result.status, {
    bookingId: "bookingId" in result ? result.bookingId : null,
    approvalId: result.status === "awaiting_approval" ? result.approvalId : null,
  }, result.status === "booked" ? result.appointmentStatus : undefined));
}

function appointmentChangePermissionsAllowed(ctx: OrgContext): boolean {
  return ctx.can("agents.use") && ctx.can("contacts.view") && ctx.can("appointments.view") && ctx.can("appointments.book");
}

/** A change request is only ever a proposal here: the appointment changes when an owner or admin approves it, and the Approval Center says what happened then. */
function appointmentChangeEvidence(pending: PendingChatAppointmentChange): ServerEvidenceMarker {
  return pending.approvalId ? serverMarker("proposed_change", { kind: "approval", id: pending.approvalId }) : serverMarker("proposed_change");
}

function appointmentChangeReplyText(pending: PendingChatAppointmentChange): string {
  const who = chatSafeText(pending.contactName);
  const original = formatSlot(pending.expected.startAt, pending.timeZone);
  if (pending.status === "accepted" && pending.approvalId) {
    return `I submitted the ${pending.operation === "cancel" ? "cancellation" : "reschedule"} request for ${who}. The appointment has not changed yet; an owner or admin must approve it. [Review approvals](/approvals).`;
  }
  if (pending.operation === "cancel") {
    return `Cancellation preview for ${who}: ${original}. Reply “confirm appointment change” to submit it for owner or admin approval. No appointment will change unless it is approved. This preview expires in 15 minutes.`;
  }
  return `Reschedule preview for ${who}: ${original} → ${formatSlot(pending.newStartAt as string, pending.timeZone)}. The replacement time is not held. Reply “confirm appointment change” to submit it for owner or admin approval; the calendar will be checked again before any change. This preview expires in 15 minutes.`;
}

async function handleChatAppointmentChangeIntent(
  ctx: OrgContext,
  input: ChatPreviewRequest & { agentRole: WorkforceRoleKey; intent: WorkforceChatAppointmentChangeIntent },
): Promise<SendResult> {
  const reply = async (content: string, evidence?: ServerEvidenceMarker) => {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: input.agentId,
      conversationId: input.conversationId,
      content,
      evidence,
    });
    return { conversationId: input.conversationId, userMessageId: input.userMessageId, assistantMessageId, runId: null, jobId: null };
  };

  if (input.intent.kind === "proposal" || input.intent.kind === "clarification") {
    await retireAppointmentPreview(ctx, input, "pending_workforce_appointment_change");
  }
  if (!(await chatActionAllowed(ctx, input.agentId, "chat:appointment_change"))) return reply(`${chatIdentityLabel(input.agentRole)} can't prepare appointment changes. No appointment was changed.`);
  if (input.intent.kind === "none") return reply("I couldn't identify one exact appointment change request. No appointment was changed.");
  if (input.intent.kind === "clarification") return reply(input.intent.message);
  if (!appointmentChangePermissionsAllowed(ctx)) {
    return reply("To prepare an appointment change request, your workspace role needs permission to view contacts and appointments and request bookings. An owner or admin must approve any change. No appointment was changed.");
  }

  if (input.intent.kind === "proposal") {
    const intent = input.intent;
    const switchedOff = await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: "chat:appointment_change", need: chatActionNeed("chat:appointment_change") });
    if (switchedOff) return reply(switchedOff);
    const matches = await withUser(ctx.user.id, async (db) => {
      const { rows } = await db.query<{
        id: string; contact_id: string; contact_name: string; status: "new" | "confirmed"; start_at: Date; end_at: Date; timezone: string;
        provider: "ghl" | "native"; version: number; last_event_at: Date | null; ghl_calendar_id: string | null; appointment_type_id: string | null;
      }>(
        `select a.id, a.contact_id,
                coalesce(nullif(c.display_name, ''), nullif(concat_ws(' ', c.first_name, c.last_name), ''), a.contact_label) as contact_name,
                a.status, a.start_at, a.end_at, coalesce(a.timezone, c.timezone, $4) as timezone,
                a.provider, a.version, a.last_event_at, a.ghl_calendar_id, a.appointment_type_id
           from appointment_refs a
           join contacts c on c.id = a.contact_id and c.org_id = a.org_id
          where a.org_id = $1 and a.start_at = $2 and a.status in ('new', 'confirmed') and a.start_at > now()
            and c.deleted_at is null and c.archived_at is null
            and lower(btrim(coalesce(nullif(c.display_name, ''), nullif(concat_ws(' ', c.first_name, c.last_name), '')))) = lower(btrim($3))
          order by a.id limit 2`,
        [ctx.org.orgId, intent.appointmentAt, intent.contactName, ctx.org.timezone],
      );
      return rows;
    });
    if (matches.length === 0) return reply(`I couldn't find one upcoming appointment for “${chatSafeText(intent.contactName)}” at ${chatSafeText(intent.appointmentAt)}. Check the exact CRM contact name and appointment start time. No appointment was changed.`);
    if (matches.length > 1) return reply(`More than one appointment matches “${chatSafeText(intent.contactName)}” at that time. Open Appointments and use the exact appointment there so I don't change the wrong one.`);
    const appointment = matches[0];
    if (appointment.status !== "new" && appointment.status !== "confirmed") return reply("Only a new or confirmed upcoming appointment can be changed. No appointment was changed.");
    const timeZone = appointment.timezone || ctx.org.timezone;
    try { new Intl.DateTimeFormat("en-US", { timeZone }).format(appointment.start_at); }
    catch { return reply("The appointment timezone is invalid. Correct it in Appointments before preparing a change request. No appointment was changed."); }

    let calendarId: string | null = null;
    if (appointment.provider === "native") calendarId = appointment.appointment_type_id;
    else if (appointment.provider === "ghl") calendarId = appointment.ghl_calendar_id;
    if (!calendarId) return reply("The appointment's connected calendar could not be verified. No change request was prepared.");

    if (intent.operation === "reschedule") {
      const newStartAt = intent.newStartAt as string;
      if (new Date(newStartAt).getTime() === new Date(appointment.start_at).getTime()) return reply("That is already the appointment's current time. Give a different available start time; no change request was created.");
      const durationMs = new Date(appointment.end_at).getTime() - new Date(appointment.start_at).getTime();
      let availability;
      try {
        availability = await getAvailability(ctx.org.orgId, {
          calendarId,
          from: new Date(Date.parse(newStartAt) - 60_000),
          to: new Date(Date.parse(newStartAt) + 60_000),
          timeZone,
          limit: 200,
        });
      } catch {
        return reply("I couldn't verify the replacement time against the connected calendar, so no change request was prepared.");
      }
      if (!availability.ok) return reply(`I couldn't prepare a reschedule request: ${chatSafeText(availability.detail.slice(0, 400))} No appointment was changed.`);
      if (durationMs !== availability.slotMinutes * 60_000) return reply("This appointment's duration doesn't match the calendar's available slot length. Review it in the calendar before changing it.");
      if (!availability.slots.some((slot) => new Date(slot.start).getTime() === Date.parse(newStartAt))) {
        return reply(`The calendar doesn't currently offer ${formatSlot(newStartAt, timeZone)}. The replacement time isn't held and no change request was created.`);
      }
    }

    const proposal: PendingChatAppointmentChange = {
      version: 1,
      proposalId: crypto.randomUUID(),
      status: "pending",
      requestedBy: ctx.user.id,
      agentInstanceId: input.agentId,
      operation: intent.operation,
      appointmentId: appointment.id,
      contactId: appointment.contact_id,
      contactName: appointment.contact_name,
      provider: appointment.provider,
      timeZone,
      expected: appointmentChangeExpected(appointment),
      newStartAt: intent.newStartAt,
      expiresAt: new Date(Date.now() + APPOINTMENT_CHANGE_PREVIEW_TTL_MS).toISOString(),
    };
    const stored = await withSystem(async (db) => {
      const { rows } = await db.query<{ pending_workforce_appointment_change: unknown }>(
        `select pending_workforce_appointment_change from chat_conversations
          where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null for update`,
        [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
      );
      if (!rows[0]) throw new AppError("not_found", "Conversation not found.");
      const existing = parsePendingChatAppointmentChange(rows[0].pending_workforce_appointment_change);
      if (existing?.status === "processing") return "busy" as const;
      if (belongsToAnotherMember(existing, ctx.user.id)) return "other" as const;
      await db.query("update chat_conversations set pending_workforce_appointment_change = $3::jsonb where id = $1 and org_id = $2", [
        input.conversationId, ctx.org.orgId, JSON.stringify(proposal),
      ]);
      await recordAudit({
        orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", agentInstanceId: input.agentId,
        action: "workforce.chat_appointment_change_previewed", targetType: "appointment", targetId: appointment.id, result: "success",
        metadata: { operation: proposal.operation, startAt: proposal.expected.startAt, newStartAt: proposal.newStartAt, timeZone },
      }, db);
      return savePreviewReply(db, ctx, input, appointmentChangeReplyText(proposal), appointmentChangeEvidence(proposal), proposal.proposalId);
    });
    if (stored === "other") return reply(OTHER_PREVIEW);
    if (stored === "busy") return reply("An appointment change request is already being submitted in this conversation. Check Approvals before trying again.");
    return stored;
  }

  const initial = await withSystem(async (db) => {
    const { rows } = await db.query<{ pending_workforce_appointment_change: unknown }>(
      `select pending_workforce_appointment_change from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
    );
    return rows[0]?.pending_workforce_appointment_change ?? null;
  });
  const pending = parsePendingChatAppointmentChange(initial);
  if (initial !== null && !pending) {
    if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_appointment_change", initial, null)) return reply(PREVIEW_CHANGED);
    return reply("I couldn't verify the saved appointment change preview, so I discarded it. No appointment was changed. Prepare a fresh request.");
  }
  if (!pending) return reply(input.intent.kind === "confirm" ? "There is no appointment change preview to confirm. No appointment was changed." : "There is no appointment change preview to discard. No appointment was changed.");
  if (pending.requestedBy !== ctx.user.id || pending.agentInstanceId !== input.agentId || (input.agentRole !== "appointment_setter" && input.agentRole !== "growth_partner")) {
    return reply("I couldn't match this preview to the current employee and requester. No appointment was changed; prepare a fresh request.");
  }
  if (pending.status === "pending" && input.expectedPreviewId !== pending.proposalId) return reply(PREVIEW_CHANGED);
  if (input.intent.operation && input.intent.operation !== pending.operation) {
    return reply("The requested action doesn’t match the appointment preview. Review whether you want to cancel or reschedule. No change was submitted.");
  }
  if (input.intent.kind === "discard") {
    if (pending.status === "accepted") return reply("This request was already submitted for review. Use Approvals to review it; no appointment has changed yet.");
    if (pending.status === "processing") return reply("The request is already being submitted. Check Approvals before taking another action.");
    if (pending.status === "pending") {
      pending.status = "cancelled";
      if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_appointment_change", initial, pending)) return reply(PREVIEW_CHANGED);
    }
    return reply(pending.status === "expired" ? "This appointment change preview expired. No appointment was changed." : "Appointment change preview discarded. No appointment was changed.");
  }
  if (pending.status === "accepted" && pending.approvalId) return reply(appointmentChangeReplyText(pending), appointmentChangeEvidence(pending));
  if (pending.status === "cancelled") return reply("This appointment change preview was discarded. No appointment was changed.");
  if (pending.status === "processing") return reply("This appointment change request is already being submitted. Check Approvals before retrying.");
  if (pending.status === "expired" || Date.parse(pending.expiresAt) <= Date.now()) {
    pending.status = "expired";
    if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_appointment_change", initial, pending)) return reply(PREVIEW_CHANGED);
    return reply("This appointment change preview expired. Prepare a fresh request; no appointment was changed.");
  }

  // A switch-off after the preview blocks the confirmation: no approval request is created.
  const switchedOffNow = await chatAbilityRefusal(ctx, { agentId: input.agentId, agentRole: input.agentRole, actionId: "chat:appointment_change", need: chatActionNeed("chat:appointment_change") });
  if (switchedOffNow) return reply(switchedOffNow);

  if (pending.operation === "reschedule") {
    const row = await withUser(ctx.user.id, async (db) => {
      const { rows } = await db.query<{ id: string; status: string; start_at: Date; end_at: Date; provider: string; version: number; last_event_at: Date | null; timezone: string; appointment_type_id: string | null; ghl_calendar_id: string | null }>(
        `select id, status, start_at, end_at, provider, version, last_event_at, timezone, appointment_type_id, ghl_calendar_id
           from appointment_refs where id = $1 and org_id = $2`,
        [pending.appointmentId, ctx.org.orgId],
      );
      return rows[0] ?? null;
    });
    if (!row || row.version !== pending.expected.version || new Date(row.start_at).toISOString() !== pending.expected.startAt || new Date(row.end_at).toISOString() !== pending.expected.endAt || row.status !== pending.expected.status || row.provider !== pending.expected.provider || (row.last_event_at ? new Date(row.last_event_at).toISOString() : null) !== pending.expected.lastEventAt) {
      pending.status = "expired";
      if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_appointment_change", initial, pending)) return reply(PREVIEW_CHANGED);
      return reply("This appointment changed after the preview. Prepare a fresh request; no appointment was changed.");
    }
    const calendarId = row.provider === "native" ? row.appointment_type_id : row.ghl_calendar_id;
    const replacementStartAt = pending.newStartAt;
    if (!calendarId || !replacementStartAt) return reply("The appointment calendar could not be verified. No change request was submitted.");
    let availability;
    try {
      availability = await getAvailability(ctx.org.orgId, {
        calendarId,
        from: new Date(Date.parse(replacementStartAt) - 60_000),
        to: new Date(Date.parse(replacementStartAt) + 60_000),
        timeZone: pending.timeZone,
        limit: 200,
      });
    } catch {
      return reply("I couldn't recheck the replacement time. No change request was submitted; check the calendar and prepare a fresh request.");
    }
    const durationMs = new Date(row.end_at).getTime() - new Date(row.start_at).getTime();
    if (!availability.ok || durationMs !== availability.slotMinutes * 60_000 || !availability.slots.some((slot) => new Date(slot.start).getTime() === Date.parse(replacementStartAt))) {
      pending.status = "expired";
      if (!await replaceAppointmentPreview(ctx, input, "pending_workforce_appointment_change", initial, pending)) return reply(PREVIEW_CHANGED);
      return reply("The replacement time is no longer available under the calendar's current rules. Prepare a fresh request; no appointment was changed.");
    }
  }

  const request = await withSystem(async (db) => {
    const { rows } = await db.query<{ pending_workforce_appointment_change: unknown }>(
      `select pending_workforce_appointment_change from chat_conversations
        where id = $1 and org_id = $2 and agent_instance_id = $3 and (growth_partner_id is not null or user_id = $4) and deleted_at is null for update`,
      [input.conversationId, ctx.org.orgId, input.agentId, ctx.user.id],
    );
    const current = parsePendingChatAppointmentChange(rows[0]?.pending_workforce_appointment_change);
    if (!current || current.proposalId !== input.expectedPreviewId || current.status !== "pending" ||
        current.requestedBy !== ctx.user.id || current.agentInstanceId !== input.agentId || current.operation !== pending.operation ||
        Date.parse(current.expiresAt) <= Date.now()) return { status: "changed" as const };
    const { rows: appointmentRows } = await db.query<{ contact_id: string | null; status: string; start_at: Date; end_at: Date; provider: string; version: number; last_event_at: Date | null }>(
      `select contact_id, status, start_at, end_at, provider, version, last_event_at from appointment_refs where id = $1 and org_id = $2 for update`,
      [current.appointmentId, ctx.org.orgId],
    );
    const live = appointmentRows[0];
    if (!live || live.contact_id !== current.expected.contactId || live.status !== current.expected.status || live.provider !== current.expected.provider || live.version !== current.expected.version
      || new Date(live.start_at).toISOString() !== current.expected.startAt || new Date(live.end_at).toISOString() !== current.expected.endAt
      || (live.last_event_at ? new Date(live.last_event_at).toISOString() : null) !== current.expected.lastEventAt
      || new Date(live.start_at).getTime() <= Date.now()) {
      current.status = "expired";
      await db.query("update chat_conversations set pending_workforce_appointment_change = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(current)]);
      return { status: "stale" as const };
    }
    const title = current.operation === "cancel"
      ? `Cancel ${current.contactName}'s appointment for ${formatSlot(current.expected.startAt, current.timeZone)}`
      : `Reschedule ${current.contactName}'s appointment to ${formatSlot(current.newStartAt as string, current.timeZone)}`;
    // What the appointment type lets customers do themselves, so the approver sees the policy the request is being made against.
    const policy = await customerChangePolicyNote(db, ctx.org.orgId, current.appointmentId);
    const confirmedThrough = input.agentRole === "growth_partner"
      ? "the permanent AI Growth Partner conversation"
      : `${workforceRoleShortName(input.agentRole)} chat`;
    const reason = `A team member explicitly confirmed this appointment change proposal in ${confirmedThrough}. The appointment is not changed until an owner or admin approves it. ${policy}`;
    const expectedEffect = current.operation === "cancel"
      ? `Cancel the appointment scheduled for ${formatSlot(current.expected.startAt, current.timeZone)} on its connected calendar. No customer message will be sent by iAcquire.`
      : `Move the appointment from ${formatSlot(current.expected.startAt, current.timeZone)} to ${formatSlot(current.newStartAt as string, current.timeZone)} on its connected calendar. The replacement time is checked again when approved. No customer message will be sent by iAcquire.`;
    const idempotencyKey = `appointment-change:${current.proposalId}`;
    let approvalId = await createApproval(db, {
      orgId: ctx.org.orgId,
      agentId: input.agentId,
      requestedBy: ctx.user.id,
      kind: "appointment_change",
      title,
      action: {
        version: 1,
        proposalId: current.proposalId,
        appointmentId: current.appointmentId,
        operation: current.operation,
        expected: current.expected,
        newStartAt: current.newStartAt,
      },
      targetType: "appointment",
      targetId: current.appointmentId,
      targetLabel: current.contactName,
      reason,
      expectedEffect,
      risk: "medium",
      expiresInHours: 48,
      idempotencyKey,
      actorKind: "user",
    });
    if (!approvalId) {
      const prior = await db.query<{ id: string }>("select id from approval_requests where org_id = $1 and idempotency_key = $2", [ctx.org.orgId, idempotencyKey]);
      approvalId = prior.rows[0]?.id ?? null;
    }
    if (!approvalId) return { status: "failed" as const };
    current.status = "accepted";
    current.approvalId = approvalId;
    current.acceptedAt = new Date().toISOString();
    await db.query("update chat_conversations set pending_workforce_appointment_change = $3::jsonb where id = $1 and org_id = $2", [input.conversationId, ctx.org.orgId, JSON.stringify(current)]);
    await notifyOrgRoles(db, ctx.org.orgId, ["owner", "admin"], {
      kind: "approval_requested", severity: "info", title,
      body: `${formatSlot(current.expected.startAt, current.timeZone)}${current.newStartAt ? ` → ${formatSlot(current.newStartAt, current.timeZone)}` : ""}`,
      link: "/approvals", dedupeKey: `appointment-change:${current.proposalId}`,
    });
    await recordAudit({
      orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", agentInstanceId: input.agentId,
      action: "workforce.chat_appointment_change_requested", targetType: "appointment", targetId: current.appointmentId,
      approvalId, result: "success", metadata: { operation: current.operation, from: current.expected.startAt, to: current.newStartAt },
    }, db);
    return { status: "created" as const, pending: current };
  });

  if (request.status === "changed") return reply("This appointment preview changed while I was confirming it. No change request was submitted; prepare a fresh preview.");
  if (request.status === "stale") return reply("This appointment changed before I could submit the approval request. No appointment was changed; prepare a fresh request.");
  if (request.status === "failed") return reply("I couldn't save the approval request. No appointment was changed; check Approvals before trying again.");
  return reply(appointmentChangeReplyText(request.pending), appointmentChangeEvidence(request.pending));
}

// ---------------------------------------------------------------------------
// Reads (row-level security restricts these to the signed-in user's own conversations)
// ---------------------------------------------------------------------------

/**
 * Retention cleanup used to run on every chat load: a trusted transaction plus two UPDATEs even
 * when the workspace has no retention setting. It is a housekeeping job, not part of reading the
 * conversation list, so remember when it last ran per workspace and keep it off the critical path
 * for the next ten minutes. A failure clears the timestamp so the next load retries.
 */
const RETENTION_CHECK_MS = 10 * 60 * 1000;
const retentionCheckedAt = new Map<string, number>();

async function applyRetentionIfDue(orgId: string): Promise<void> {
  const now = Date.now();
  if (now - (retentionCheckedAt.get(orgId) ?? 0) < RETENTION_CHECK_MS) return;
  retentionCheckedAt.set(orgId, now);
  try {
    await applyRetention(orgId);
  } catch (err) {
    retentionCheckedAt.delete(orgId);
    throw err;
  }
}

export async function listConversations(ctx: OrgContext, agentId: string, search?: string): Promise<ConversationSummary[]> {
  await applyRetentionIfDue(ctx.org.orgId);
  return withUser(ctx.user.id, async (db) => {
    const q = search?.trim().slice(0, 100);
    const { rows } = await db.query<ConversationSummary>(
      `select c.id, c.title, c.last_message_at, c.created_at from chat_conversations c
       where c.org_id = $1 and c.agent_instance_id = $2 and c.growth_partner_id is null and c.deleted_at is null
         and ($3::text is null or c.title ilike '%' || $3 || '%'
              or exists (select 1 from chat_messages m where m.conversation_id = c.id and m.content ilike '%' || $3 || '%'))
       order by coalesce(c.last_message_at, c.created_at) desc limit 100`,
      [ctx.org.orgId, agentId, q || null],
    );
    return rows;
  });
}

export async function getConversation(ctx: OrgContext, conversationId: string, before?: string) {
  return withUser(ctx.user.id, async (db) => {
    const { rows: conv } = await db.query<{ id: string; title: string; agent_instance_id: string }>(
      "select id, title, agent_instance_id from chat_conversations where id = $1 and org_id = $2 and growth_partner_id is null and deleted_at is null",
      [conversationId, ctx.org.orgId],
    );
    if (!conv[0]) return null;
    const { rows } = await db.query<Omit<ChatMessageRow, "evidence"> & { evidence: unknown }>(
      `select * from (
         select id, role, author_user_id, content, status, case when role = 'user' then null else run_id end as run_id,
                work_job_id, error_code, evidence, created_at from chat_messages
         where conversation_id = $1 and status <> 'superseded' and ($2::timestamptz is null or created_at < $2::timestamptz)
         order by created_at desc limit 60
       ) t order by created_at asc`,
      [conversationId, before ?? null],
    );
    // A marker is read strictly: a row from before the marker existed, or one that does not parse, has none and shows no chip.
    const messages: ChatMessageRow[] = rows.map((row) => ({ ...row, evidence: parseEvidenceMarker(row.evidence) }));
    return { conversation: conv[0], messages, hasMore: rows.length === 60 };
  });
}

export async function renameConversation(ctx: OrgContext, conversationId: string, title: string) {
  const clean = title.trim().replace(/\s+/g, " ").slice(0, 120);
  if (!clean) throw new AppError("invalid_input", "Give the conversation a name.");
  const res = await withUser(ctx.user.id, (db) =>
    db.query("update chat_conversations set title = $2 where id = $1 and org_id = $3 and growth_partner_id is null and deleted_at is null", [conversationId, clean, ctx.org.orgId]),
  );
  if (!res.rowCount) throw new AppError("not_found", "Conversation not found.");
}

export async function deleteConversation(ctx: OrgContext, conversationId: string) {
  const res = await withUser(ctx.user.id, (db) =>
    db.query("update chat_conversations set deleted_at = now() where id = $1 and org_id = $2 and growth_partner_id is null and deleted_at is null", [conversationId, ctx.org.orgId]),
  );
  if (!res.rowCount) throw new AppError("not_found", "Conversation not found.");
  // Message bodies are removed now; the conversation shell is kept only for referential integrity.
  forgetConversationChannels(conversationId, ctx);
  await withSystem(async (db) => {
    await db.query(
      "update chat_messages set content = '', status = case when status = 'streaming' then 'cancelled' else status end where conversation_id = $1 and org_id = $2",
      [conversationId, ctx.org.orgId],
    );
    await recordAudit(
      { orgId: ctx.org.orgId, actorUserId: ctx.user.id, actorKind: "user", action: "chat.conversation_deleted", targetType: "chat_conversation", targetId: conversationId, result: "success" },
      db,
    );
  });
}

/** Applies the workspace's conversation retention setting. */
export async function applyRetention(orgId: string) {
  await withSystem(async (db) => {
    const { rows } = await db.query<{ days: string | null }>(
      "select ai_preferences->>'chatRetentionDays' as days from company_profiles where org_id = $1",
      [orgId],
    );
    const days = Number(rows[0]?.days);
    if (!Number.isFinite(days) || days <= 0) return;
    await db.query(
      `update chat_messages set content = '' where org_id = $1 and content <> '' and conversation_id in (
         select id from chat_conversations where org_id = $1 and growth_partner_id is null
           and coalesce(last_message_at, created_at) < now() - make_interval(days => $2))`,
      [orgId, days],
    );
    await db.query(
      `update chat_conversations set deleted_at = now() where org_id = $1 and growth_partner_id is null and deleted_at is null
         and coalesce(last_message_at, created_at) < now() - make_interval(days => $2)`,
      [orgId, days],
    );
  });
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SendInput {
  agentRole: WorkforceRoleKey;
  conversationId?: string | null;
  content?: string;
  clientMessageId?: string;
  /** Exact assistant preview rendered when the sender began the confirmation or discard. */
  expectedPreviewId?: string | null;
  regenerateMessageId?: string;
  inferenceOnly?: boolean;
}

export interface SendResult {
  conversationId: string;
  userMessageId: string | null;
  assistantMessageId: string;
  /** Null when the employee accepted a research assignment as a durable job instead of a chat run. */
  runId: string | null;
  jobId?: string | null;
}

class PartnerChatUnavailable extends AppError {
  constructor(readonly reason: PartnerChatHold | "partner_changed") {
    super("agent_unavailable", friendlyChatFailure(reason, "growth_partner"));
  }
}

async function ensureAgentReady(ctx: OrgContext, role: WorkforceRoleKey) {
  if (role === "growth_partner" && ctx.org.kind !== "client") {
    throw new AppError("forbidden", "The AI Growth Partner is available in client workspaces.");
  }
  const agent = await withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<{
      id: string; org_id: string; display_name: string; status: AgentStatus; enabled: boolean; active_config_version_id: string | null;
      last_health_check_at: Date | null; last_health_ok: boolean | null; tool_inventory_contract: string | null;
      tool_inventory_digest: string | null; tool_inventory_verified_at: Date | null; tool_inventory_expires_at: Date | null;
      tool_inventory_tool_count: number | null; chat_hold: PartnerChatHold | null;
    }>(
      `select a.id, a.org_id, a.display_name, a.status, a.enabled, a.active_config_version_id, a.last_health_check_at, a.last_health_ok,
              a.tool_inventory_contract, a.tool_inventory_digest, a.tool_inventory_verified_at, a.tool_inventory_expires_at,
              a.tool_inventory_tool_count, ${PARTNER_CHAT_HOLD_SQL} as chat_hold
         from agent_instances a
         left join ai_growth_partners p on p.org_id = a.org_id and p.runtime_agent_instance_id = a.id
        where a.org_id = $1 and a.role_key = $2`,
      [ctx.org.orgId, role],
    );
    return rows[0];
  });
  if (!agent || agent.org_id !== ctx.org.orgId) throw new AppError("not_found", role === "growth_partner" ? "AI Growth Partner not found." : "Previous role profile not found.");
  if (role === "growth_partner" && agent.chat_hold) throw new PartnerChatUnavailable(agent.chat_hold);
  const roleName = workforceRoleShortName(role);
  if (!agent.enabled) throw new AppError("agent_unavailable", `${roleName} isn't enabled for your workspace.`);
  try {
    // Check non-refreshable run authorization first. A stale internal acknowledgement or identity
    // must not trigger a provider diagnostic as a side effect of an ineligible chat request.
    await assertAgentRunPreflight(agent.id, ctx.org.orgId, { allowMissingInventory: true });
  } catch (err) {
    if (err instanceof AgentRunNotReadyError) throw new AppError("agent_unavailable", err.message);
    throw err;
  }
  let status = agent.status;
  const healthStale = !agent.last_health_check_at || Date.now() - new Date(agent.last_health_check_at).getTime() > HEALTH_MAX_AGE_MS;
  const inventoryStale = !toolInventoryReady(agent);
  if (canChat(status) && (healthStale || inventoryStale)) {
    // Refresh the short-lived saved attestation before this request persists a message or run.
    // runHealthCheck compares against the saved digest and fails closed if runtime tools changed.
    const check = await runHealthCheck(agent.id, { userId: ctx.user.id, kind: "system" }, { skipSetupSync: true });
    status = check.status;
    if (!check.ok) throw new AppError("agent_unavailable", role === "growth_partner"
      ? "Your Partner needs a connection check. Ask your workspace admin for help. Your draft is still here."
      : check.detail);
  }
  if (!canChat(status)) {
    const msg = role === "growth_partner"
      ? status === "setup_required" || status === "provisioning"
        ? "Your AI Growth Partner is still being set up. You'll be notified when it's ready."
        : "Your AI Growth Partner is offline right now. Please try again shortly."
      : status === "setup_required" || status === "provisioning"
        ? `${roleName} is still being set up by the iAcquire team. You'll be notified when it's ready.`
        : `${roleName} is offline right now. Please try again shortly.`;
    throw new AppError("agent_unavailable", msg);
  }
  // The caller verifies fresh inventory immediately after this refresh. Avoid repeating
  // the same transaction twice in succession for every turn.
  return agent;
}

interface PreparedChatTurn {
  conversationId: string;
  userMessageId: string | null;
  userContent: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  sessionId: string;
}

async function createInferenceOnlyChatRun(
  ctx: OrgContext,
  agent: NonNullable<Awaited<ReturnType<typeof ensureAgentReady>>>,
  role: WorkforceRoleKey,
  prepared: PreparedChatTurn,
) {
  return withSystem(async (db) => {
    const runInstructions = await buildRunInstructions(db, ctx.org.orgId, agent.id);
    // The verification turn uses only the applied employee configuration and approved agency
    // knowledge. It deliberately omits dynamic Operations Manager task context and chat history.
    const conn = await loadConnection(db, agent.id);
    if (!conn || conn.orgKind !== "agency" || conn.roleKey !== role) {
      throw new AppError("agent_unavailable", "This internal employee connection could not be verified.");
    }
    const { rows: msg } = await db.query<{ id: string }>(
      "insert into chat_messages (conversation_id, org_id, role, content, status, evidence) values ($1, $2, 'assistant', '', 'streaming', $3::jsonb) returning id",
      // The restricted check hands the model no workspace records, so nothing was read for this reply.
      [prepared.conversationId, ctx.org.orgId, JSON.stringify(classifyModelTurn([], new Date().toISOString()))],
    );
    const idempotencyKey = `chat:${msg[0].id}`;
    const { rows: run } = await db.query<{ id: string }>(
      `insert into agent_runs (org_id, agent_instance_id, conversation_id, assistant_message_id, user_id, purpose,
         idempotency_key, status, config_version_id)
       values ($1, $2, $3, $4, $5, 'chat', $6, 'queued', $7) returning id`,
      [ctx.org.orgId, agent.id, prepared.conversationId, msg[0].id, ctx.user.id, idempotencyKey, runInstructions.versionId],
    );
    await db.query("update chat_messages set run_id = $2 where id = $1", [msg[0].id, run[0].id]);
    await db.query("update chat_conversations set last_message_at = now() where id = $1", [prepared.conversationId]);
    const usageEventId = await recordUsage(db, { orgId: ctx.org.orgId, userId: ctx.user.id, agentId: agent.id, kind: "agent_message" });
    return {
      usageEventId,
      assistantMessageId: msg[0].id,
      runId: run[0].id,
      instructions: runInstructions.instructions,
      conn,
      versionId: runInstructions.versionId,
      knowledgeEntryIds: runInstructions.knowledgeEntryIds,
      knowledgeDocumentIds: runInstructions.knowledgeDocumentIds,
      idempotencyKey,
    };
  });
}

/** Writes `workforce.employee_evidence_attached`: which run, reply and configuration version a workspace read was handed to. Never stops the chat, and holds no record content. */
async function recordEvidenceAttached(input: {
  orgId: string; userId: string; agentId: string; role: WorkforceRoleKey; runId: string; messageId: string; configVersionId: string | null;
  sections: ReadonlyArray<{ id: string; state: string }>;
}): Promise<void> {
  try {
    await recordAudit({
      orgId: input.orgId,
      actorUserId: input.userId,
      actorKind: "agent",
      agentInstanceId: input.agentId,
      action: "workforce.employee_evidence_attached",
      targetType: "agent_run",
      targetId: input.runId,
      result: "success",
      metadata: {
        role: input.role,
        messageId: input.messageId,
        configVersionId: input.configVersionId,
        sections: Object.fromEntries(input.sections.map((section) => [section.id, section.state])),
      },
    });
  } catch {
    // The read and the run already happened; a missing audit row must not stop the person's chat.
  }
}

/** What a person is told when asking again would have skipped a reviewed step. Fixed wording, no part of the question is echoed. */
const REGENERATE_REVIEWED_STEP_NOTICE = "That request is handled by a reviewed step. Send it again as a new message.";

/**
 * Whether the server, not the model, answers this question: the same list of guards a new message passes before any model is called. A reply to such a question was never a model
 * reply, and asking the model to answer it again would be a way around those guards.
 */
function isReviewedStepRequest(role: WorkforceRoleKey, content: string, displayName: string): boolean {
  return Boolean(
    isAutomationBuilderRequest(content)
      || (role === "growth_partner" && parseGrowthPartnerMemoryCommand(content).kind !== "none")
      || parseWorkforceChatOutboundControlIntent(role, content).kind !== "none"
      || workforceChatRefusal(role, content, displayName)
      || explicitlyAddressedWorkforceRole(role, content)
      || parseWorkforceChatCrmIntent(role, content).kind !== "none"
      || parseWorkforceChatTaskIntent(role, content, { now: new Date(), timeZone: "UTC" }).kind !== "none"
      || parseWorkforceChatCalendarCreateIntent(role, content).kind !== "none"
      || parseWorkforceChatAppointmentPolicyIntent(role, content).kind !== "none"
      || parseWorkforceChatBookingIntent(role, content).kind !== "none"
      || parseWorkforceChatAppointmentChangeIntent(role, content).kind !== "none"
      || parseWorkforceChatBusinessBrainIntent(role, content).kind !== "none"
      || parseWorkforceChatMessagingHoursIntent(role, content).kind !== "none"
      || parseWorkforceChatTargetingIntent(role, content).kind !== "none"
      || parseWorkforceChatGoalIntent(role, content).kind !== "none"
      || parseWorkforceChatPreferencesIntent(role, content).kind !== "none"
      || isScheduleConfirmation(content)
      || parseWorkforceChatScheduleIntent(role, content).kind !== "none"
      || parseNamedWorkforceHandoff(role, content)
      || ((role === "lead_hunter" || role === "growth_partner") && parseResearchAssignment(content))
      || parseWorkforceChatReadIntent(role, content, { now: new Date(), timeZone: "UTC" }).kind !== "none"
      || parseWorkforceChatAssignment(role, content),
  );
}

export async function sendChatMessage(ctx: OrgContext, input: SendInput): Promise<SendResult> {
  if (!ctx.can("agents.use")) throw new AppError("forbidden", "Your role can't use AI conversations in this workspace.");
  if (ctx.org.kind === "client" && input.agentRole !== "growth_partner") {
    // Once a tenant has its provisioned Partner identity, compatibility calls from retained-role
    // controls must use that one runtime and its permanent conversation. Tenants that have not
    // completed Partner provisioning yet keep their current role path until onboarding migrates
    // them; a missing Partner conversation after provisioning still fails closed below.
    const { rows } = await withSystem((db) => db.query<{ id: string }>(
      `select p.id
         from ai_growth_partners p
         join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id
        where p.org_id = $1 and a.role_key = 'growth_partner'
        limit 1`,
      [ctx.org.orgId],
    ));
    if (rows[0]) input = { ...input, agentRole: "growth_partner" };
  }
  const submittedContent = (input.content ?? "").trim();
  if (input.agentRole === "growth_partner" && !input.regenerateMessageId && submittedContent && redactSecrets(submittedContent) !== submittedContent) {
    throw new AppError("invalid_input", "This message looks like it contains a password, token, API key, or connection string. Remove it and resend; it was not saved or sent.");
  }
  const inferenceOnly = input.inferenceOnly === true;
  if (input.agentRole === "growth_partner" && inferenceOnly) {
    throw new AppError("forbidden", "Restricted employee inference is available to internal Super Admins only.");
  }
  if (inferenceOnly) {
    const config = env();
    if (!config.HERMES_INFERENCE_WORKER_ENABLED) throw new AppError("forbidden", "Restricted employee inference is not enabled.");
    if (ctx.org.kind !== "agency" || ctx.user.platformRole !== "agency_super_admin") {
      throw new AppError("forbidden", "Restricted employee inference is available to internal Super Admins only.");
    }
    if (input.regenerateMessageId || (input.content ?? "").trim() !== HERMES_INFERENCE_ONLY_CHAT_CANARY) {
      throw new AppError("invalid_input", "Restricted Chat accepts only the fixed no-tool verification message.");
    }
    if (input.conversationId) {
      throw new AppError("invalid_input", "Start a new empty chat before running the restricted Chat check.");
    }
  }
  const limit = await consumeRateLimit(inferenceOnly ? RATE_LIMITS.agentInferenceOnlyByUser : RATE_LIMITS.agentMessageByUser, ctx.user.id);
  if (!limit.allowed) throw new AppError("rate_limited", "You're sending messages quickly. Please wait a moment.", { retryAfterSeconds: limit.retryAfterSeconds });
  await assertWithinLimits(ctx.org.orgId, "agent_message");
  const agent = await ensureAgentReady(ctx, input.agentRole);
  try {
    // Recheck immediately before persisting the turn/run so stale state cannot be accepted based
    // only on the earlier health check or UI status.
    await assertAgentRunPreflight(agent.id, ctx.org.orgId, { requireFreshInventory: true });
  } catch (err) {
    if (err instanceof AgentRunNotReadyError) throw new AppError("agent_unavailable", err.message);
    throw err;
  }

  // Unified chat may use only the one verified tenant thread. It never falls through to the
  // legacy path that creates role-private conversations.
  const growthPartnerThread = input.agentRole === "growth_partner"
    ? await withUser(ctx.user.id, async (db) => (await db.query<{ partnerId: string; conversationId: string; chat_hold: PartnerChatHold | null }>(
      `select p.id as "partnerId", c.id as "conversationId", ${PARTNER_CHAT_HOLD_SQL} as chat_hold
       from ai_growth_partners p
       join chat_conversations c on c.growth_partner_id = p.id and c.org_id = p.org_id
       join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id
       where p.org_id = $1 and p.runtime_agent_instance_id = $2 and c.agent_instance_id = $2
         and a.role_key = 'growth_partner' and c.deleted_at is null
       limit 1`,
      [ctx.org.orgId, agent.id],
    )).rows[0] ?? null)
    : null;
  if (input.agentRole === "growth_partner" && !growthPartnerThread) {
    throw new AppError("agent_unavailable", "The permanent AI Growth Partner conversation is not connected to a verified profile yet.");
  }
  if (growthPartnerThread && input.conversationId && input.conversationId !== growthPartnerThread.conversationId) {
    throw new AppError("not_found", "Conversation not found.");
  }
  if (growthPartnerThread?.chat_hold) throw new PartnerChatUnavailable(growthPartnerThread.chat_hold);

  // 1. Persist the user's turn under row-level security.
  const prepared = await withUser(ctx.user.id, async (db) => {
    let conversationId = input.conversationId ?? growthPartnerThread?.conversationId ?? null;
    let userContent: string;
    let userMessageId: string | null = null;
    let questionId: string;
    let previousRunId: string | null = null;
    let anchorTime: Date | null = null;

    if (input.regenerateMessageId) {
      // Only a reply a model wrote (it has a run) can be asked again. A refusal, a preview, a saved schedule or a job acknowledgement was written by the server and has no run:
      // asking the model to answer that question again would skip the reviewed step that handled it the first time.
      const { rows } = await db.query<{ conversation_id: string; run_id: string }>(
        `select m.conversation_id, m.run_id from chat_messages m
         join chat_conversations c on c.id = m.conversation_id
         join agent_runs r on r.id = m.run_id and r.org_id = m.org_id and r.assistant_message_id = m.id
         where m.id = $1 and m.role = 'assistant' and m.run_id is not null and m.status in ('complete', 'failed', 'cancelled')
           and r.user_id = $5 and r.purpose = 'chat' and r.conversation_id = m.conversation_id
           and r.status not in ('queued', 'running')
           and coalesce(m.error_code, '') not in ('persistence_unconfirmed', 'tool_scope_violation')
           and m.org_id = $3 and c.agent_instance_id = $2 and c.growth_partner_id is not distinct from $4 and c.deleted_at is null`,
        [input.regenerateMessageId, agent.id, ctx.org.orgId, growthPartnerThread?.partnerId ?? null, ctx.user.id],
      );
      if (!rows[0] || (conversationId && rows[0].conversation_id !== conversationId)) {
        throw new AppError("not_found", "That response can't be regenerated. Refresh the conversation before trying again.");
      }
      conversationId = rows[0].conversation_id;
      previousRunId = rows[0].run_id;
      // Concurrent turns can be interleaved, even for one sender. Never infer a question from timestamps.
      const { rows: prev } = await db.query<{ id: string; content: string; created_at: Date }>(
        `select id, content, created_at from chat_messages where conversation_id = $1 and role = 'user'
         and run_id = $2 and author_user_id = $3 and org_id = $4 and status = 'complete' limit 2`,
        [conversationId, previousRunId, ctx.user.id, ctx.org.orgId],
      );
      if (prev.length !== 1 || !prev[0].content.trim()) {
        throw new AppError("conflict", "We couldn't verify the original question for this reply. Send your question as a new message.");
      }
      questionId = prev[0].id;
      userContent = prev[0].content;
      anchorTime = new Date(prev[0].created_at);
    } else {
      const content = (input.content ?? "").trim();
      if (!content) throw new AppError("invalid_input", "Type a message first.");
      if (content.length > MAX_MESSAGE) throw new AppError("invalid_input", `Messages can be up to ${MAX_MESSAGE.toLocaleString()} characters.`);
      userContent = content;
      if (conversationId) {
        const { rows } = await db.query<{ id: string }>(
          "select id from chat_conversations where id = $1 and agent_instance_id = $2 and org_id = $3 and growth_partner_id is not distinct from $4 and deleted_at is null",
          [conversationId, agent.id, ctx.org.orgId, growthPartnerThread?.partnerId ?? null],
        );
        if (!rows[0]) throw new AppError("not_found", "Conversation not found.");
      } else {
        if (input.agentRole === "growth_partner") {
          throw new AppError("agent_unavailable", "The permanent AI Growth Partner conversation is not connected to a verified profile yet.");
        }
        const title = content.replace(/\s+/g, " ").slice(0, 60) + (content.length > 60 ? "…" : "");
        const { rows } = await db.query<{ id: string }>(
          `insert into chat_conversations (org_id, agent_instance_id, user_id, title, hermes_session_id)
           values ($1, $2, $3, $4, $5) returning id`,
          [ctx.org.orgId, agent.id, ctx.user.id, title, `iaq-${crypto.randomUUID()}`],
        );
        conversationId = rows[0].id;
      }
      const clientMessageId = input.clientMessageId?.slice(0, 64) || crypto.randomUUID();
      // Recheck the binding and hold in the same statement as the insert. A hold
      // produces no eligible row. A repeated client ID produces a row with no ID.
      const { rows } = await db.query<{ id: string | null; created_at: Date }>(
        `with eligible as (
           select $1::uuid as conversation_id where $6::uuid is null or exists (
             select 1 from ai_growth_partners p
             join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = p.org_id
             join chat_conversations c on c.growth_partner_id = p.id and c.org_id = p.org_id and c.agent_instance_id = a.id
             where p.id = $6 and p.org_id = $2 and c.id = $1 and c.deleted_at is null
               and a.id = $7 and a.role_key = 'growth_partner' and (${PARTNER_CHAT_HOLD_SQL}) is null
           )
         ), inserted as (
           insert into chat_messages (conversation_id, org_id, role, content, client_message_id, author_user_id)
           select conversation_id, $2, 'user', $3, $4, $5 from eligible where true
           on conflict (conversation_id, client_message_id) do nothing returning id, created_at
         ) select inserted.id, inserted.created_at from eligible left join inserted on true`,
        [conversationId, ctx.org.orgId, content, clientMessageId, ctx.user.id, growthPartnerThread?.partnerId ?? null, agent.id],
      );
      if (!rows[0]) throw new PartnerChatUnavailable("partner_changed");
      if (!rows[0].id) {
        // The insert can have committed even if the browser never saw headers.
        // A collision alone does not prove that this member's exact draft was saved.
        if (growthPartnerThread && input.conversationId === conversationId && input.clientMessageId === clientMessageId) {
          const saved = await db.query<{ id: string }>(
            `select id from chat_messages where org_id = $1 and conversation_id = $2 and author_user_id = $3
               and client_message_id = $4 and role = 'user' and status = 'complete' and content = $5`,
            [ctx.org.orgId, conversationId, ctx.user.id, clientMessageId, content],
          );
          if (saved.rows[0]) throw new SavedQuestionConflict(conversationId, clientMessageId, saved.rows[0].id);
          throw new AppError("conflict", "This message ID is already in use. Check the saved conversation before trying again.");
        }
        throw new AppError("conflict", "This message was already sent.");
      }
      questionId = rows[0].id;
      userMessageId = questionId;
      anchorTime = new Date(rows[0].created_at);
    }

    const { rows: hist } = await db.query<{ role: "user" | "assistant"; content: string }>(
      `select role, content from (
         select role, content, created_at from chat_messages
         where conversation_id = $1 and status = 'complete' and role in ('user', 'assistant') and created_at < $2
         order by created_at desc limit $3
       ) t order by created_at asc`,
      [conversationId, anchorTime, HISTORY_TURNS],
    );
    const { rows: conv } = await db.query<{ hermes_session_id: string }>("select hermes_session_id from chat_conversations where id = $1", [conversationId]);
    return {
      conversationId: conversationId as string,
      userMessageId,
      questionId,
      previousRunId,
      userContent,
      // The commands stay in the visible transcript, but must not re-enter future model context.
      history: hist
        .filter((turn) => input.agentRole !== "growth_partner" || turn.role !== "user" || parseGrowthPartnerMemoryCommand(turn.content).kind === "none")
        .map((turn) => ({ role: turn.role, content: turn.content.slice(0, 4000) })),
      sessionId: conv[0].hermes_session_id,
    };
  });

  if (inferenceOnly) {
    const setup = await createInferenceOnlyChatRun(ctx, agent, input.agentRole, prepared);
    const abort = new AbortController();
    openChannel(setup.runId, ctx, abort);
    publish(setup.runId, {
      type: "ready",
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      assistantMessageId: setup.assistantMessageId,
      runId: setup.runId,
      evidence: classifyModelTurn([], new Date().toISOString()),
    });
    launchChatRun({
      runId: setup.runId,
      usageEventId: setup.usageEventId,
      orgId: ctx.org.orgId,
      agentId: agent.id,
      configVersionId: setup.versionId,
      agentRole: input.agentRole,
      userId: ctx.user.id,
      assistantMessageId: setup.assistantMessageId,
      conversationId: prepared.conversationId,
      conn: setup.conn,
      abort,
      inferenceOnly: true,
      knowledgeEntryIds: setup.knowledgeEntryIds,
      knowledgeDocumentIds: setup.knowledgeDocumentIds,
      request: {
        input: HERMES_INFERENCE_ONLY_CHAT_CANARY,
        instructions: setup.instructions,
        sessionId: prepared.sessionId,
        conversationHistory: [],
        idempotencyKey: setup.idempotencyKey,
        memoryScope: `iaq:${ctx.org.orgId}:${input.agentRole}`,
      },
    });
    return {
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      assistantMessageId: setup.assistantMessageId,
      runId: setup.runId,
    };
  }

  // Asking again re-runs the same deterministic guards a new message goes through. If one of them now owns this question (a refusal, a preview, a schedule, a job), the model is not
  // asked and the earlier reply is left as it was: the person sends the question as a new message so the reviewed step can handle it.
  if (input.regenerateMessageId && isReviewedStepRequest(input.agentRole, prepared.userContent, agent.display_name)) {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content: REGENERATE_REVIEWED_STEP_NOTICE,
      evidence: systemNoticeMarker(),
    });
    return { conversationId: prepared.conversationId, userMessageId: null, assistantMessageId, runId: null, jobId: null };
  }

  if (input.agentRole === "growth_partner" && !input.regenerateMessageId) {
    const memoryCommand = parseGrowthPartnerMemoryCommand(prepared.userContent);
    if (memoryCommand.kind !== "none") {
      let content: string;
      if (memoryCommand.kind === "clarify") {
        content = "To change saved Partner memory, use “Remember: [one note]” or “Forget: [the full saved note]”. Only a full saved note can be removed.";
      } else if (!ctx.can("agents.configure")) {
        content = "Your workspace role can use the AI Growth Partner but can't change its shared memory. No memory was saved or removed; ask an owner or admin.";
      } else {
        try {
          if (memoryCommand.kind === "remember") {
            const saved = await rememberGrowthPartnerMemoryFromChat(ctx, memoryCommand.content, prepared.userMessageId!);
            content = saved.duplicate
              ? "That note is already in the AI Growth Partner's workspace memory. You can review, correct or remove it on the AI Growth Partner page. This app-owned memory is separate from the connected runtime's memory."
              : "Saved that note to the AI Growth Partner's workspace memory. You can review, correct or remove it on the AI Growth Partner page. This app-owned memory is separate from the connected runtime's memory.";
          } else {
            const removed = await forgetGrowthPartnerMemoryFromChat(ctx, memoryCommand.content);
            content = removed.deleted
              ? "Removed the matching note from AI Growth Partner workspace memory. Its original message remains in the Permanent Conversation. Connected runtime memory is separate."
              : "No full saved note matched, so nothing was removed. Use “Forget:” followed by the complete saved note.";
          }
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          content = "I didn't change saved memory. " + error.message;
        }
      }
      const assistantMessageId = await persistChatAssistantMessage({
        orgId: ctx.org.orgId,
        userId: ctx.user.id,
        agentId: agent.id,
        conversationId: prepared.conversationId,
        content,
        evidence: systemNoticeMarker(),
      });
      return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
    }
  }

  // Guard clear external, out-of-role and unsupported write requests in application code. Do not
  // depend on an unenforced Hermes approval preference or let a generic run claim an action.
  if (!input.regenerateMessageId && isAutomationBuilderRequest(prepared.userContent)
    && parseWorkforceChatCalendarCreateIntent(input.agentRole, prepared.userContent).kind === "none") {
    let content: string;
    if (!ctx.can("workflows.view")) {
      content = "Building automations belongs in Automation Studio, but your workspace role can't open it. Ask an owner or admin for workflow access. No workflow was created and no email was sent.";
    } else if (ctx.org.kind !== "client") {
      content = "Native workflow building is handled in Automation Studio for client workspaces. This internal workspace doesn't have that builder. I haven't created or activated a workflow, and no email was sent.";
    } else if (!ctx.can("workflows.manage")) {
      content = "You can view Automation Studio, but your workspace role can't create or change workflows. Ask an owner or admin to prepare this automation. [Open Automation Studio](/automation-studio) to view workflows available to you. No workflow was created or activated, and no email was sent.";
    } else {
      const conversationLabel = input.agentRole === "growth_partner" ? "the AI Growth Partner conversation" : "this role profile chat";
      content = `Building automations belongs in the AI Automation Builder in Automation Studio. I won't create or activate a workflow from ${conversationLabel}. [Open Automation Studio](/automation-studio) to review access, build a draft and test it, then follow the normal approval process before activation. This doesn't block other supported work or schedule settings. No workflow was created or activated, and no email was sent.`;
    }
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content,
    });
    return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
  }

  const refusal = !input.regenerateMessageId && input.content
    ? workforceChatRefusal(input.agentRole, input.content, agent.display_name)
    : null;
  const namedOtherRole = (ctx.org.kind !== "client" || input.agentRole !== "growth_partner") && !input.regenerateMessageId
    ? explicitlyAddressedWorkforceRole(input.agentRole, prepared.userContent)
    : null;
  const calendarCreateIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatCalendarCreateIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (calendarCreateIntent.kind !== "none") {
    return handleChatCalendarCreateIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: calendarCreateIntent,
    });
  }
  const crmIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatCrmIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (crmIntent.kind !== "none") {
    if (crmIntent.kind === "create_opportunity") {
      return handleChatOpportunityCreateIntent(ctx, {
        agentId: agent.id,
        conversationId: prepared.conversationId,
        userMessageId: prepared.userMessageId,
        intent: crmIntent,
      });
    }
    if (crmIntent.kind === "move_opportunity") {
      return handleChatOpportunityMoveIntent(ctx, {
        agentId: agent.id,
        conversationId: prepared.conversationId,
        userMessageId: prepared.userMessageId,
        intent: crmIntent,
      });
    }
    return handleChatCrmIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: crmIntent,
    });
  }
  const taskIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatTaskIntent(input.agentRole, prepared.userContent, { now: new Date(), timeZone: ctx.org.timezone })
    : { kind: "none" as const };
  if (taskIntent.kind !== "none") {
    return handleChatTaskIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      expectedPreviewId: input.expectedPreviewId,
      intent: taskIntent,
    });
  }
  const appointmentPolicyIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatAppointmentPolicyIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (appointmentPolicyIntent.kind !== "none") {
    return handleChatAppointmentPolicyIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: appointmentPolicyIntent,
    });
  }
  const bookingIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatBookingIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (bookingIntent.kind !== "none") {
    return handleChatBookingIntent(ctx, {
      agentId: agent.id,
      agentRole: input.agentRole,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      expectedPreviewId: input.expectedPreviewId,
      intent: bookingIntent,
    });
  }
  const appointmentChangeIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatAppointmentChangeIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (appointmentChangeIntent.kind !== "none") {
    return handleChatAppointmentChangeIntent(ctx, {
      agentId: agent.id,
      agentRole: input.agentRole,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      expectedPreviewId: input.expectedPreviewId,
      intent: appointmentChangeIntent,
    });
  }
  const businessBrainIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatBusinessBrainIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (businessBrainIntent.kind !== "none" && !refusal) {
    return handleChatBusinessBrainIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: businessBrainIntent,
    });
  }
  const messagingHoursIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatMessagingHoursIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (messagingHoursIntent.kind !== "none" && !refusal) {
    return handleChatMessagingHoursIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: messagingHoursIntent,
    });
  }
  const targetingIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatTargetingIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (targetingIntent.kind !== "none") {
    return handleChatTargetingIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: targetingIntent,
    });
  }
  const goalIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatGoalIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (goalIntent.kind !== "none" && !refusal) {
    return handleChatGoalIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: goalIntent,
    });
  }
  const preferencesIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatPreferencesIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (preferencesIntent.kind !== "none" && !refusal) {
    return handleChatPreferencesIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: preferencesIntent,
    });
  }
  const outboundControlIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatOutboundControlIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (outboundControlIntent.kind !== "none" && !refusal) {
    return handleChatOutboundControlIntent(ctx, {
      agentId: agent.id,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      intent: outboundControlIntent,
    });
  }
  const scheduleConfirmation = !input.regenerateMessageId && !namedOtherRole ? isScheduleConfirmation(prepared.userContent) : null;
  const scheduleIntent = !input.regenerateMessageId && !namedOtherRole
    ? parseWorkforceChatScheduleIntent(input.agentRole, prepared.userContent)
    : { kind: "none" as const };
  if (scheduleConfirmation) {
    return handleChatScheduleAction(ctx, {
      agentId: agent.id,
      agentRole: input.agentRole,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      expectedPreviewId: input.expectedPreviewId,
      action: { kind: scheduleConfirmation },
    });
  }
  if ((scheduleIntent.kind === "proposal" || scheduleIntent.kind === "update_existing" || scheduleIntent.kind === "set_existing_enabled") && (!refusal || refusal.reason === "appointment_write")) {
    return handleChatScheduleAction(ctx, {
      agentId: agent.id,
      agentRole: input.agentRole,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      action: scheduleIntent,
    });
  }
  if (scheduleIntent.kind === "clarification" && !refusal) {
    return handleChatScheduleAction(ctx, {
      agentId: agent.id,
      agentRole: input.agentRole,
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      action: scheduleIntent,
    });
  }
  if (!refusal && scheduleIntent.kind === "none" && !input.regenerateMessageId && prepared.userMessageId) {
    const handoff = parseNamedWorkforceHandoff(input.agentRole, prepared.userContent);
    if (handoff) {
      const definition = capabilityDefinition(handoff.assignment.capability);
      if (!definition || !definition.allowedRoles.includes(handoff.targetRole)) {
        throw new AppError("forbidden", "That employee handoff is not available.");
      }
      if (![definition.requiredPermission, ...(definition.additionalPermissions ?? [])].every((permission) => ctx.can(permission))) {
        const assistantMessageId = await persistChatAssistantMessage({
          orgId: ctx.org.orgId,
          userId: ctx.user.id,
          agentId: agent.id,
          conversationId: prepared.conversationId,
          content: ctx.org.kind === "client"
            ? `Your workspace role does not have permission to start this ${definition.label.toLocaleLowerCase("en-US")} with the AI Growth Partner. No work job was created.`
            : `Your workspace role does not have permission to start this ${definition.label.toLocaleLowerCase("en-US")} with ${AGENT_BY_KEY[handoff.targetRole].shortName}. No handoff or work job was created.`,
        });
        return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
      }

      if (ctx.org.kind === "client" && input.agentRole === "growth_partner") {
        if (!definition.allowedRoles.includes("growth_partner")) {
          throw new AppError("forbidden", "The AI Growth Partner cannot perform that capability.");
        }
        const routed = await dispatchCapabilityJob(ctx, {
          agentRole: "growth_partner",
          capability: handoff.assignment.capability,
          title: handoff.assignment.title,
          input: {
            ...handoff.assignment.input,
            capabilityRoute: {
              requestedRole: handoff.targetRole,
              requestedByMessageId: prepared.userMessageId,
            },
          },
          idempotencyKey: `chat-capability-route:${prepared.userMessageId}`,
          conversationId: prepared.conversationId,
          deferKick: true,
        });
        const assistantMessageId = await persistChatAssistantMessage({
          orgId: ctx.org.orgId,
          userId: ctx.user.id,
          agentId: routed.agentId,
          conversationId: prepared.conversationId,
          content: `I’ve queued ${definition.label.toLocaleLowerCase("en-US")} in our permanent conversation. [Track it on the Work Board](/work?job=${encodeURIComponent(routed.jobId)}). The usual permissions and approval steps still apply.`,
          workJobId: routed.jobId,
        });
        kickWorkJob(routed.jobId);
        return {
          conversationId: prepared.conversationId,
          userMessageId: prepared.userMessageId,
          assistantMessageId,
          runId: null,
          jobId: routed.jobId,
        };
      }

      let created: Awaited<ReturnType<typeof createWorkforceChatHandoff>> | null = null;
      let unavailableMessage: string | null = null;
      try {
        created = await createWorkforceChatHandoff(ctx, {
          sourceRole: input.agentRole,
          sourceAgentId: agent.id,
          sourceConversationId: prepared.conversationId,
          sourceMessageId: prepared.userMessageId,
          targetRole: handoff.targetRole,
          assignment: handoff.assignment,
        });
      } catch (error) {
        if (error instanceof AppError && ["agent_unavailable", "not_found"].includes(error.code)) {
          unavailableMessage = `${AGENT_BY_KEY[handoff.targetRole].shortName} is not available for authorized work right now. No handoff or work job was created.`;
        } else {
          throw error;
        }
      }
      if (!created) {
        const assistantMessageId = await persistChatAssistantMessage({
          orgId: ctx.org.orgId,
          userId: ctx.user.id,
          agentId: agent.id,
          conversationId: prepared.conversationId,
          content: unavailableMessage ?? "I couldn't create that handoff. No work job was created.",
        });
        return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
      }

      const target = AGENT_BY_KEY[created.targetRole];
      const assistantMessageId = await persistChatAssistantMessage({
        orgId: ctx.org.orgId,
        userId: ctx.user.id,
        agentId: agent.id,
        conversationId: prepared.conversationId,
        content: `I've queued this supported work with ${target.shortName}. [Open ${target.shortName}'s chat](/chat/${target.slug}?c=${encodeURIComponent(created.targetConversationId)}) · [Track it on the Work Board](/work?job=${encodeURIComponent(created.jobId)}). ${target.shortName}'s own permissions and availability still apply.`,
        workJobId: created.jobId,
      });
      kickWorkJob(created.jobId);
      return {
        conversationId: prepared.conversationId,
        userMessageId: prepared.userMessageId,
        assistantMessageId,
        runId: null,
        jobId: created.jobId,
      };
    }
  }
  if (refusal) {
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content: refusal.message,
      refusal: { role: input.agentRole, reason: refusal.reason },
    });
    return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
  }

  if (namedOtherRole && !input.regenerateMessageId) {
    const target = AGENT_BY_KEY[namedOtherRole];
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content: `That request needs to go through ${target.shortName}'s employee chat so that employee-specific permissions and any schedule preview or confirmation apply. No handoff, schedule, or work job was created. [Open ${target.shortName}'s chat](/chat/${target.slug}).`,
    });
    return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
  }

  // 1b. A Growth Partner or legacy Lead Hunter research assignment becomes a durable job, not a generic chat answer.
  // The parser is deterministic and the job is created before any provider call. Missing details
  // produce a focused question; nothing is invented to make the request look complete.
  const research = (input.agentRole === "lead_hunter" || input.agentRole === "growth_partner") && !input.regenerateMessageId
    ? parseResearchAssignment(prepared.userContent)
    : null;
  if (research) {
    if (!ctx.can("leads.research")) {
      const assistantMessageId = await persistChatAssistantMessage({
        orgId: ctx.org.orgId,
        userId: ctx.user.id,
        agentId: agent.id,
        conversationId: prepared.conversationId,
        content: `Your workspace role does not have permission to start ${workforceRoleShortName(input.agentRole)} research. No research job was created.`,
      });
      return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
    }
    if (research.missing.length) {
      const clarificationId = await persistChatAssistantMessage({
        orgId: ctx.org.orgId,
        userId: ctx.user.id,
        agentId: agent.id,
        conversationId: prepared.conversationId,
        content: researchClarification(research),
      });
      return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId: clarificationId, runId: null, jobId: null };
    }

    const created = await createResearchRequest(
      ctx,
      { prompt: research.prompt, campaignType: research.campaignType },
      { conversationId: prepared.conversationId, deferKick: true, agentRole: input.agentRole },
    );
    const content = created.jobId
        ? `I've started a research job for up to ${research.quantity} ${research.target} in ${research.location}. I'll record each verified stage here, including what I could and could not confirm. You can leave this page and come back; the job runs independently of this tab.`
        : `I couldn't start the research job yet because I'm not connected for authorized work. The request is saved and can be run once the connection is restored.`;
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content,
      workJobId: created.jobId,
    });
    if (created.jobId) kickWorkJob(created.jobId);
    return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: created.jobId };
  }

  // Deterministic Growth Partner reads return persisted workspace facts in this same turn. This
  // stays ahead of the reviewed-job assignment parser so read questions never create a job.
  const readIntent = !input.regenerateMessageId && !namedOtherRole && !refusal
    ? parseWorkforceChatReadIntent(input.agentRole, prepared.userContent, { now: new Date(), timeZone: ctx.org.timezone })
    : { kind: "none" as const };
  if (readIntent.kind !== "none" && prepared.userMessageId) {
    const result = await runChatReadIntent(ctx, agent, readIntent);
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: agent.id,
      conversationId: prepared.conversationId,
      content: result.content,
      evidence: result.evidence,
    });
    return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
  }

  // Clear, read-only role requests use the reviewed native job handlers instead of asking a
  // language model to claim that it inspected business data. The created job is exact and the
  // worker kick below names only that job; it never enables or drains the shared queue.
  const assignment = !input.regenerateMessageId && input.content
    ? parseWorkforceChatAssignment(input.agentRole, input.content)
    : null;
  if (assignment) {
    const definition = capabilityDefinition(assignment.capability);
    if (!definition || !definition.allowedRoles.includes(input.agentRole)) {
      throw new AppError("forbidden", input.agentRole === "growth_partner" ? "The AI Growth Partner cannot run that review." : "This employee cannot run that review.");
    }
    if (![definition.requiredPermission, ...(definition.additionalPermissions ?? [])].every((permission) => ctx.can(permission))) {
      const assistantMessageId = await persistChatAssistantMessage({
        orgId: ctx.org.orgId,
        userId: ctx.user.id,
        agentId: agent.id,
        conversationId: prepared.conversationId,
        content: `Your workspace role does not have all required permissions for ${definition.label.toLowerCase()}. No work was created.`,
      });
      return { conversationId: prepared.conversationId, userMessageId: prepared.userMessageId, assistantMessageId, runId: null, jobId: null };
    }
    const dispatched = await dispatchCapabilityJob(ctx, {
      agentRole: input.agentRole,
      capability: assignment.capability,
      title: assignment.title,
      input: assignment.input,
      idempotencyKey: `chat-assignment:${prepared.userMessageId}`,
      conversationId: prepared.conversationId,
      deferKick: true,
    });
    const assistantMessageId = await persistChatAssistantMessage({
      orgId: ctx.org.orgId,
      userId: ctx.user.id,
      agentId: dispatched.agentId,
      conversationId: prepared.conversationId,
      content: assignment.acknowledgement,
      workJobId: dispatched.jobId,
    });
    kickWorkJob(dispatched.jobId);
    return {
      conversationId: prepared.conversationId,
      userMessageId: prepared.userMessageId,
      assistantMessageId,
      runId: null,
      jobId: dispatched.jobId,
    };
  }

  // 2. Create the assistant placeholder and run record (trusted server writes).
  type ChatSetupResult =
    | { blockedReason: "invalid_scope" | "unsupported_role" | "employee_gate" | "user_permission" | "configuration_changed" }
    | {
        blockedReason: null;
        assistantMessageId: string;
        runId: string;
        usageEventId: string | null;
        instructions: string;
        conn: HermesConnection;
        idempotencyKey: string;
        versionId: string | null;
        knowledgeEntryIds: string[];
        knowledgeDocumentIds: string[];
        promptFit: ClientPromptFitRecord | null;
      };

  // Read the facts this role needs as the signed-in person, outside the setup transaction (these are separate, row-level-security reads). The employee has no way to call
  // iAcquireOS itself, so every run is handed a verified snapshot instead of being left to guess. It never throws: a section that cannot be read says so.
  const workspaceEvidence = await prepareEmployeeEvidence(ctx, { agentId: agent.id, roleKey: input.agentRole });
  // The reply is a language model's. The marker lists only the areas that were really read for it, taken from the same object that built the snapshot the model was handed.
  const modelEvidence = classifyModelTurn(workspaceEvidence.evidence.sections, workspaceEvidence.evidence.generatedAt);

  const setup: ChatSetupResult = await withSystem(async (db) => {
    const runInstructions = await buildRunInstructions(db, ctx.org.orgId, agent.id, input.agentRole === "growth_partner" ? prepared.userContent : "");
    let instructions: string;
    let knowledgeEntryIds = runInstructions.knowledgeEntryIds;
    let knowledgeDocumentIds = runInstructions.knowledgeDocumentIds;
    let promptFit: ClientPromptFitRecord | null = null;
    if (runInstructions.clientParts) {
      // A client employee's message is held to the restricted path's budgets by priority: the snapshot's record samples are shortened first, then the knowledge, and the policy, the
      // employee's configuration and the person's own message never are. Nothing changes when it already fits.
      const fitted = fitClientChatInstructions(runInstructions.clientParts, workspaceEvidence, prepared.userContent);
      instructions = fitted.instructions;
      knowledgeEntryIds = fitted.knowledgeEntryIds;
      knowledgeDocumentIds = fitted.knowledgeDocumentIds;
      promptFit = fitRecord(fitted.fit);
    } else {
      instructions = insertEvidenceBlock(runInstructions.instructions, workspaceEvidence.block);
    }
    if (ctx.org.kind === "agency" && input.agentRole === "operations_manager") {
      const capabilityContext = await prepareInternalEmployeeContext(db, {
        orgId: ctx.org.orgId,
        agentId: agent.id,
        userId: ctx.user.id,
        roleKey: input.agentRole,
        configVersionId: runInstructions.versionId,
        instructions,
      });
      if (!capabilityContext.allowed) return { blockedReason: capabilityContext.reason };
      instructions = capabilityContext.instructions;
    }
    const conn = await loadConnection(db, agent.id);
    if (!conn) throw new AppError("agent_unavailable", input.agentRole === "growth_partner" ? "Your AI Growth Partner isn't connected yet." : "This employee isn't connected yet.");
    if (input.regenerateMessageId) {
      const original = await db.query(
        `update chat_messages set status = 'superseded'
         where id = $1 and conversation_id = $2 and run_id = $3 and status in ('complete', 'failed', 'cancelled')`,
        [input.regenerateMessageId, prepared.conversationId, prepared.previousRunId],
      );
      if (!original.rowCount) throw new AppError("conflict", "This response was already retried. Refresh the conversation.");
    }
    const { rows: msg } = await db.query<{ id: string }>(
      "insert into chat_messages (conversation_id, org_id, role, content, status, evidence) values ($1, $2, 'assistant', '', 'streaming', $3::jsonb) returning id",
      [prepared.conversationId, ctx.org.orgId, JSON.stringify(modelEvidence)],
    );
    const idempotencyKey = `chat:${msg[0].id}`;
    const { rows: run } = await db.query<{ id: string }>(
      `insert into agent_runs (org_id, agent_instance_id, conversation_id, assistant_message_id, user_id, purpose,
         idempotency_key, status, config_version_id)
       values ($1, $2, $3, $4, $5, 'chat', $6, 'queued', $7) returning id`,
      [ctx.org.orgId, agent.id, prepared.conversationId, msg[0].id, ctx.user.id, idempotencyKey, runInstructions.versionId],
    );
    // Keep the question and its current model reply on the same run. A retry transfers that
    // link atomically, while every superseded assistant row retains its own historical run.
    const linked = await db.query(
      `update chat_messages set run_id = $2 where conversation_id = $3 and org_id = $4
       and (id = $1 or (id = $5 and role = 'user' and author_user_id = $6 and run_id is not distinct from $7))`,
      [msg[0].id, run[0].id, prepared.conversationId, ctx.org.orgId, prepared.questionId, ctx.user.id, prepared.previousRunId],
    );
    if (linked.rowCount !== 2) throw new AppError("conflict", "The conversation changed. Refresh before sending again.");
    await db.query("update chat_conversations set last_message_at = now() where id = $1", [prepared.conversationId]);
    // A client Partner checks per-reply tool isolation before reserving a message.
    const usageEventId = input.agentRole === "growth_partner" && conn.orgKind === "client" ? null
      : await recordUsage(db, { orgId: ctx.org.orgId, userId: ctx.user.id, agentId: agent.id, kind: "agent_message" });
    return {
      blockedReason: null,
      usageEventId,
      assistantMessageId: msg[0].id,
      runId: run[0].id,
      instructions,
      conn,
      idempotencyKey,
      versionId: runInstructions.versionId,
      knowledgeEntryIds,
      knowledgeDocumentIds,
      promptFit,
    };
  });
  if (setup.blockedReason) {
    const isUserPermission = setup.blockedReason === "user_permission";
    throw new AppError(
      isUserPermission ? "forbidden" : "agent_unavailable",
      isUserPermission
        ? "Your agency role doesn't have access to all internal tasks, approvals, and workforce activity needed for this chat."
        : "The internal Operations Manager's approved configuration could not be verified. No run was started.",
    );
  }

  // When a client's message had to be shortened to fit the restricted path's budgets, say so in the audit trail: which parts and by how much (sizes only, never text), so a reply that
  // lacks a detail can be explained. A message that fit leaves no row.
  if (setup.promptFit && (setup.promptFit.shortened.length > 0 || !setup.promptFit.fits)) {
    try {
      await recordAudit({
        orgId: ctx.org.orgId,
        actorUserId: ctx.user.id,
        actorKind: "system",
        agentInstanceId: agent.id,
        action: "workforce.client_prompt_fitted",
        targetType: "agent_run",
        targetId: setup.runId,
        result: setup.promptFit.fits ? "success" : "failure",
        metadata: { role: input.agentRole, fits: setup.promptFit.fits, chars: setup.promptFit.chars, bytes: setup.promptFit.bytes, shortened: setup.promptFit.shortened },
      });
    } catch {
      // The audit row explains a reply; losing it must not stop the person's chat.
    }
  }

  // The read happened before this run existed, so its own audit row (workforce.employee_evidence_read) names only the workspace. This second row ties that read to the run, the reply
  // and the configuration version it was handed to, with the same area names and states and nothing else.
  await recordEvidenceAttached({
    orgId: ctx.org.orgId,
    userId: ctx.user.id,
    agentId: agent.id,
    role: input.agentRole,
    runId: setup.runId,
    messageId: setup.assistantMessageId,
    configVersionId: setup.versionId,
    sections: workspaceEvidence.evidence.sections,
  });

  const abort = new AbortController();
  openChannel(setup.runId, ctx, abort);
  publish(setup.runId, {
    type: "ready",
    conversationId: prepared.conversationId,
    userMessageId: prepared.userMessageId,
    assistantMessageId: setup.assistantMessageId,
    runId: setup.runId,
    evidence: modelEvidence,
  });

  // 3. Start the Hermes run and consume it in the background.
  launchChatRun({
    runId: setup.runId,
    usageEventId: setup.usageEventId,
    orgId: ctx.org.orgId,
    agentId: agent.id,
    configVersionId: setup.versionId,
    agentRole: input.agentRole,
    userId: ctx.user.id,
    assistantMessageId: setup.assistantMessageId,
    conversationId: prepared.conversationId,
    conn: setup.conn,
    abort,
    knowledgeEntryIds: setup.knowledgeEntryIds,
    knowledgeDocumentIds: setup.knowledgeDocumentIds,
    request: {
      input: prepared.userContent,
      instructions: setup.instructions,
      sessionId: prepared.sessionId,
      conversationHistory: prepared.history,
      idempotencyKey: setup.idempotencyKey,
      memoryScope: `iaq:${ctx.org.orgId}:${input.agentRole}`,
    },
  });

  return {
    conversationId: prepared.conversationId,
    userMessageId: prepared.userMessageId,
    assistantMessageId: setup.assistantMessageId,
    runId: setup.runId,
  };
}

interface ExecuteRunInput {
  runId: string;
  usageEventId: string | null;
  orgId: string;
  agentId: string;
  configVersionId: string | null;
  agentRole: WorkforceRoleKey;
  userId: string;
  assistantMessageId: string;
  conversationId: string;
  conn: HermesConnection;
  abort: AbortController;
  inferenceOnly?: boolean;
  /** Sources that were actually included in the instructions. Recorded only after the provider accepts the run. */
  knowledgeEntryIds?: string[];
  knowledgeDocumentIds?: string[];
  request: StartRunInput;
}

const FRIENDLY_FAILURE: Record<string, string> = {
  start_failed: "The employee couldn't start working on this. Please try again.",
  inference_only_unavailable: "The restricted DeepSeek Chat check couldn't finish. No tools or business actions were run.",
  connection_lost: "The connection to the previous role profile dropped before it finished.",
  timeout: "This took longer than expected, so it was stopped.",
  run_failed: "The previous role profile couldn't finish this request.",
  interrupted: "The AI service restarted while answering. Please try again.",
  stream_ended: "The response ended unexpectedly.",
  empty_response: "The response ended without an answer. Please try again.",
  persistence_unconfirmed: "We couldn't confirm the saved reply. Refresh the conversation before trying again.",
  tool_scope_violation: "The response stopped because it requested an unavailable tool. Contact support to check the connection.",
};

export function friendlyChatFailure(errorCode: string, agentRole: WorkforceRoleKey): string {
  if (agentRole === "growth_partner") {
    const partnerFailure: Record<string, string> = {
      partner_paused: "Your AI Growth Partner is paused. You can still review saved messages.",
      partner_migration: "Review previous profiles in the Control Center before asking your Partner a new question.",
      partner_changed: "Your Partner connection changed. Review setup before trying again.",
      partner_connection_required: "Your question is saved. Check the Partner connection before retrying.",
      partner_connection_unverified: "We couldn't verify your Partner connection. Your question is saved. Try again in a moment.",
      usage_limit: "Your workspace has reached its AI usage limit. Ask your workspace admin about capacity.",
      start_failed: "Your AI Growth Partner couldn't start working on this. Please try again.",
      connection_lost: "The connection to your AI Growth Partner dropped before it finished.",
      run_failed: "Your AI Growth Partner couldn't finish this request.",
    };
    return partnerFailure[errorCode] ?? FRIENDLY_FAILURE[errorCode] ?? FRIENDLY_FAILURE.run_failed;
  }
  return FRIENDLY_FAILURE[errorCode] ?? FRIENDLY_FAILURE.run_failed;
}

export function approvalRequestedBody(agentRole: WorkforceRoleKey): string {
  return agentRole === "growth_partner" ? "Your AI Growth Partner is waiting for your approval." : "A previous role profile is waiting for approval.";
}

async function safeDb<T>(fn: (db: Queryable) => Promise<T>): Promise<T | undefined> {
  try {
    return await withSystem(fn);
  } catch (err) {
    if (process.env.NODE_ENV !== "test") logSafeServerDiagnostic("chat persistence error", err, "chat.persist");
  }
}

/** Start now for streaming. Keep that same promise alive if the browser leaves before the reply is saved. */
function launchChatRun(r: ExecuteRunInput) {
  const completion = executeRun(r).catch((error) => {
    logSafeServerDiagnostic("chat run failed", error, "chat.run");
    publish(r.runId, { type: "error", code: "persistence_unconfirmed", message: FRIENDLY_FAILURE.persistence_unconfirmed, retryable: false });
  });
  try {
    after(() => completion);
  } catch (error) {
    // Tests and standalone scripts have no Next request lifecycle. Never dispatch a second run.
    if (process.env.NODE_ENV === "production") logSafeServerDiagnostic("chat lifetime registration failed", error, "chat.after");
  }
}

function transientReadFailure(error: unknown) {
  return error instanceof HermesError && ["unreachable", "timeout", "upstream"].includes(error.kind);
}

async function* chatEvents(r: ExecuteRunInput, runId: string, canPoll: boolean) {
  try {
    yield* streamRunEvents(r.conn, runId, r.abort.signal);
  } catch (error) {
    // An interrupted transport may fall back to the authenticated status endpoint for this run.
    // Credential, identity and contract failures must never be treated as a dropped connection.
    if (!canPoll || r.abort.signal.aborted || !transientReadFailure(error)) throw error;
  }
}

export async function executeRun(r: ExecuteRunInput): Promise<void> {
  const timeout = setTimeout(() => r.abort.abort(new Error("timeout")), env().HERMES_RUN_TIMEOUT_MS);
  const growthPartnerRun = r.agentRole === "growth_partner" && r.conn.orgKind === "client";
  let usageEventId = r.usageEventId;
  let scopeRefused = false;
  let warnOnAcceptance: Awaited<ReturnType<typeof reserveUsage>>["warn"];
  let content = "";
  let lastPersist = Date.now();
  let hermesRunId: string | null = null;
  const openTools: Array<{ id: string; tool: string; callId?: string; started: number }> = [];

  const finish = async (
    status: "completed" | "failed" | "cancelled" | "timeout" | "interrupted",
    opts: { content?: string; errorCode?: string; usage?: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null },
  ) => {
    const modelText = (opts.content ?? content).slice(0, MAX_REPLY);
    if (status === "completed" && !modelText.trim()) {
      status = "failed";
      opts = { ...opts, errorCode: "empty_response" };
    }
    // A client's employee cannot book, send or change anything, so a finished reply that says it did is wrong. Its words are kept; a plain line says nothing was done, and the
    // kinds of action it claimed (never the sentence) are recorded. The agency's own employees are left to their real tools and approvals.
    let correctedMarker = undefined as EvidenceMarker | undefined;
    const claimed = status === "completed" && !r.inferenceOnly && r.conn.orgKind === "client" ? findUnbackedActionClaims(modelText) : [];
    const finalContent = claimed.length ? withActionClaimCorrection(modelText.slice(0, MAX_REPLY - ACTION_CLAIM_CORRECTION.length - 2)) : modelText;
    const messageStatus = status === "completed" ? "complete" : status === "cancelled" ? "cancelled" : "failed";
    const saved = await safeDb(async (db) => {
      // A Stop request may have landed on a different server while the provider was answering.
      // Claim the terminal transition first so a late response cannot undo that decision.
      const updated = await db.query(
        `update agent_runs set status = $2, finished_at = now(), error_code = $3, error_message = $4,
           input_tokens = $5, output_tokens = $6, total_tokens = $7
         where id = $1 and org_id = $8 and assistant_message_id = $9 and status in ('queued', 'running')`,
        [
          r.runId, status, opts.errorCode ?? null, opts.errorCode ? friendlyChatFailure(opts.errorCode, r.agentRole) : null,
          opts.usage?.inputTokens ?? null, opts.usage?.outputTokens ?? null, opts.usage?.totalTokens ?? null, r.orgId, r.assistantMessageId,
        ],
      );
      // A definitive refusal never consumed a model turn, even if Stop already won
      // on this or another server. Keep the cancellation and settle the reservation.
      let failureRecorded = false;
      if (scopeRefused && !hermesRunId) {
        // An old turn must not take a freshly checked or reconnected profile offline.
        await db.query(
          `update agent_instances a set status = 'offline', last_health_ok = false, last_health_check_at = now(),
             last_health_detail = 'The gateway did not allow a tool-free Partner reply. Verify no-tools support and check the connection again.'
           from agent_runs r where r.id = $1 and r.org_id = $2 and a.id = $3 and a.org_id = r.org_id
             and r.agent_instance_id = a.id and a.role_key = 'growth_partner' and a.enabled
             and a.status = any($8::text[]) and a.last_health_check_at <= r.started_at
             and a.active_config_version_id = r.config_version_id and a.credential_id = $4
             and a.hermes_base_url = $5 and a.hermes_profile is not distinct from $6
             and a.tool_inventory_digest = $7`,
          [r.runId, r.orgId, r.agentId, r.conn.credentialId, r.conn.baseUrl, r.conn.profile, r.conn.expectedToolInventoryDigest, [...RUNTIME_ONLINE_STATUSES]],
        );
        if (usageEventId) {
          // A different gateway replica may decline an otherwise valid reservation at POST.
          const converted = await db.query(
            `update usage_events set kind = 'agent_run_failed'
             where id = $1 and org_id = $2 and agent_instance_id = $3 and user_id = $4 and kind = 'agent_message'
               and input_tokens is null and output_tokens is null`,
            [usageEventId, r.orgId, r.agentId, r.userId],
          );
          failureRecorded = converted.rowCount > 0;
        }
      }
      if (!updated.rowCount) {
        const { rows } = await db.query<{ status: string }>("select status from agent_runs where id = $1 and org_id = $2", [r.runId, r.orgId]);
        return rows[0]?.status === "cancelled" ? "cancelled" : "interrupted";
      }
      const message = await db.query(
        `update chat_messages m set content = $2, status = $3, error_code = $4
         where m.id = $1 and m.org_id = $5 and m.run_id = $6 and m.status = 'streaming'
           and exists (select 1 from chat_conversations c where c.id = m.conversation_id and c.deleted_at is null)`,
        [r.assistantMessageId, finalContent, messageStatus, opts.errorCode ?? null, r.orgId, r.runId],
      );
      if (!message.rowCount) return "interrupted";
      if (claimed.length) {
        // The marker was stored with the placeholder row and the application role cannot change it; this is the server's own connection.
        const { rows: stored } = await db.query<{ evidence: unknown }>("select evidence from chat_messages where id = $1 and org_id = $2", [r.assistantMessageId, r.orgId]);
        const current = parseEvidenceMarker(stored[0]?.evidence);
        const base = current?.class === "model_response" ? current : classifyModelTurn([], new Date().toISOString());
        await db.query("update chat_messages set evidence = $3::jsonb where id = $1 and org_id = $2", [
          r.assistantMessageId,
          r.orgId,
          JSON.stringify({ ...base, claims: "unbacked_action_claim" } satisfies EvidenceMarker),
        ]);
        correctedMarker = { ...base, claims: "unbacked_action_claim" };
        await recordAudit({
          orgId: r.orgId,
          actorUserId: r.userId,
          actorKind: "agent",
          agentInstanceId: r.agentId,
          action: "workforce.chat_unbacked_claim",
          targetType: "agent_run",
          targetId: r.runId,
          result: "denied",
          metadata: { role: r.agentRole, messageId: r.assistantMessageId, categories: claimed },
        }, db);
      }
      await db.query("update tool_executions set status = 'failed', finished_at = now() where run_id = $1 and status = 'started'", [r.runId]);
      await db.query("update chat_conversations set last_message_at = now() where id = $1", [r.conversationId]);
      if (opts.usage && (opts.usage.inputTokens || opts.usage.outputTokens)) {
        // Concurrent turns can finish in any order. Update only the usage event created with this run.
        await db.query(
          `update usage_events set input_tokens = $2, output_tokens = $3
           where id = $1 and org_id = $4 and agent_instance_id = $5 and user_id = $6 and kind = 'agent_message'`,
          [usageEventId, opts.usage.inputTokens, opts.usage.outputTokens, r.orgId, r.agentId, r.userId],
        );
      }
      if (!failureRecorded && status !== "completed" && status !== "cancelled") {
        await recordUsage(db, { orgId: r.orgId, userId: r.userId, agentId: r.agentId, kind: "agent_run_failed" });
      }
      return "saved";
    });
    if (saved === "cancelled") {
      publish(r.runId, { type: "cancelled", content: "" });
      return;
    }
    if (saved !== "saved") {
      const code = saved === "interrupted" ? "interrupted" : "persistence_unconfirmed";
      publish(r.runId, { type: "error", code, message: FRIENDLY_FAILURE[code], retryable: false });
      return;
    }
    if (status === "completed") publish(r.runId, { type: "done", content: finalContent, ...(correctedMarker ? { evidence: correctedMarker } : {}) });
    else if (status === "cancelled") publish(r.runId, { type: "cancelled", content: finalContent });
    else
      publish(r.runId, {
        type: "error",
        code: opts.errorCode ?? "run_failed",
        message: friendlyChatFailure(opts.errorCode ?? "run_failed", r.agentRole),
        retryable: opts.errorCode !== "tool_scope_violation" && opts.errorCode !== "persistence_unconfirmed",
      });
  };

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      if (r.abort.signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        r.abort.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      r.abort.signal.addEventListener("abort", done, { once: true });
    });

  if (r.inferenceOnly) {
    try {
      const running = await withSystem((db) => db.query(
        "update agent_runs set status = 'running' where id = $1 and org_id = $2 and status = 'queued'",
        [r.runId, r.orgId],
      ));
      if (!running.rowCount) {
        await finish("cancelled", {});
        return;
      }
      r.abort.signal.throwIfAborted();
      if (!isAgentRoleKey(r.agentRole)) throw new Error("Restricted inference requires a legacy internal employee role.");
      if (typeof r.request.instructions !== "string" || !r.request.instructions.trim()) {
        throw new Error("Restricted inference instructions are unavailable.");
      }
      const result = await requestInferenceOnly(r.conn, {
        actorId: r.userId,
        role: r.agentRole,
        instructions: r.request.instructions,
        input: HERMES_INFERENCE_ONLY_CHAT_CANARY,
        history: [],
        signal: r.abort.signal,
      });
      content = result.content;
      if (r.abort.signal.aborted) {
        const reason = String((r.abort.signal.reason as Error | undefined)?.message ?? "");
        await finish(reason === "timeout" ? "timeout" : "cancelled", reason === "timeout" ? { errorCode: "timeout" } : {});
        return;
      }
      publish(r.runId, { type: "delta", text: content });
      await safeDb(async (db) => {
        if (r.knowledgeEntryIds?.length || r.knowledgeDocumentIds?.length) {
          await markEmployeeKnowledgeUsed(db, r.orgId, r.agentId, r.knowledgeEntryIds ?? [], r.knowledgeDocumentIds ?? []);
        }
      });
      await recordAudit({
        orgId: r.orgId,
        actorUserId: r.userId,
        actorKind: "user",
        agentInstanceId: r.agentId,
        action: "hermes.inference_only_chat",
        targetType: "agent_run",
        targetId: r.runId,
        result: "success",
        metadata: {
          role: r.agentRole,
          profile: r.conn.profile,
          provider: result.provider,
          model: result.model,
          usageUnit: "tokens",
          actualUsage: {
            input: result.usage.inputTokens,
            output: result.usage.outputTokens,
            total: result.usage.totalTokens,
          },
          toolSchemas: 0,
          toolCalls: 0,
        },
      });
      await finish("completed", { content, usage: result.usage });
      return;
    } catch {
      const reason = r.abort.signal.aborted ? String((r.abort.signal.reason as Error | undefined)?.message ?? "") : "";
      if (reason === "stopped_by_user" || reason === "timeout") {
        await finish(reason === "timeout" ? "timeout" : "cancelled", reason === "timeout" ? { errorCode: "timeout" } : {});
        return;
      }
      await recordAudit({
        orgId: r.orgId,
        actorUserId: r.userId,
        actorKind: "user",
        agentInstanceId: r.agentId,
        action: "hermes.inference_only_chat",
        targetType: "agent_run",
        targetId: r.runId,
        result: "failure",
        metadata: { role: r.agentRole, provider: "deepseek", error: "inference_only_unavailable", toolSchemas: 0, toolCalls: 0 },
      }).catch(() => undefined);
      await finish("failed", { errorCode: "inference_only_unavailable" });
      return;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Read the accepted run only. A dropped connection never triggers a second paid submission.
  const pollUntilComplete = async (runId: string) => {
    publish(r.runId, { type: "activity", label: "Waiting for the complete response…" });
    let transientFailures = 0;
    for (;;) {
      r.abort.signal.throwIfAborted();
      let status;
      try {
        status = await getRunStatus(r.conn, runId, r.abort.signal);
        transientFailures = 0;
      } catch (error) {
        if (r.abort.signal.aborted || !transientReadFailure(error) || ++transientFailures > 2) throw error;
        await wait(500 * transientFailures);
        continue;
      }
      r.abort.signal.throwIfAborted();
      if (status.status === "completed") {
        await finish("completed", { content: status.output ?? "", usage: status.usage });
        return;
      }
      if (status.status === "failed") {
        await finish("failed", { content: status.output ?? "", errorCode: "run_failed", usage: status.usage });
        return;
      }
      if (status.status === "cancelled") {
        await finish("cancelled", {});
        return;
      }
      if (status.status === "interrupted" || status.status === "unknown") {
        await finish("interrupted", { errorCode: "interrupted" });
        return;
      }
      await wait(1000);
    }
  };

  try {
    let startedRunId = "";
    try {
      r.abort.signal.throwIfAborted();
      const request: StartRunInput = growthPartnerRun ? {
        input: redactSecrets(r.request.input),
        instructions: r.request.instructions,
        conversationHistory: r.request.conversationHistory?.map((turn) => ({ ...turn, content: redactSecrets(turn.content) })),
        idempotencyKey: r.request.idempotencyKey,
      } : r.request;
      const started = await startAgentRun(r.agentId, r.orgId, r.conn, request, {
        expectedConfigVersionId: r.configVersionId,
        ...(growthPartnerRun ? { toolScope: "no_tools" as const } : {}),
        assertStillQueued: async () => {
          r.abort.signal.throwIfAborted();
          // A different instance may have handled Stop while this instance was verifying the profile.
          const checkQueue = async (db: Queryable) => {
            if (growthPartnerRun) {
              // Serialize final reservations for this Partner. No provider I/O while holding the lock.
              const current = await db.query(
                `select id from agent_instances where id = $1 and org_id = $2 and role_key = 'growth_partner'
                   and credential_id = $3 and active_config_version_id = $4 and tool_inventory_digest = $5
                   and hermes_base_url = $6 and hermes_profile is not distinct from $7
                   and enabled and status = any($8::text[]) and last_health_ok is true for no key update`,
                [r.agentId, r.orgId, r.conn.credentialId, r.configVersionId, r.conn.expectedToolInventoryDigest, r.conn.baseUrl, r.conn.profile, [...RUNTIME_ONLINE_STATUSES]],
              );
              if (!current.rows.length) throw new PartnerChatUnavailable("partner_changed");
            }
            const queued = await db.query<{ linked: boolean; chat_hold: PartnerChatHold | null }>(
              `select a.id is not null as linked, ${PARTNER_CHAT_HOLD_SQL} as chat_hold
               from agent_runs r join chat_conversations c on c.id = r.conversation_id and c.org_id = r.org_id
               left join ai_growth_partners p on p.id = c.growth_partner_id and p.org_id = r.org_id and p.runtime_agent_instance_id = r.agent_instance_id
               left join agent_instances a on a.id = p.runtime_agent_instance_id and a.org_id = r.org_id
                 and a.id = c.agent_instance_id and a.role_key = 'growth_partner'
               where r.id = $1 and r.org_id = $2 and r.status = 'queued' and c.deleted_at is null
               ${growthPartnerRun ? "for update of r" : ""}`,
              [r.runId, r.orgId],
            );
            if (!queued.rows.length) r.abort.abort(new Error("stopped_by_user"));
            r.abort.signal.throwIfAborted();
            if (!growthPartnerRun) return;
            if (!queued.rows[0].linked) throw new PartnerChatUnavailable("partner_changed");
            if (queued.rows[0].chat_hold) throw new PartnerChatUnavailable(queued.rows[0].chat_hold);
            await assertWithinLimits(r.orgId, "agent_message", db);
            const reserved = await reserveUsage(db, { orgId: r.orgId, userId: r.userId, agentId: r.agentId, kind: "agent_message" });
            r.abort.signal.throwIfAborted();
            return reserved;
          };
          const reserved = await (growthPartnerRun ? withSystem(checkQueue) : readSystem(checkQueue));
          if (reserved) {
            usageEventId = reserved.id;
            warnOnAcceptance = reserved.warn;
          }
        },
      });
      startedRunId = started.runId;
      hermesRunId = startedRunId;
    } catch (err) {
      scopeRefused = growthPartnerRun && err instanceof AgentRunNotReadyError
        && err.reason === "tool_scope_unavailable" && err.scopeCheck === "unsupported";
      if (r.abort.signal.aborted) throw err;
      if (err instanceof PartnerChatUnavailable) {
        await finish("failed", { errorCode: err.reason });
        return;
      }
      if (growthPartnerRun && err instanceof AgentRunNotReadyError && err.reason === "tool_scope_unavailable") {
        await finish("failed", { errorCode: err.scopeCheck === "unsupported" ? "partner_connection_required" : "partner_connection_unverified" });
        return;
      }
      if (growthPartnerRun && err instanceof AppError && err.code === "usage_limit") {
        await finish("failed", { errorCode: "usage_limit" });
        return;
      }
      if (err instanceof HermesError && ["unreachable", "auth_failed", "not_found", "timeout"].includes(err.kind)) {
        await markAgentDegraded(r.agentId, err.message);
      }
      await finish("failed", { errorCode: "start_failed" });
      return;
    }
    r.abort.signal.throwIfAborted();
    const running = await safeDb(async (db) => {
      const started = await db.query(
        "update agent_runs set status = 'running', hermes_run_id = $2 where id = $1 and org_id = $3 and status = 'queued'",
        [r.runId, hermesRunId, r.orgId],
      );
      if (!started.rowCount) return false;
      if (r.knowledgeEntryIds?.length || r.knowledgeDocumentIds?.length) {
        await markEmployeeKnowledgeUsed(db, r.orgId, r.agentId, r.knowledgeEntryIds ?? [], r.knowledgeDocumentIds ?? []);
      }
      return true;
    });
    if (!running) {
      // A cancellation won the race with dispatch, or we could not persist the provider's ID.
      await stopRun(r.conn, startedRunId).catch(() => undefined);
      if (running === false) await finish("cancelled", {});
      else await finish("failed", { errorCode: "persistence_unconfirmed" });
      return;
    }

    if (warnOnAcceptance) await safeDb(warnOnAcceptance);
    let supportsEvents = true;
    let supportsStatus = false;
    try {
      const capabilities = await getCapabilities(r.conn);
      supportsEvents = capabilities.supportsEvents;
      supportsStatus = capabilities.supportsStatus;
    } catch {
      // If capability discovery fails now, try the event stream; it has its own error handling.
    }
    r.abort.signal.throwIfAborted();
    if (!supportsEvents) {
      if (supportsStatus) await pollUntilComplete(startedRunId);
      else await finish("failed", { errorCode: "stream_ended" });
      return;
    }

    for await (const ev of chatEvents(r, startedRunId, supportsStatus)) {
      r.abort.signal.throwIfAborted();
      if (growthPartnerRun && (ev.type === "tool_started" || ev.type === "tool_completed" || ev.type === "approval_request")) {
        // This profile accepted a no-tools turn. Do not convert an unexpected request into an actionable approval.
        await stopRun(r.conn, startedRunId).catch(() => undefined);
        await markAgentDegraded(r.agentId, FRIENDLY_FAILURE.tool_scope_violation);
        await finish("failed", { content: "", errorCode: "tool_scope_violation" });
        return;
      }
      switch (ev.type) {
        case "delta": {
          const text = ev.text.slice(0, MAX_REPLY - content.length);
          if (!text) break;
          content += text;
          publish(r.runId, { type: "delta", text });
          if (Date.now() - lastPersist > 1500) {
            lastPersist = Date.now();
            const snapshot = content;
            void safeDb((db) => db.query("update chat_messages set content = $2 where id = $1 and status = 'streaming'", [r.assistantMessageId, snapshot]));
          }
          break;
        }
        case "tool_started": {
          const label = toolActivityLabel(ev.tool);
          publish(r.runId, { type: "activity", label });
          const id = crypto.randomUUID();
          openTools.push({ id, tool: ev.tool, callId: ev.callId, started: Date.now() });
          await safeDb((db) =>
            db.query("insert into tool_executions (id, run_id, org_id, tool_name, label) values ($1, $2, $3, $4, $5)", [
              id,
              r.runId,
              r.orgId,
              ev.tool.slice(0, 120),
              label,
            ]),
          );
          break;
        }
        case "tool_completed": {
          const idx = openTools.findIndex((t) => (ev.callId ? t.callId === ev.callId : t.tool === ev.tool));
          if (idx >= 0) {
            const t = openTools.splice(idx, 1)[0];
            await safeDb((db) =>
              db.query("update tool_executions set status = $2, finished_at = now(), duration_ms = $3 where id = $1", [
                t.id,
                ev.error ? "failed" : "completed",
                ev.durationMs ?? Date.now() - t.started,
              ]),
            );
          }
          break;
        }
        case "approval_request": {
          const title = `${workforceRoleShortName(r.agentRole)} wants to use ${ev.tool ?? "a tool"}`;
          let approvalId: string | null = null;
          await safeDb(async (db) => {
            const { rows } = await db.query<{ id: string }>(
              `insert into approval_requests (org_id, agent_instance_id, requested_by, kind, title, action, target_type, target_label,
                 reason, expected_effect, risk, expires_at, idempotency_key)
               values ($1, $2, $3, 'tool_action', $4, $5, 'agent_run', $6, $7, $8, 'high', now() + interval '30 minutes', $9)
               on conflict (idempotency_key) do nothing returning id`,
              [
                r.orgId,
                r.agentId,
                r.userId,
                title.slice(0, 200),
                JSON.stringify({ hermesRunId, hermesApprovalId: ev.approvalId ?? null, tool: ev.tool ?? null, runId: r.runId }),
                ev.tool ?? "Agent tool",
                (ev.summary ?? "The employee paused and needs a human decision before continuing.").slice(0, 2000),
                "If approved, the employee runs this step once. If rejected, the step is blocked.",
                `hermes-approval:${hermesRunId}:${ev.approvalId ?? openTools.length}`,
              ],
            );
            approvalId = rows[0]?.id ?? null;
            if (approvalId) {
              await db.query("insert into approval_events (approval_id, org_id, actor_kind, event) values ($1, $2, 'agent', 'created')", [approvalId, r.orgId]);
              await notifyOrgRoles(db, r.orgId, ["owner", "admin"], {
                kind: "approval_requested",
                severity: "warning",
                title,
                body: approvalRequestedBody(r.agentRole),
                link: "/approvals",
              });
            }
          });
          if (approvalId) publish(r.runId, { type: "approval", approvalId, title });
          publish(r.runId, { type: "activity", label: "Waiting for your approval…" });
          break;
        }
        case "completed": {
          // The run's final output is authoritative; streamed deltas are only a preview.
          await finish("completed", { content: ev.output ?? content, usage: ev.usage });
          return;
        }
        case "failed": {
          await finish("failed", { content: content || ev.partialOutput || "", errorCode: "run_failed", usage: ev.usage });
          return;
        }
        case "cancelled":
          await finish("cancelled", {});
          return;
        case "interrupted":
          await finish("interrupted", { errorCode: "interrupted" });
          return;
        default:
          break;
      }
    }
    r.abort.signal.throwIfAborted();
    if (supportsStatus) await pollUntilComplete(startedRunId);
    else await finish("failed", { errorCode: "stream_ended" });
  } catch (err) {
    const reason = r.abort.signal.aborted ? String((r.abort.signal.reason as Error | undefined)?.message ?? "") : "";
    if (reason === "stopped_by_user" || reason === "timeout") {
      if (hermesRunId) await stopRun(r.conn, hermesRunId).catch(() => undefined);
      await finish(reason === "timeout" ? "timeout" : "cancelled", reason === "timeout" ? { errorCode: "timeout" } : {});
      return;
    }
    if (err instanceof HermesError && (err.kind === "unreachable" || err.kind === "auth_failed")) {
      await markAgentDegraded(r.agentId, err.message);
    }
    await finish("failed", { errorCode: "connection_lost" });
  } finally {
    clearTimeout(timeout);
  }
}

/** Stops a run the signed-in user started. */
export async function stopChatRun(ctx: OrgContext, runId: string): Promise<void> {
  const run = await withUser(ctx.user.id, async (db) => {
    const { rows } = await db.query<{ user_id: string; status: string; agent_instance_id: string }>(
      "select user_id, status, agent_instance_id from agent_runs where id = $1 and org_id = $2 and purpose = 'chat'",
      [runId, ctx.org.orgId],
    );
    return rows[0];
  });
  if (!run || run.user_id !== ctx.user.id) throw new AppError("not_found", "Run not found.");
  if (!["queued", "running"].includes(run.status)) return;
  if (abortChannel(runId, ctx)) return;
  // On a different instance, claim cancellation before calling the provider. The run may have
  // moved from queued to running since the owner check, so use the ID returned by this update.
  const providerId = await withSystem(async (db) => {
    const { rows } = await db.query<{ hermes_run_id: string | null }>(
      `update agent_runs set status = 'cancelled', finished_at = now()
       where id = $1 and org_id = $2 and user_id = $3 and purpose = 'chat' and status in ('queued', 'running')
       returning hermes_run_id`,
      [runId, ctx.org.orgId, ctx.user.id],
    );
    if (!rows.length) return null;
    await db.query("update chat_messages set status = 'cancelled' where run_id = $1 and org_id = $2 and status = 'streaming'", [runId, ctx.org.orgId]);
    await db.query("update tool_executions set status = 'failed', finished_at = now() where run_id = $1 and org_id = $2 and status = 'started'", [runId, ctx.org.orgId]);
    return rows[0].hermes_run_id;
  });
  if (providerId) {
    const conn = await withSystem((db) => loadConnection(db, run.agent_instance_id));
    if (conn) await stopRun(conn, providerId).catch(() => undefined);
  }
}

/** Marks runs that were in flight when the server stopped, so nothing is shown as still running. */
export async function reconcileOrphanedRuns() {
  await withSystem(async (db) => {
    await db.query(
      `update agent_runs set status = 'interrupted', finished_at = now(), error_code = 'interrupted'
       where status in ('queued', 'running') and started_at < now() - make_interval(secs => $1)`,
      [Math.ceil(env().HERMES_RUN_TIMEOUT_MS / 1000) + 60],
    );
    await db.query(
      `update chat_messages m set status = 'failed', error_code = 'interrupted'
       from agent_runs r where r.id = m.run_id and m.status = 'streaming' and r.status = 'interrupted'`,
    );
  });
}
