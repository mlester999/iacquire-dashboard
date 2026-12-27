// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import WorkPage from "@/app/(portal)/work/page";
import * as capabilities from "@/lib/workforce-capabilities";

const mock = vi.hoisted(() => ({
  context: vi.fn(), agents: vi.fn(), partner: vi.fn(), schedules: vi.fn(), triggers: vi.fn(), abilities: vi.fn(),
  reports: vi.fn(), monitoring: vi.fn(), refresh: vi.fn(), pause: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mock.refresh }) }));
vi.mock("@/server/workforce/workspace-access", () => ({ requireWorkforceContext: mock.context }));
vi.mock("@/server/workforce/service", () => ({ listAgents: mock.agents }));
vi.mock("@/server/workforce/board-abilities", () => ({ boardAbilities: mock.abilities }));
vi.mock("@/server/ai-growth-partner/service", () => ({ getGrowthPartnerControlState: mock.partner }));
vi.mock("@/server/workforce/work-board", () => ({
  listWorkBoardJobs: async () => [],
  workBoardSummary: async () => ({ active: 0, waiting: 0, needsAttention: 0, completedToday: 0 }),
}));
vi.mock("@/server/workforce/schedules", () => ({ listSchedules: mock.schedules, schedulesOperatorEnabled: () => false }));
vi.mock("@/server/workforce/triggers", () => ({ listTriggers: mock.triggers, triggersOperatorEnabled: () => false }));
vi.mock("@/server/workforce/reports", () => ({ listProactiveReports: mock.reports, getProactiveMonitoringStatus: mock.monitoring }));
vi.mock("@/components/work/work-board-kanban", () => ({ WorkBoardKanban: () => null }));
vi.mock("@/app/actions/work", () => ({
  startReviewAction: vi.fn(), saveScheduleAction: vi.fn(), deleteScheduleAction: vi.fn(), setScheduleEnabledAction: mock.pause,
  saveTriggerAction: vi.fn(), deleteTriggerAction: vi.fn(), setTriggerEnabledAction: vi.fn(),
  acknowledgeReportAction: vi.fn(), createFindingTaskAction: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const partner = { status: "configured", runtimeAgentInstanceId: "partner", runtimeEnabled: true, runtimeStatus: "online", behaviorProfile: { configVersion: 1 } };
const assignment = { capability: "appointment_review", capabilityLabel: "Appointment review", employeeRole: "growth_partner", employeeName: "AI Growth Partner", enabled: false };
const schedule = {
  ...assignment, id: "schedule", cadence: "daily", nextRunAt: "2026-11-20T09:00:00Z", timezone: "UTC",
  businessHours: {}, payload: {}, recurrenceRule: null, recurrenceInvalid: false,
};
const trigger = { ...assignment, id: "trigger", eventType: "appointment.cancelled", lastEventId: 0 };
const showBoard = async (...denied: string[]) => {
  mock.context.mockResolvedValue({
    can: (permission: string) => !denied.includes(permission),
    org: { orgId: "workspace", timezone: "UTC", kind: "client" }, user: { id: "viewer" },
  });
  render(await WorkPage({ searchParams: Promise.resolve({}) }));
};
const disabled = (name: string, role = "button") => screen.getByRole(role, { name }).hasAttribute("disabled");

beforeEach(() => {
  mock.agents.mockResolvedValue([]);
  mock.partner.mockResolvedValue(partner);
  mock.abilities.mockResolvedValue(new Map([["growth_partner", new Set(capabilities.CAPABILITY_KEYS)]]));
  mock.schedules.mockResolvedValue([schedule]);
  mock.triggers.mockResolvedValue([trigger]);
  mock.reports.mockResolvedValue([]);
  mock.monitoring.mockResolvedValue({ state: "not_configured", byRole: [] });
  mock.pause.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("Work Board availability", () => {
  it("explains a missing CRM ability without disabling unrelated saved-data reviews", async () => {
    mock.abilities.mockResolvedValue(new Map([["growth_partner", new Set(["lead_generation_review"])]]));
    await showBoard();
    const selector = screen.getByRole("combobox", { name: "Review to run" });
    expect(disabled("Start review")).toBe(false);
    fireEvent.change(selector, { target: { value: "crm_quality_review" } });
    expect(disabled("Start review")).toBe(true);
    expect(document.getElementById("work-review-help")?.textContent).toMatch(/review Allowed actions/i);
    expect(disabled("Enable Appointment review schedule", "switch")).toBe(true);
    fireEvent.change(selector, { target: { value: "lead_generation_review" } });
    expect(disabled("Start review")).toBe(false);
  });

  it("keeps history visible and refuses a new review if Allowed actions cannot be read", async () => {
    mock.abilities.mockRejectedValue(new Error("private database failure"));
    await showBoard();
    expect(disabled("Start review")).toBe(true);
    expect(document.getElementById("work-review-help")?.textContent).toMatch(/could not be checked/);
    expect(document.body.textContent).not.toContain("private database failure");
  });

  it("respects a logical pause even with an online runtime and still lets a manager stop existing work", async () => {
    mock.partner.mockResolvedValue({ ...partner, status: "paused" });
    mock.schedules.mockResolvedValue([schedule, { ...schedule, id: "running", enabled: true }]);
    await showBoard();
    expect(disabled("Start review")).toBe(true);
    expect(disabled("Save paused schedule")).toBe(true);
    expect(disabled("Save paused trigger")).toBe(true);
    expect(disabled("Enable Appointment review schedule", "switch")).toBe(true);
    expect(disabled("Enable Appointment cancelled trigger", "switch")).toBe(true);
    expect(screen.getAllByText(/AI Growth Partner is paused/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("switch", { name: "Pause Appointment review schedule" }));
    expect(mock.pause).toHaveBeenCalledWith("running", false, { workspaceId: "workspace", viewerId: "viewer" });
    await waitFor(() => expect(mock.refresh).toHaveBeenCalledOnce());
  });

  it("keeps a ready retained profile from granting work to a viewer without agents.use", async () => {
    mock.agents.mockResolvedValue([{ role_key: "lead_hunter", display_name: "Research", enabled: true, status: "online", config_version: 1 }]);
    await showBoard("agents.use");
    expect(mock.partner).not.toHaveBeenCalled();
    expect(disabled("Start review")).toBe(true);
    expect(disabled("Save paused trigger")).toBe(true);
    expect(disabled("Enable Appointment review schedule", "switch")).toBe(true);
  });

  it("checks additional permissions on the selected review and its existing assignments", async () => {
    const lookup = capabilities.capabilityDefinition;
    vi.spyOn(capabilities, "capabilityDefinition").mockImplementation((key) =>
      key === "appointment_review" ? { ...capabilities.WORKFORCE_CAPABILITIES.appointment_review, additionalPermissions: ["inbox.reply"] } : lookup(key));
    await showBoard("inbox.reply");
    expect(disabled("Start review")).toBe(false);
    fireEvent.change(screen.getByRole("combobox", { name: "Review to run" }), { target: { value: "appointment_review" } });
    expect(disabled("Start review")).toBe(true);
    expect(disabled("Enable Appointment review schedule", "switch")).toBe(true);
    expect(disabled("Save paused trigger")).toBe(true);
    expect(disabled("Enable Appointment cancelled trigger", "switch")).toBe(true);
  });

  it("does not mistake hidden schedules for an empty workspace when only reports are readable", async () => {
    await showBoard("agents.configure");
    expect(mock.schedules).not.toHaveBeenCalled();
    expect(mock.triggers).not.toHaveBeenCalled();
    expect(mock.monitoring).not.toHaveBeenCalled();
    expect(screen.getByText("No proactive reports yet")).toBeTruthy();
    expect(screen.queryByText("No monitoring schedule")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retains the assigned profile on existing work and refuses an unrecognized trigger", async () => {
    mock.partner.mockResolvedValue({ ...partner, status: "paused" });
    mock.agents.mockResolvedValue([{ role_key: "appointment_setter", display_name: "Appointments", enabled: true, status: "online", config_version: 1 }]);
    mock.abilities.mockResolvedValue(new Map([["appointment_setter", new Set(["appointment_review"])]]));
    mock.schedules.mockResolvedValue([{ ...schedule, employeeRole: "appointment_setter" }]);
    mock.triggers.mockResolvedValue([{ ...trigger, employeeRole: "appointment_setter", eventType: "other.event" }]);
    await showBoard();
    expect(disabled("Save paused trigger")).toBe(true);
    expect(disabled("Enable other.event trigger", "switch")).toBe(true);
    expect(disabled("Enable Appointment review schedule", "switch")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Edit Appointment review schedule" }));
    expect(disabled("Update paused schedule")).toBe(false);
  });

  it("distinguishes failed reads from empty lists and offers a refresh without exposing error details", async () => {
    for (const read of [mock.schedules, mock.triggers, mock.reports]) read.mockRejectedValue(new Error("private failure"));
    await showBoard();
    expect(screen.getByRole("alert").textContent).toMatch(/scheduled work.*event triggers.*proactive reports/i);
    expect(screen.queryByText(/private failure|No schedules yet|No event triggers yet|No proactive reports yet/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save paused trigger" })).toBeNull();
    expect(disabled("Start review")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(mock.refresh).toHaveBeenCalledOnce();
  });

  it("keeps verified reports visible if monitoring status fails", async () => {
    mock.monitoring.mockRejectedValue(new Error("unavailable"));
    mock.reports.mockResolvedValue([{
      ...assignment, id: "report", title: "Recent review", summary: "Recorded", actions: [], findings: [],
      kind: "completion", severity: "info", createdAt: "2026-11-20T09:00:00Z",
    }]);
    await showBoard();
    expect(screen.getByText("Recent review")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/monitoring status/i);
    expect(screen.queryByText("No monitoring schedule")).toBeNull();
  });
});
