// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { WorkforceCalendar } from "@/components/work/workforce-calendar";
import { getWorkforceCalendarRange } from "@/lib/workforce-calendar-view";
import type { WorkforceRoleKey } from "@/lib/agents";
import type { WorkforceCalendarData } from "@/server/workforce/calendar";

vi.mock("next/link", async () => {
  const React = await import("react");
  const Link = React.forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>(function Link({ href, ...props }, ref) {
    return <a {...props} href={href} ref={ref} />;
  });
  return { default: Link };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const initialDateKey = "2027-03-14";
const range = getWorkforceCalendarRange(initialDateKey, "month");

function data(): WorkforceCalendarData {
  return {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    timezone: "America/New_York",
    operatorEnabled: false,
    jobs: [{
      id: "job-calendar-1",
      kind: "job",
      capability: "performance_snapshot",
      title: "Monthly performance review",
      status: "completed",
      statusLabel: "Completed",
      stage: "completed",
      stageLabel: "Report stored",
      resultSummary: "Seven verified measures were compared.",
      resultCount: 7,
      failureMessage: null,
      employeeName: "Performance Analyst",
      employeeRole: "performance_analyst" as WorkforceRoleKey,
      startsAt: "2027-03-14T14:30:00.000Z",
      createdAt: "2027-03-14T14:30:00.000Z",
      startedAt: "2027-03-14T14:30:02.000Z",
      finishedAt: "2027-03-14T14:31:00.000Z",
      source: "schedule",
      scheduleId: "schedule-calendar-1",
    }],
    jobsTruncated: false,
    schedules: [{
      id: "schedule-calendar-1",
      kind: "schedule",
      capability: "crm_quality_review",
      capabilityLabel: "CRM quality review",
      employeeName: "CRM Manager",
      employeeRole: "crm_manager" as WorkforceRoleKey,
      cadence: "daily",
      intervalMinutes: 1440,
      recurrenceRule: { kind: "daily", localTime: "09:00" },
      recurrenceInvalid: false,
      timezone: "America/New_York",
      timezoneValid: true,
      businessHours: {},
      enabled: false,
      nextRunAt: "2027-03-14T13:00:00.000Z",
      lastRunAt: "2027-03-13T13:00:00.000Z",
      lastJobId: "job-calendar-1",
      lastSkippedReason: null,
      lastSkippedAt: null,
      operatorEnabled: false,
    }],
  };
}

describe("workforce calendar UI", () => {
  it("hides prior dates on failure, scopes the request to the current tab and retries only on request", async () => {
    const scope = { workspaceId: "workspace-1", viewerId: "user-1" };
    const next = getWorkforceCalendarRange("2027-04-14", "month");
    const calendar = { ...data(), jobs: [], schedules: [], from: next.from.toISOString(), to: next.to.toISOString() };
    const fetchCalendar = vi.fn()
      .mockRejectedValueOnce(new Error("private transport detail"))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ calendar }) });
    vi.stubGlobal("fetch", fetchCalendar);
    render(<WorkforceCalendar initialData={data()} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" scope={scope} canManageSchedules />);
    expect(screen.getByRole("switch", { name: /Enable CRM quality review/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.queryByText("CRM quality review")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toContain("The calendar could not be refreshed.");
    expect(screen.queryByText(/private transport detail/)).toBeNull();
    expect(fetchCalendar).toHaveBeenCalledTimes(1);
    expect(fetchCalendar).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/workforce\/calendar\?/), expect.objectContaining({
      cache: "no-store", headers: { "x-work-workspace": scope.workspaceId, "x-work-viewer": scope.viewerId },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("0 items in this period")).toBeTruthy();
    expect(fetchCalendar).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("does not replace a current view with late data from a previous navigation", async () => {
    let resolveFetch!: (response: unknown) => void;
    const pending = new Promise((resolve) => { resolveFetch = resolve; });
    const fetchCalendar = vi.fn().mockReturnValueOnce(pending);
    vi.stubGlobal("fetch", fetchCalendar);
    render(<WorkforceCalendar initialData={data()} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" canManageSchedules={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.getByText("Updating calendar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(fetchCalendar.mock.calls[0][1].signal.aborted).toBe(true);
    const next = getWorkforceCalendarRange("2027-04-14", "month");
    const calendar = { ...data(), jobs: [], schedules: [], from: next.from.toISOString(), to: next.to.toISOString() };
    await act(async () => { resolveFetch({ ok: true, json: async () => ({ calendar }) }); });
    expect(screen.getAllByText("Monthly performance review").length).toBeGreaterThan(0);
    expect(screen.queryByText("Updating calendar")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers a reload instead of showing another workspace when the server rejects a stale tab", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "private details" }) }));
    render(<WorkforceCalendar initialData={data()} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" canManageSchedules />);
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Your account or workspace changed");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByRole("link", { name: "Reload calendar" }).getAttribute("href")).toBe("/work/calendar");
  });

  it("renders scheduled occurrences separately from recorded jobs with workspace-local times", () => {
    vi.stubGlobal("fetch", vi.fn());
    const calendar = data();
    calendar.schedules[0].lastSkippedReason = "consecutive_failures";
    calendar.schedules[0].lastSkippedAt = "2027-03-14T22:00:00.000Z";
    render(<WorkforceCalendar initialData={calendar} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" canManageSchedules />);

    expect(screen.getByRole("heading", { name: "Schedules & Calendar" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Work Board sections" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Work Board" }).getAttribute("href")).toBe("/work");
    expect(screen.getByRole("link", { name: "Schedules & Calendar" }).getAttribute("href")).toBe("/work/calendar");
    expect(screen.getByRole("group", { name: "Filter work source" })).toBeTruthy();

    const occurrence = screen.getAllByRole("button", { name: /CRM quality review, Previous profile · CRM Manager, scheduled occurrence, not a job/ })[0];
    expect(occurrence).toBeTruthy();
    expect(occurrence.textContent).toContain("9:00 AM");
    expect(screen.getByText("Future occurrence · not a job")).toBeTruthy();
    expect(screen.getByText(/No job will be created from this occurrence/)).toBeTruthy();
    expect(screen.getByText(/Last schedule check: Paused after three consecutive scheduled jobs failed or were blocked/i)).toBeTruthy();
    expect(screen.getByText("Schedule time zone")).toBeTruthy();
    expect(screen.getByText("Last actual run")).toBeTruthy();
    expect(screen.getByText("Next recurrence")).toBeTruthy();
    expect(screen.getByText("Mar 16, 2027, 9:00 AM")).toBeTruthy();
    expect(screen.getByText("Daily at 09:00 · America/New_York")).toBeTruthy();
    expect(screen.getByText("Business-hour window")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Edit schedule/ }).getAttribute("href")).toBe("/work?schedule=schedule-calendar-1#scheduled-work");
    expect(screen.getByRole("switch", { name: "Enable CRM quality review schedule" })).toBeTruthy();

    const jobEvent = screen.getAllByRole("button", { name: /Monthly performance review, Previous profile · Performance Analyst, Completed/ })[0];
    fireEvent.click(jobEvent);
    expect(screen.getByText("Recorded job")).toBeTruthy();
    expect(screen.getByText("Seven verified measures were compared.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open work details/ }).getAttribute("href")).toBe("/work?job=job-calendar-1");
  });

  it("filters Growth Partner and previous-profile activity as unified sources", () => {
    vi.stubGlobal("fetch", vi.fn());
    const calendar = data();
    calendar.jobs.push({ ...calendar.jobs[0], id: "partner-calendar-job", title: "Partner performance review", employeeName: "AI Growth Partner", employeeRole: "growth_partner" });
    render(<WorkforceCalendar initialData={calendar} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" canManageSchedules={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Previous profile activity" }));
    expect(screen.getAllByText("CRM quality review").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Monthly performance review").length).toBeGreaterThan(0);
    expect(screen.queryByText("Partner performance review")).toBeNull();

    fireEvent.click(within(screen.getByRole("group", { name: "Filter work source" })).getByRole("button", { name: /AI Growth Partner/ }));
    expect(screen.queryByText("CRM quality review")).toBeNull();
    expect(screen.queryByText("Monthly performance review")).toBeNull();
    expect(screen.getAllByText("Partner performance review").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "All work" }));
    expect(screen.getAllByText("CRM quality review").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Monthly performance review").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Partner performance review").length).toBeGreaterThan(0);
  });

  it("uses the single canonical partner name for its saved work", () => {
    vi.stubGlobal("fetch", vi.fn());
    const partnerData = data();
    partnerData.jobs[0].employeeRole = "growth_partner";
    partnerData.jobs[0].employeeName = "Workspace-customized name";
    partnerData.schedules[0].employeeRole = "growth_partner";
    partnerData.schedules[0].employeeName = "Workspace-customized name";
    render(<WorkforceCalendar initialData={partnerData} initialDateKey={initialDateKey} referenceTime="2027-03-15T14:00:00.000Z" canManageSchedules={false} />);

    expect(screen.getAllByRole("button", { name: /AI Growth Partner/ }).length).toBeGreaterThan(0);
    const event = screen.getAllByRole("button", { name: /Monthly performance review, AI Growth Partner, Completed/ })[0];
    expect(event).toBeTruthy();
  });
});
