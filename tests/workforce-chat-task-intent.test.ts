import { describe, expect, it } from "vitest";
import { parseWorkforceChatTaskIntent } from "@/lib/workforce-chat-task-intent";

const now = new Date("2026-11-16T15:00:00.000Z");

describe("Growth Partner chat task intent", () => {
  it("resolves Friday in the workspace timezone and keeps task creation separate from confirmation", () => {
    const intent = parseWorkforceChatTaskIntent(
      "growth_partner",
      "Schedule a follow-up task to call Maya about the roof estimate for Friday",
      { now, timeZone: "America/Chicago" },
    );
    expect(intent).toMatchObject({ kind: "proposal", title: "call Maya about the roof estimate", dueDate: "2026-11-20", timezone: "America/Chicago" });
    if (intent.kind === "proposal") {
      expect(intent.dueAt).toBe("2026-11-20T23:00:00.000Z");
    }
  });

  it("asks for a title when the request only says to schedule a task for Friday", () => {
    const intent = parseWorkforceChatTaskIntent("growth_partner", "Schedule a follow-up task for Friday", { now, timeZone: "UTC" });
    expect(intent.kind).toBe("clarification");
    expect(intent.kind === "clarification" && intent.message).toMatch(/what the follow-up task should be/i);
  });

  it("requires a single unambiguous future date and supports an exact optional contact", () => {
    expect(parseWorkforceChatTaskIntent("growth_partner", "Create a task called Call about quote for 03/04", { now, timeZone: "UTC" })).toMatchObject({ kind: "clarification" });
    expect(parseWorkforceChatTaskIntent("growth_partner", "Create a task to review the quote for 2026-11-20 for contact Maya Chen", { now, timeZone: "UTC" })).toMatchObject({
      kind: "proposal",
      title: "review the quote",
      dueDate: "2026-11-20",
      contactName: "Maya Chen",
    });
  });

  it("recognizes explicit confirm/cancel replies and ignores other roles", () => {
    expect(parseWorkforceChatTaskIntent("growth_partner", "confirm task", { now, timeZone: "UTC" })).toEqual({ kind: "confirm" });
    expect(parseWorkforceChatTaskIntent("growth_partner", "cancel follow-up task", { now, timeZone: "UTC" })).toEqual({ kind: "cancel" });
    expect(parseWorkforceChatTaskIntent("operations_manager", "confirm task", { now, timeZone: "UTC" })).toEqual({ kind: "none" });
  });

  it.each([
    ["tomorrow at 9:30 AM", "2026-11-17T15:30:00.000Z"],
    ["at 4pm tomorrow", "2026-11-17T22:00:00.000Z"],
    ["tomorrow by 14:15", "2026-11-17T20:15:00.000Z"],
    ["tomorrow 12 AM", "2026-11-17T06:00:00.000Z"],
    ["on Friday at 12:00 PM", "2026-11-20T18:00:00.000Z"],
    ["2026-11-21 at 00:30", "2026-11-21T06:30:00.000Z"],
  ])("keeps the requested time out of the title and uses the workspace clock for %s", (when, dueAt) => {
    expect(parseWorkforceChatTaskIntent("growth_partner", `Create a task to review the estimate ${when} for contact Maya Chen`, {
      now, timeZone: "America/Chicago",
    })).toMatchObject({ kind: "proposal", title: "review the estimate", contactName: "Maya Chen", dueAt });
  });

  it.each([
    "tomorrow at 9", "tomorrow morning", "tomorrow by 26:00", "tomorrow at 3:71 PM",
    "tomorrow at 9 AM or 10 AM", "tomorrow at 10 AM PST", "tomorrow at 3:00",
    "today at 08:00", "tomorrow at 9:00 AM for contact", "2027-03-14 at 02:30", "2027-11-07 at 01:30",
  ])("requests clarification instead of guessing a due time for %s", (when) => {
    expect(parseWorkforceChatTaskIntent("growth_partner", `Create a task to review the estimate ${when}`, {
      now, timeZone: "America/Chicago",
    }).kind).toBe("clarification");
  });

  it.each(["confirm task?", "“confirm task”", "please cancel the task?"])("does not treat %s as a decision", (content) => {
    expect(parseWorkforceChatTaskIntent("growth_partner", content, { now, timeZone: "UTC" }).kind).toBe("clarification");
  });
});
