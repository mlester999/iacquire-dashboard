import type { WorkforceRoleKey } from "@/lib/agents";
import { addDays, isValidTimeZone, weekdayOf, zonedDate } from "@/lib/calendars/slots";
import { taskDateCandidates } from "@/lib/crm/task-dates";

export type WorkforceChatTaskIntent =
  | { kind: "none" }
  | { kind: "clarification"; message: string }
  | { kind: "proposal"; title: string; dueDate: string; dueAt: string; timezone: string; contactName: string | null }
  | { kind: "confirm" }
  | { kind: "cancel" };

const NONE: WorkforceChatTaskIntent = { kind: "none" };
const CLARIFY = "Tell me what the follow-up task should be and when it’s due. Try “Create a task to call Maya about the estimate tomorrow at 9:30 AM.” No task was created.";
const TASK_PREFIX = /^(?:please\s+)?(?:schedule|create|add|set\s+up)\s+(?:(?:a|an|the)\s+)?(?:(?:new|follow[\s-]?up)\s+)*(?:crm\s+)?(?:task|to-?do)\b/i;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function validIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() + 1 === Number(match[2]) && date.getUTCDate() === Number(match[3]);
}

function resolveDueDate(value: string, today: string): string | null {
  const clean = value.trim().toLowerCase();
  if (clean === "today") return today;
  if (clean === "tomorrow") return addDays(today, 1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return validIsoDate(clean) ? clean : null;
  const named = /^(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(clean);
  if (!named) return null;
  const target = WEEKDAYS.indexOf(named[2]!);
  const current = weekdayOf(today);
  if (named[1] === "this") {
    const mondayOffset = current === 0 ? -6 : 1 - current;
    return addDays(today, mondayOffset + (target === 0 ? 6 : target - 1));
  }
  let delta = (target - current + 7) % 7;
  if (delta === 0) delta = 7;
  return addDays(today, delta);
}

// Read one clock time next to the date. Never leave a time in the title and
// quietly replace it with the default due time.
function taskClock(before: string, after: string) {
  const leading = after.match(/^,?\s*(?:(?:at|by)\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?(?=$|[ ,.!?])/i);
  const trailing = before.match(/\b(?:at|by)\s+(\d{1,2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?,?$/i);
  if (leading && trailing) return null;
  const match = leading ?? trailing;
  let clock = "17:00";
  if (match) {
    let hour = Number(match[1]);
    const minute = Number(match[2] ?? 0);
    if (minute > 59) return null;
    if (match[3]) {
      if (hour < 1 || hour > 12) return null;
      hour = hour % 12 + (match[3].toLowerCase() === "p" ? 12 : 0);
    } else if (!match[2] || match[1]!.length !== 2 || hour > 23) {
      return null;
    }
    clock = String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
  }
  const left = trailing ? before.slice(0, trailing.index) : before;
  const right = leading ? after.slice(leading[0].length).replace(/^[,.]\s*/, "") : after;
  const details = [left.trim(), right.trim()].filter(Boolean).join(" ");
  if (/\b(?:at|by)\s+\d|\b\d{1,2}(?::\d|\s*[ap]\.?m\b)|\b(?:noon|midnight|morning|afternoon|evening|tonight)\b/i.test(details)) return null;
  if (match && /^(?:[+-]\d|(?:utc|gmt|[ecmp][ds]t|bst|ist|cet|cest|pht|sgt|aest|aedt|or|to)\b|\w+\/\w+)/i.test(right.trim())) return null;
  return { clock, details };
}

/** Parses a deliberately narrow chat request for an internal task; confirmation is always separate. */
export function parseWorkforceChatTaskIntent(
  role: WorkforceRoleKey,
  content: string,
  options: { now?: Date; timeZone: string },
): WorkforceChatTaskIntent {
  if (role !== "growth_partner") return NONE;
  const text = content.replace(/\s+/g, " ").trim();
  if (/^(?:please\s+)?confirm\s+(?:the\s+)?(?:follow[\s-]?up\s+)?task[.!]?$/i.test(text)) return { kind: "confirm" };
  if (/^(?:please\s+)?cancel\s+(?:the\s+)?(?:follow[\s-]?up\s+)?task[.!]?$/i.test(text)) return { kind: "cancel" };
  if (/^(?:please )?(?:confirm|cancel) (?:the )?(?:follow ?up )?task$/i.test(text.replace(/[^\p{L}\p{N}]+/gu, " ").trim())) {
    return { kind: "clarification", message: "No task was created. Ask for a fresh preview and use the exact confirmation shown." };
  }
  const prefix = text.match(TASK_PREFIX);
  if (!prefix) return NONE;
  if (!isValidTimeZone(options.timeZone)) return { kind: "clarification", message: "I couldn't verify the workspace time zone, so I didn't prepare a task. Ask an owner or admin to check workspace settings." };

  const withoutIsoDates = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "");
  if (/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/.test(withoutIsoDates)) {
    return { kind: "clarification", message: "Give a weekday or a date in YYYY-MM-DD format so the month and day are clear. No task was created." };
  }
  const dateMatches = [...text.matchAll(/\b(?:(?:due(?:\s+on)?|for|by|on)\s+)?(today|tomorrow|(?:(?:next|this)\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)|\d{4}-\d{2}-\d{2})\b/gi)];
  if (dateMatches.length !== 1) return { kind: "clarification", message: CLARIFY };
  const dateMatch = dateMatches[0]!;
  const now = (options.now ?? new Date()).getTime();
  const today = zonedDate(now, options.timeZone);
  const dueDate = resolveDueDate(dateMatch[1]!, today);
  if (!dueDate || dueDate < today) return { kind: "clarification", message: "Give a future weekday or a valid date in YYYY-MM-DD format. No task was created." };

  const dateStart = dateMatch.index ?? 0;
  const parsed = taskClock(text.slice(prefix[0].length, dateStart).trim(), text.slice(dateStart + dateMatch[0].length).trim());
  if (!parsed) return { kind: "clarification", message: `Give one exact time in ${options.timeZone}, such as “tomorrow at 9:30 AM” or “Friday at 14:00”. No task was created.` };
  let details = parsed.details;
  details = details.replace(/\b(?:due(?:\s+on)?|for|by|on)\s*$/i, "").trim();
  details = details.replace(/^(?:(?:to|titled|called|named)\s+|[:\-]\s*)/i, "").replace(/^['“`]+|['”`]+$/g, "").trim();
  let contactName: string | null = null;
  const contact = details.match(/\s+(?:for|with)\s+contact(?:\s+(.+))?$/i);
  if (contact) {
    contactName = (contact[1] ?? "").replace(/^['“`]+|['”`]+$/g, "").trim();
    details = details.slice(0, contact.index).trim();
  }
  const title = details.replace(/[.!?]+$/, "").trim();
  if (!title || title.length > 200 || /^(?:a\s+)?(?:follow[\s-]?up\s+)?task$/i.test(title)) {
    return { kind: "clarification", message: CLARIFY };
  }
  if (contactName !== null && (!contactName || contactName.length > 80)) {
    return { kind: "clarification", message: "Give one exact CRM contact name after “for contact”. No task was created." };
  }
  const candidates = taskDateCandidates(`${dueDate}T${parsed.clock}`, options.timeZone);
  if (candidates.length !== 1) {
    return { kind: "clarification", message: `That time ${candidates.length === 0 ? "doesn’t exist" : "occurs twice"} in ${options.timeZone} on that date. Choose a different time. No task was created.` };
  }
  const dueAt = candidates[0]!;
  if (Date.parse(dueAt) <= now) {
    return { kind: "clarification", message: "The due time has already passed. Give a later time or date. No task was created." };
  }
  return {
    kind: "proposal",
    title,
    dueDate,
    dueAt,
    timezone: options.timeZone,
    contactName,
  };
}
