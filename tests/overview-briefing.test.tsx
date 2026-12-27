// @vitest-environment jsdom
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DailyBriefing } from "@/components/overview/daily-briefing";
import { PartnerOverviewCard } from "@/components/overview/partner-overview-card";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));

const briefing = {
  name: "  Sam Rivera",
  now: new Date("2026-12-26T23:00:00Z"),
  timeZone: "Asia/Manila",
  partner: { label: "Open AI Growth Partner", href: "/growth-partner/conversation" },
};
const data = {
  nextMeetingAt: "2026-12-27T01:30:00.000Z",
  nextActions: [{ title: "Review 2 pending approvals", body: "Decide whether to proceed.", cta: "Open approvals", href: "/approvals" }],
  setup: [],
  work: { enabledSchedules: 0, failedJobs: null, leadReviews: 0, integrationErrors: null },
  kpis: { upcomingMeetings: { available: true as const, value: 1 } },
};

afterEach(cleanup);

describe("Overview daily briefing", () => {
  it("uses the workspace day, promotes a decision and offers a separate path to the shared thread", () => {
    render(<DailyBriefing {...briefing} data={data} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Good morning, Sam.");
    expect(screen.getByRole("link", { name: /next meeting/i }).textContent).toContain("9:30 AM");
    expect(screen.getByRole("link", { name: /next meeting/i }).textContent).toContain("Dec 27, 2026");
    expect(screen.getByRole("link", { name: "Open approvals" }).getAttribute("href")).toBe("/approvals");
    expect(screen.getByRole("link", { name: "Open AI Growth Partner" }).getAttribute("href")).toBe("/growth-partner/conversation");
  });

  it("does not claim an empty calendar on a disconnected workspace or steer a viewer to chat", () => {
    const disconnected = { upcomingMeetings: { available: false as const, reason: "Calendar not connected", value: null } };
    render(<DailyBriefing {...briefing} partner={null} data={{ ...data, nextActions: [], nextMeetingAt: null, kpis: disconnected }} />);
    expect(screen.queryByText("No meetings ahead")).toBeNull();
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["/leads", "#workspace-priorities"]);
  });

  it("avoids a lead shortcut when the viewer cannot access the lead list", () => {
    render(<DailyBriefing {...briefing} partner={null} data={{ ...data, nextActions: [], work: { ...data.work, leadReviews: null } }} />);
    expect(screen.getByRole("link", { name: "View tasks" }).getAttribute("href")).toBe("#tasks");
    expect(screen.queryByRole("link", { name: /view leads/i })).toBeNull();
  });

  it("distinguishes a failed Partner status request from a missing configuration", () => {
    render(<PartnerOverviewCard state={undefined} canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Status unavailable");
    expect(screen.queryByText("Permanent Conversation")).toBeNull();
    expect(screen.queryByText(/No active version/)).toBeNull();
  });

  it("keeps a usable history link without falsely promising a running Partner", () => {
    const state = {
      status: "configured" as const, runtimeEnabled: true, runtimeStatus: "online" as const,
      runtimeAgentInstanceId: "runtime-1", conversationId: "shared", currentVersion: 2, runtimeHealthOk: null,
    };
    const { rerender } = render(<PartnerOverviewCard state={state} canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Connection not checked yet");
    expect(screen.getByRole("link", { name: "Permanent Conversation" }).getAttribute("href")).toBe("/growth-partner/conversation");
    rerender(<PartnerOverviewCard state={{ ...state, runtimeHealthOk: true }} canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Setup check needed");
    rerender(<PartnerOverviewCard state={{ ...state, runtimeHealthOk: true }} connectionVerified canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Online");
    rerender(<PartnerOverviewCard state={{ ...state, runtimeHealthOk: true, conversationId: null }} connectionVerified canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Setup check needed");
    expect(screen.queryByRole("link", { name: "Permanent Conversation" })).toBeNull();
    rerender(<PartnerOverviewCard state={{ ...state, runtimeHealthOk: true, currentVersion: null }} connectionVerified canConfigure hasEnabledLegacyProfile={false} />);
    expect(screen.getByRole("status").textContent).toContain("Setup check needed");
  });
});
