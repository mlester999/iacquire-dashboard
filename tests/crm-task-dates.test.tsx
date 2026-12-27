// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { taskDateCandidates, taskDateField, taskDateOffset } from "@/lib/crm/task-dates";
import { TasksWorkspace } from "@/components/crm/tasks-workspace";
import { createTaskAction, updateTaskAction } from "@/app/actions/crm";
import type { TaskView } from "@/server/crm/tasks";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/crm/tasks" }));
vi.mock("next/link", () => ({ default: ({ children, href }: React.PropsWithChildren<{ href: string }>) => <a href={href}>{children}</a> }));
vi.mock("@/components/ui/overlays", () => ({
  Sheet: ({ children }: React.PropsWithChildren) => <section>{children}</section>,
  Dialog: ({ children, footer }: React.PropsWithChildren<{ footer: React.ReactNode }>) => <section>{children}{footer}</section>,
}));
vi.mock("@/components/crm/record-panels", () => ({ TaskList: () => null, PRIORITY_TONE: {} }));
vi.mock("@/components/crm/ui", () => ({
  useCrmAction: () => ({ busy: () => false, run: (_key: string, action: () => Promise<unknown>) => action() }),
  RecordPicker: () => null,
}));
vi.mock("@/app/actions/crm", () => ({
  createTaskAction: vi.fn().mockResolvedValue({ ok: true }),
  updateTaskAction: vi.fn().mockResolvedValue({ ok: true }),
  taskCommentsAction: vi.fn().mockResolvedValue({ ok: false }),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("CRM task times in the workspace zone", () => {
  it("shows a Growth Partner task on the same workspace date as its preview", () => {
    const instant = "2026-12-28T17:00:00.000Z";
    expect(taskDateField("UTC", instant).value).toBe("2026-12-28T17:00");
    expect(taskDateField("Asia/Manila", instant).value).toBe("2026-12-29T01:00");
    expect(taskDateCandidates("2026-12-29T01:00", "Asia/Manila")).toEqual([instant]);
    expect(taskDateCandidates("2027-01-01T00:05", "Asia/Kathmandu")).toEqual(["2026-12-31T18:20:00.000Z"]);
  });

  it.each(["2026-02-29T11:30", "2026-03-08T02:30", "2026-01-01T24:00", "2026-01-01T11:60"])("rejects invalid or skipped minutes like %s", (value) => {
    const field = taskDateField("America/New_York", null, { value });
    expect(field.error).toBeTruthy();
    expect(field.change).toBeUndefined();
    expect(field.options).toEqual([]);
  });

  it("rejects unknown zones and retains both choices in a half-hour overlap", () => {
    expect(taskDateCandidates("2026-01-01T09:00", "Invalid/Zone")).toEqual([]);
    const options = taskDateCandidates("2026-04-05T01:45", "Australia/Lord_Howe");
    expect(options).toEqual(["2026-04-04T14:45:00.000Z", "2026-04-04T15:15:00.000Z"]);
    expect(options.map((iso) => taskDateOffset(iso, "Australia/Lord_Howe"))).toEqual(["UTC+11:00", "UTC+10:30"]);
  });

  it("retains the original occurrence and seconds when a saved minute is unchanged", () => {
    const zone = "America/New_York";
    const saved = "2026-11-01T06:30:48.321Z";
    const value = "2026-11-01T01:30";
    expect(taskDateField(zone, saved, { value })).toMatchObject({ value, selected: "2026-11-01T06:30:00.000Z", change: undefined });
    const occurrence = "2026-11-01T05:30:00.000Z";
    expect(taskDateField(zone, saved, { value, occurrence }).change).toBe(occurrence);
    expect(taskDateField(zone, saved, { value: "" }).change).toBeNull();
    expect(taskDateField(zone, saved, { value, occurrence: "2026-11-01T08:30:00.000Z" }).error).toBeTruthy();
  });
});

const linked: TaskView = {
  id: "linked", title: "Review the estimate", status: "open", priority: "normal", source: "user", description: null,
  dueAt: "2026-11-01T22:00:00.000Z", remindAt: "2026-11-01T06:30:48.321Z", createdAt: "2026-10-30T12:00:00.000Z",
  overdue: false, assignee: null, contact: null, company: null, opportunity: null, category: "crm", comments: 0, completedAt: null,
};

function workspace(openTask: TaskView | null) {
  return <TasksWorkspace
    scope={{ base: "/crm", timezone: "America/New_York", currency: "USD", orgId: null, userId: "owner", agency: false, readOnly: false, can: { "tasks.manage": true } }}
    state={{ view: "mine", layout: "list", q: "", assignee: null }}
    tasks={[]} counts={{ mine: 0, team: 1, upcoming: 1, overdue: 0 }} members={[]} openTask={openTask}
  />;
}

describe("CRM task editor", () => {
  it("sends only the changed title, keeping the reminder and its delivered state intact", async () => {
    render(workspace(linked));
    expect(screen.getByLabelText("Due")).toHaveProperty("value", "2026-11-01T17:00");
    expect(screen.getByLabelText("Remind me occurrence")).toHaveProperty("value", "2026-11-01T06:30:00.000Z");
    expect(screen.getAllByText("Workspace time · America/New_York")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Review the plans" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updateTaskAction).toHaveBeenCalledWith(null, "linked", { title: "Review the plans" }));
  });

  it("can clear a reminder without resending a due date even after a refresh", async () => {
    const { rerender } = render(workspace(linked));
    rerender(workspace({ ...linked, dueAt: "2026-11-01T23:00:00.000Z" }));
    expect(screen.getByLabelText("Due")).toHaveProperty("value", "2026-11-01T18:00");
    fireEvent.change(screen.getByLabelText("Remind me"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updateTaskAction).toHaveBeenCalledWith(null, "linked", { remindAt: null }));
  });

  it("requires an explicit occurrence for a new repeated minute and disallows skipped times", async () => {
    render(workspace(null));
    fireEvent.click(screen.getAllByRole("button", { name: "New task" })[0]);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Check materials" } });
    const due = screen.getByLabelText("Due");
    const create = screen.getByRole("button", { name: "Create task" });
    fireEvent.change(due, { target: { value: "2026-03-08T02:15" } });
    expect(screen.getByRole("alert").textContent).toContain("does not exist");
    expect(create).toHaveProperty("disabled", true);
    fireEvent.change(due, { target: { value: "2026-11-01T01:30" } });
    expect(create).toHaveProperty("disabled", true);
    expect(createTaskAction).not.toHaveBeenCalled();
    const instant = "2026-11-01T06:30:00.000Z";
    fireEvent.change(screen.getByLabelText("Due occurrence"), { target: { value: instant } });
    fireEvent.click(create);
    await waitFor(() => expect(createTaskAction).toHaveBeenCalledWith(null, expect.objectContaining({ dueAt: instant })));
  });
});
