// @vitest-environment jsdom
import * as React from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { WorkBoard } from "@/components/work/work-board";
import { saveScheduleAction, setScheduleEnabledAction, setTriggerEnabledAction } from "@/app/actions/work";
import type { WorkBoardJob } from "@/server/workforce/work-board";
import type { ScheduleView } from "@/server/workforce/schedules";
import type { TriggerView } from "@/server/workforce/triggers";
import type { MonitoringStatus, ProactiveReportView } from "@/server/workforce/reports";

const startReview = vi.fn(async () => ({ ok: true as const, data: { jobId: "job-new", agentId: "agent-1" } }));
const acknowledgeReport = vi.fn(async () => ({ ok: true as const, data: { acknowledged: true } }));
vi.mock("@/app/actions/work", () => ({
  startReviewAction: () => startReview(),
  saveScheduleAction: vi.fn(async () => ({ ok: true as const, data: { id: "s1", enabled: false } })),
  setScheduleEnabledAction: vi.fn(async () => ({ ok: true as const })),
  deleteScheduleAction: vi.fn(async () => ({ ok: true as const })),
  saveTriggerAction: vi.fn(async () => ({ ok: true as const, data: { id: "t1", enabled: false } })),
  setTriggerEnabledAction: vi.fn(async () => ({ ok: true as const })),
  deleteTriggerAction: vi.fn(async () => ({ ok: true as const })),
  acknowledgeReportAction: () => acknowledgeReport(),
  createFindingTaskAction: vi.fn(async () => ({ ok: true as const, data: { taskId: "task-1", created: true } })),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("next/link", async () => {
  const React = await import("react");
  const Link = React.forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>(function Link({ href, ...props }, ref) {
    return <a {...props} href={href} ref={ref} />;
  });
  return { default: Link, useLinkStatus: () => ({ pending: false }) };
});
vi.mock("@/components/work/job-progress", () => ({
  WorkJobPanel: ({ jobId }: { jobId: string }) => <div data-testid="job-panel">{jobId}</div>,
}));

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function job(overrides: Partial<WorkBoardJob> = {}): WorkBoardJob {
  return {
    id: "job-1",
    capability: "lead_research",
    title: "Find 20 real estate agencies in Miami",
    status: "running",
    statusLabel: "Working",
    recoveryPending: false,
    stage: "reviewing",
    stageLabel: "Reviewing discovered company websites",
    resultSummary: null,
    resultCount: 0,
    failureMessage: null,
    employeeName: "Lead Hunter",
    employeeRole: "lead_hunter",
    conversationId: null,
    createdAt: "2026-10-21T06:00:00.000Z",
    startedAt: "2026-10-21T06:00:05.000Z",
    finishedAt: null,
    latestEvent: { message: "3 source pages reviewed", kind: "progress", createdAt: "2026-10-21T06:01:00.000Z" },
    ...overrides,
  };
}

const summary = { active: 1, waiting: 0, needsAttention: 1, completedToday: 2 };

const reviewActions = [
  { capability: "proactive_review" as const, label: "On-demand operations review", description: "Read persisted records and recommend next actions.", employeeName: "Operations Manager", available: true, reason: null },
  { capability: "crm_quality_review" as const, label: "CRM quality review", description: "Review CRM data quality.", employeeName: "CRM Manager", available: false, reason: "CRM Manager needs an applied configuration first." },
];

const proactiveReport: ProactiveReportView = {
  id: "r1",
  kind: "alert",
  severity: "critical",
  title: "Operations Manager found 1 urgent signal",
  summary: "1 signal across 1 affected item.",
  sections: [{ key: "what_happened", title: "What happened", body: "A persisted integration is failing." }],
  findings: [{
    key: "integration_attention",
    severity: "critical",
    title: "One integration needs attention",
    detail: "A persisted connection is degraded.",
    count: 1,
    samples: ["ghl · error"],
    evidenceHref: "/settings/integrations",
    recommendedAction: "Inspect the connection before customer work.",
    requiresApproval: false,
  }],
  evidence: [{ label: "One integration needs attention", href: "/settings/integrations" }],
  metrics: [],
  actions: [],
  data: {},
  employeeName: "Operations Manager",
  employeeRole: "operations_manager",
  capability: "proactive_review",
  jobId: "job-1",
  jobStatus: "completed",
  status: "open",
  deliveryStatus: "delivered",
  deliveryReason: null,
  canCreateTask: true,
  createdAt: "2026-10-21T06:00:00.000Z",
  acknowledgedAt: null,
};

const activeMonitoring: MonitoringStatus = {
  state: "active",
  schedulesEnabled: 1,
  triggersEnabled: 0,
  schedulesOperatorEnabled: true,
  triggersOperatorEnabled: false,
  briefingsOperatorEnabled: false,
  lastVerifiedReportAt: "2026-10-21T06:00:00.000Z",
  byRole: [{ role: "operations_manager", schedules: 1, triggers: 0, enabled: 1 }],
};

describe("Work Board proactive reports", () => {
  it("shows an honest monitoring state and a real acknowledgement action", async () => {
    render(<WorkBoard jobs={[job()]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" reports={[proactiveReport]} monitoring={activeMonitoring} focusReportId="r1" />);
    expect(screen.getByText("Proactive watch")).toBeTruthy();
    expect(screen.getByText("Monitoring active")).toBeTruthy();
    expect(screen.getByText("Operations Manager found 1 urgent signal")).toBeTruthy();
    expect(screen.getAllByText("One integration needs attention").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("link", { name: /Open evidence/ }).getAttribute("href")).toBe("/settings/integrations");
    expect(screen.getByRole("link", { name: "Previous profile · Operations Manager" }).getAttribute("href")).toBe("/employees/operations-manager");
    fireEvent.click(screen.getByRole("button", { name: "Review schedule coverage" }));
    expect(screen.getByText("Monitoring by AI identity")).toBeTruthy();
    expect(screen.getAllByText("Previous profile · Operations Manager").length).toBeGreaterThanOrEqual(2);
    await userEvent.click(screen.getByRole("button", { name: /Acknowledge/ }));
    await waitFor(() => expect(acknowledgeReport).toHaveBeenCalledTimes(1));
  });

  it("shows Growth Partner monitoring as one identity in coverage", () => {
    const partnerMonitoring: MonitoringStatus = {
      ...activeMonitoring,
      byRole: [{ role: "growth_partner", schedules: 1, triggers: 0, enabled: 1 }],
    };
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" reports={[]} monitoring={partnerMonitoring} />);
    fireEvent.click(screen.getByRole("button", { name: "Review schedule coverage" }));
    expect(screen.getByText("AI Growth Partner", { selector: "p" })).toBeTruthy();
    expect(screen.getByText("1 enabled schedule · 0 enabled event triggers")).toBeTruthy();
    expect(screen.queryByText("Operations Manager")).toBeNull();
  });

  it("does not imply continuous monitoring when no schedule is configured", () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" reports={[]} monitoring={{ ...activeMonitoring, state: "not_configured", schedulesEnabled: 0, triggersEnabled: 0, byRole: [] }} />);
    expect(screen.getByText("No monitoring schedule")).toBeTruthy();
    expect(screen.getByText(/nothing is being monitored continuously/i)).toBeTruthy();
    expect(screen.getByText("No proactive reports yet")).toBeTruthy();
  });
});

describe("Work Board", () => {
  it("renders persisted status, stage and metrics without inventing progress", () => {
    render(<WorkBoard jobs={[job()]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="Asia/Manila" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByRole("heading", { name: "AI Work Board", level: 1 })).toBeTruthy();
    expect(screen.getByText(/Track running jobs, approval requests and completed work/)).toBeTruthy();
    expect(screen.getAllByText("Working").length).toBeGreaterThan(0);
    expect(screen.getByText("Reviewing discovered company websites")).toBeTruthy();
    expect(screen.getByText(/3 source pages reviewed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Start review/ }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("combobox", { name: "Review to run" })).toBeTruthy();
    expect(screen.queryByText(/%/)).toBeNull();
  });

  it("shows an expired worker lease as awaiting recovery, not as active work", () => {
    render(<WorkBoard jobs={[job({ recoveryPending: true, statusLabel: "Recovery pending" })]} summary={{ ...summary, active: 0, needsAttention: 2 }} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getAllByText("Recovery pending").length).toBeGreaterThan(0);
    expect(screen.getByText("This job stopped reporting progress. Recovery is pending.")).toBeTruthy();
    expect(screen.queryByText("Working", { selector: "span" })).toBeNull();
    expect(screen.getByText("Failed, blocked, awaiting approval or recovery")).toBeTruthy();
  });

  it("starts a real on-demand review when access allows it", async () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="Asia/Manila" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    await userEvent.click(screen.getByRole("button", { name: /Start review/ }));
    await waitFor(() => expect(startReview).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("On-demand operations review requested", expect.objectContaining({ description: expect.stringContaining("Open the review") }));
    expect(screen.getByRole("link", { name: "View review" }).getAttribute("href")).toBe("/work?job=job-new#work-job-job-new");
  });

  it("recovers after a dropped review response without a retry, false receipt or raw error", async () => {
    startReview.mockRejectedValueOnce(new Error("private transport detail"));
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    const button = screen.getByRole("button", { name: "Start review" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("check recent work before starting another");
    expect(startReview).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByText(/private transport detail/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View review" })).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("explains unavailable choices and prevents dispatch while an unavailable review is selected", () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" canUsePartner />);
    const select = screen.getByRole("combobox", { name: "Review to run" });
    expect(select.getAttribute("aria-describedby")).toBe("work-review-help");
    fireEvent.change(select, { target: { value: "crm_quality_review" } });
    expect(screen.getByText(/CRM Manager needs an applied configuration first/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Partner status" }).getAttribute("href")).toBe("/growth-partner");
    const button = screen.getByRole("button", { name: "Start review" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("does not create another schedule if the schedule linked from the calendar has gone away", () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} focusScheduleId="gone" referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByText(/This schedule is no longer available/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save paused schedule" }).hasAttribute("disabled")).toBe(true);
    expect(saveScheduleAction).not.toHaveBeenCalled();
  });

  it("expands the real work panel and links filters correctly", () => {
    render(<WorkBoard jobs={[job()]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="Asia/Manila" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByRole("link", { name: "Needs attention" }).getAttribute("href")).toBe("/work?status=attention");
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(screen.getByTestId("job-panel").textContent).toBe("job-1");
    fireEvent.click(screen.getByRole("button", { name: "Hide activity" }));
    expect(screen.queryByTestId("job-panel")).toBeNull();
  });

  it("disables a review whose employee is not available and explains why", () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={[reviewActions[1]]} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByRole("button", { name: /Start review/ }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/CRM Manager needs an applied configuration first/)).toBeTruthy();
  });

  it("shows schedules with their real enabled state and pauses one through the audited action", async () => {
    const schedules: ScheduleView[] = [{
      id: "s1",
      capability: "proactive_review",
      capabilityLabel: "On-demand operations review",
      employeeRole: "operations_manager",
      employeeName: "Operations Manager",
      cadence: "daily",
      intervalMinutes: 1440,
      recurrenceRule: null,
      recurrenceInvalid: false,
      timezone: "UTC",
      businessHours: {},
      payload: {},
      enabled: true,
      nextRunAt: "2026-10-22T07:00:00.000Z",
      updatedAt: "2026-10-21T07:00:00.000Z",
      lastRunAt: null,
      lastJobId: null,
      lastSkippedReason: "invalid_recurrence_rule",
      lastSkippedAt: null,
      operatorEnabled: false,
    }];
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={schedules} canManageSchedules scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByText("Scheduled work")).toBeTruthy();
    expect(screen.getByText("Operator switch off")).toBeTruthy();
    expect(screen.getByText(/It only runs when both the row and the operator switch are enabled/i)).toBeTruthy();
    expect(screen.getByText(/Last schedule check: Paused because the saved recurrence rule is invalid/i)).toBeTruthy();
    await userEvent.click(screen.getByRole("switch", { name: /Pause On-demand operations review schedule/ }));
    await waitFor(() => expect(setScheduleEnabledAction).toHaveBeenCalledWith("s1", false));
  });

  it("creates a new paused schedule only when no existing version is expected", async () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T08:00:00.000Z" />);

    await userEvent.click(screen.getByRole("button", { name: "Save paused schedule" }));

    await waitFor(() => expect(saveScheduleAction).toHaveBeenCalledWith(
      "proactive_review",
      "daily",
      {},
      undefined,
      { kind: "daily", localTime: "09:00" },
      null,
    ));
  });

  it("lets an operator choose weekly recurrence weekdays", async () => {
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T08:00:00.000Z" />);

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Cadence" }), "weekly");

    const weekdays = screen.getByRole("group", { name: "Schedule weekdays" });
    await userEvent.click(within(weekdays).getByRole("button", { name: "Sat" }));
    expect(within(weekdays).getByRole("button", { name: "Sat" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("edits only the schedule version shown and saves the update paused", async () => {
    const schedule: ScheduleView = {
      id: "s-edit",
      capability: "proactive_review",
      capabilityLabel: "On-demand operations review",
      employeeRole: "operations_manager",
      employeeName: "Operations Manager",
      cadence: "daily",
      intervalMinutes: 1440,
      recurrenceRule: { kind: "daily", localTime: "09:00" },
      recurrenceInvalid: false,
      timezone: "UTC",
      businessHours: {},
      payload: {},
      enabled: true,
      nextRunAt: "2026-10-25T09:00:00.000Z",
      updatedAt: "2026-10-24T07:00:00.000Z",
      lastRunAt: null,
      lastJobId: null,
      lastSkippedReason: null,
      lastSkippedAt: null,
      operatorEnabled: false,
    };
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[schedule]} canManageSchedules scheduleOperatorEnabled={false} triggers={[]} canManageTriggers={false} triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T08:00:00.000Z" />);

    await userEvent.click(screen.getByRole("button", { name: "Edit On-demand operations review schedule" }));
    expect(screen.getByRole("button", { name: "Update paused schedule" })).toBeTruthy();
    expect((screen.getByLabelText("Schedule local run time") as HTMLInputElement).value).toBe("09:00");
    await userEvent.click(screen.getByRole("button", { name: "Update paused schedule" }));

    await waitFor(() => expect(saveScheduleAction).toHaveBeenCalledWith(
      "proactive_review",
      "daily",
      {},
      undefined,
      { kind: "daily", localTime: "09:00" },
      { id: "s-edit", updatedAt: "2026-10-24T07:00:00.000Z" },
    ));
  });

  it("shows event triggers with their operator gate and pauses one through the audited action", async () => {
    const triggers: TriggerView[] = [{
      id: "tr1",
      eventType: "appointment.cancelled",
      capability: "appointment_review",
      capabilityLabel: "Appointment review",
      employeeRole: "appointment_setter",
      employeeName: "Appointment Setter",
      enabled: true,
      lastEventId: 42,
      lastJobId: null,
      operatorEnabled: false,
    }];
    render(<WorkBoard jobs={[]} summary={summary} filter="all" reviewActions={reviewActions} schedules={[]} canManageSchedules={false} scheduleOperatorEnabled={false} triggers={triggers} canManageTriggers triggerOperatorEnabled={false} timeZone="UTC" focusJobId={null} referenceTime="2026-10-24T00:00:00.000Z" />);
    expect(screen.getByText("Event triggers")).toBeTruthy();
    expect(screen.getByText(/A trigger for this event already exists/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save paused trigger" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/It only runs when both the row and the operator switch are enabled/i)).toBeTruthy();
    expect(screen.getByText(/last event #42/)).toBeTruthy();
    await userEvent.click(screen.getByRole("switch", { name: /Pause Appointment cancelled trigger/ }));
    await waitFor(() => expect(setTriggerEnabledAction).toHaveBeenCalledWith("tr1", false));
  });

  it("shows a failed proactive review as failed and keeps its evidence reachable", () => {
    render(<WorkBoard
      jobs={[job({
        id: "job-2",
        capability: "proactive_review",
        title: "Weekly operations review",
        status: "failed",
        statusLabel: "Failed",
        stage: "failed",
        stageLabel: "Failed",
        employeeName: "Operations Manager",
        employeeRole: "operations_manager",
        failureMessage: "The worker stopped before the review completed.",
        latestEvent: null,
      })]}
      summary={summary}
      filter="attention"
      reviewActions={reviewActions}
      schedules={[]}
      canManageSchedules={false}
      scheduleOperatorEnabled={false}
      triggers={[]}
      canManageTriggers={false}
      triggerOperatorEnabled={false}
      timeZone="UTC"
      focusJobId={null}
      referenceTime="2026-10-24T00:00:00.000Z"
    />);
    expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
    expect(screen.getByText(/worker stopped before the review completed/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Needs attention" }).getAttribute("aria-current")).toBe("page");
  });
});
