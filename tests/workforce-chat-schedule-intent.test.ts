import { describe, expect, it } from "vitest";
import { isScheduleConfirmation, parseWorkforceChatScheduleIntent } from "@/lib/workforce-chat-schedule-intent";

describe("AI workforce chat schedule intent", () => {
  it("previews a weekday Zeng review without enabling or saving it", () => {
    expect(parseWorkforceChatScheduleIntent("operations_manager", "Review unresolved operational tasks every weekday at 9 AM")).toMatchObject({
      kind: "proposal",
      capability: "proactive_review",
      cadence: "weekly",
      recurrenceRule: { kind: "weekly", localTime: "09:00", weekdays: ["mon", "tue", "wed", "thu", "fri"] },
    });
  });

  it.each([
    ["Review my active Business Brain and goals", { kind: "clarification" }],
    ["Review our performance report", { kind: "proposal", capability: "performance_snapshot" }],
    ["Check our latest customer review", { kind: "proposal", capability: "reputation_review" }],
    ["Review our ratings", { kind: "proposal", capability: "reputation_review" }],
  ] as const)("uses the subject of “%s” for the Partner schedule", (prompt, expected) => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", `${prompt} every Monday at 9 AM`)).toMatchObject(expected);
  });

  it("requires a complete, role-scoped Lead Hunter assignment before proposing research", () => {
    expect(parseWorkforceChatScheduleIntent("lead_hunter", "Research 10 dental clinics in Austin every weekday at 9 AM")).toMatchObject({
      kind: "proposal",
      capability: "lead_research",
      payload: { target: "dental clinics", location: "Austin", quantity: 10 },
    });
    expect(parseWorkforceChatScheduleIntent("lead_hunter", "Research clinics every weekday at 9 AM")).toMatchObject({
      kind: "clarification",
      message: expect.stringMatching(/how many businesses to research/),
    });
    expect(parseWorkforceChatScheduleIntent("sales_assistant", "Research 10 clinics in Austin every weekday at 9 AM")).toMatchObject({
      kind: "clarification",
    });
  });

  it("lets the one Growth Partner schedule an exact research assignment and change its real run time", () => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Research 10 dental clinics in Austin every weekday at 9 AM")).toMatchObject({
      kind: "proposal",
      capability: "lead_research",
      payload: { target: "dental clinics", location: "Austin", quantity: 10 },
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my lead-hunting schedule to 2 PM")).toEqual({
      kind: "update_existing", capability: "lead_research", localTime: "14:00",
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my lead-hunting schedule to 2 PM every weekday")).toEqual({
      kind: "update_existing", capability: "lead_research", localTime: "14:00", cadence: "weekly", weekdays: ["mon", "tue", "wed", "thu", "fri"],
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our lead hunting to 2 PM–5 PM")).toEqual({
      kind: "update_existing", capability: "lead_research", localTime: "14:00", window: { startTime: "14:00", endTime: "17:00" },
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my lead-hunting schedule from 9 AM–12 PM to 2 PM–5 PM every weekday")).toEqual({
      kind: "update_existing", capability: "lead_research", localTime: "14:00", cadence: "weekly", weekdays: ["mon", "tue", "wed", "thu", "fri"], window: { startTime: "14:00", endTime: "17:00" },
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our lead hunting to 14:00–17:00")).toMatchObject({
      kind: "update_existing", localTime: "14:00", window: { startTime: "14:00", endTime: "17:00" },
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our lead hunting to 2 p.m.–5 p.m.")).toMatchObject({
      kind: "update_existing", localTime: "14:00", window: { startTime: "14:00", endTime: "17:00" },
    });
  });

  it("previews only an explicit pause or resume of the named Growth Partner research schedule", () => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Pause my lead research schedule")).toEqual({
      kind: "set_existing_enabled", capability: "lead_research", enabled: false,
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Resume our lead hunting schedule")).toEqual({
      kind: "set_existing_enabled", capability: "lead_research", enabled: true,
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Pause my schedule")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/Name the saved schedule/),
    });
    expect(parseWorkforceChatScheduleIntent("operations_manager", "Pause my lead research schedule")).toEqual({ kind: "none" });
  });

  it("lets the Growth Partner manage named read-only schedules by chat", () => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Pause my weekly performance snapshot schedule")).toEqual({
      kind: "set_existing_enabled", capability: "performance_snapshot", enabled: false,
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Resume the CRM quality review schedule")).toEqual({
      kind: "set_existing_enabled", capability: "crm_quality_review", enabled: true,
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Enable our calendar availability schedule")).toEqual({
      kind: "set_existing_enabled", capability: "appointment_availability", enabled: true,
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Enable my sales follow-up drafts schedule")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/Name the saved schedule/),
    });
  });

  it("previews changes to any named existing Growth Partner read-only schedule", () => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my performance snapshot schedule to 2 PM")).toEqual({
      kind: "update_existing", capability: "performance_snapshot", localTime: "14:00",
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our CRM quality review to 2 PM every Monday and Wednesday")).toEqual({
      kind: "update_existing", capability: "crm_quality_review", localTime: "14:00", cadence: "weekly", weekdays: ["mon", "wed"],
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change the calendar availability schedule from 9 AM to 11 AM daily")).toEqual({
      kind: "update_existing", capability: "appointment_availability", localTime: "11:00", cadence: "daily",
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our sales follow-up drafts to 10 AM")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/saved read-only schedule/),
    });
  });

  it("rejects invalid windows and future start dates without changing a schedule", () => {
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our lead hunting to 5 PM–2 PM")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/end after the start/),
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Move our lead hunting to 2–5 PM")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/Include AM\/PM/),
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my lead-hunting schedule from 9 AM–12 PM to 2 PM–5 PM starting tomorrow")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/future date/),
    });
    expect(parseWorkforceChatScheduleIntent("growth_partner", "Change my lead-hunting schedule to 2 PM starting tomorrow")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/future date/),
    });
  });

  it("maps other roles to their own scheduleable read-only reviews", () => {
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "Check calendar availability every weekday at 9 AM")).toMatchObject({
      kind: "proposal", capability: "appointment_availability", recurrenceRule: { localTime: "09:00" },
    });
    expect(parseWorkforceChatScheduleIntent("sales_assistant", "Review open opportunities daily at 10 AM")).toMatchObject({
      kind: "proposal", capability: "pipeline_review", cadence: "daily", recurrenceRule: { localTime: "10:00" },
    });
    expect(parseWorkforceChatScheduleIntent("crm_manager", "Review incomplete CRM records every Monday and Wednesday at 14:00")).toMatchObject({
      kind: "proposal", capability: "crm_quality_review", recurrenceRule: { kind: "weekly", localTime: "14:00", weekdays: ["mon", "wed"] },
    });
    expect(parseWorkforceChatScheduleIntent("performance_analyst", "Prepare our weekly performance report every Friday at 9 AM")).toMatchObject({
      kind: "proposal", capability: "performance_snapshot", cadence: "weekly", recurrenceRule: { weekdays: ["fri"], localTime: "09:00" },
    });
  });

  it("asks for missing cadence details and refuses scheduled writes", () => {
    expect(parseWorkforceChatScheduleIntent("operations_manager", "Review blocked operations every evening")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/local time/),
    });
    expect(parseWorkforceChatScheduleIntent("performance_analyst", "Prepare a weekly performance report every Friday")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/local time/),
    });
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "Book appointments every Friday at 9 AM")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/read-only reviews/),
    });
    expect(parseWorkforceChatScheduleIntent("sales_assistant", "Send follow-up emails every day at 9 AM")).toMatchObject({
      kind: "clarification", message: expect.stringMatching(/read-only reviews/),
    });
  });

  it("does not read \"every\" or \"each\" as a schedule when it means \"all of them\"", () => {
    // Found on production: "List every open time on Tuesday, November 3." was answered with "What local time should I use?" instead of reaching the employee.
    for (const [role, text] of [
      ["appointment_setter", "List every open time on Tuesday, November 3."],
      ["appointment_setter", "Show me every available time next week"],
      ["operations_manager", "Check each blocked task and tell me what needs my attention"],
      ["lead_hunter", "Review every researched lead on Friday"],
      ["crm_manager", "Find each duplicate contact on Monday"],
    ] as const) {
      expect(parseWorkforceChatScheduleIntent(role, text), text).toEqual({ kind: "none" });
    }
  });

  it("still reads a period after \"every\" or \"each\" as a schedule, and asks what is missing", () => {
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "Check calendar availability every Tuesday at 9 AM")).toMatchObject({ kind: "proposal", capability: "appointment_availability", cadence: "weekly" });
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "Check calendar availability each morning")).toMatchObject({ kind: "clarification" });
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "Check calendar availability every 2 hours")).toMatchObject({ kind: "clarification" });
    expect(parseWorkforceChatScheduleIntent("appointment_setter", "List every open time on Tuesday every week")).toMatchObject({ kind: "clarification" });
  });

  it("only treats clear confirmation phrases as schedule authorization", () => {
    expect(isScheduleConfirmation("confirm schedule")).toBe("confirm");
    expect(isScheduleConfirmation(" Confirm  this schedule. ")).toBe("confirm");
    expect(isScheduleConfirmation("Create this schedule!")).toBe("confirm");
    expect(isScheduleConfirmation("cancel schedule")).toBe("cancel");
    expect(isScheduleConfirmation("cancel this schedule.")).toBe("cancel");
    expect(isScheduleConfirmation("Discard schedule!")).toBe("cancel");
    expect(isScheduleConfirmation("yes, schedule something")).toBeNull();
  });

  it.each([
    "confirm schedule?",
    "create this schedule?!",
    "“confirm this schedule”",
    "confirm-schedule",
    "cancel schedule?",
    "discard schedule…",
  ])("asks for clarification instead of treating a question or quote as a decision (case %#)", (text) => {
    expect(isScheduleConfirmation(text)).toBeNull();
    expect(parseWorkforceChatScheduleIntent("growth_partner", text).kind).toBe("clarification");
  });

  it("checks the complete message before interpreting a schedule decision", () => {
    expect(isScheduleConfirmation("confirm schedule" + ".".repeat(2000) + "do not save")).toBeNull();
  });
});
