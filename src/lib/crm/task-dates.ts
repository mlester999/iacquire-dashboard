import { isValidTimeZone, offsetMinutes, zonedParts } from "@/lib/calendars/slots";

const pad = (n: number) => String(n).padStart(2, "0");

function taskWallTime(at: number, timeZone: string): string {
  const { year, month, day, hour, minute } = zonedParts(at, timeZone);
  return `${String(year).padStart(4, "0")}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`;
}

/** The exact UTC instants for a workspace minute. A gap has none and a repeated minute has two. */
export function taskDateCandidates(value: string, timeZone: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !isValidTimeZone(timeZone)) return [];
  const wall = Date.parse(value + ":00Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== value) return [];
  // Compare both sides of a transition. An offset change need not be a full hour.
  const offsets = new Set([-36, 0, 36].map((hours) => offsetMinutes(wall + hours * 3_600_000, timeZone)));
  return [...offsets]
    .map((offset) => wall - offset * 60_000)
    .filter((instant) => taskWallTime(instant, timeZone) === value)
    .sort((a, b) => a - b)
    .map((instant) => new Date(instant).toISOString());
}

export type TaskDateDraft = { value: string; occurrence?: string };

/** An omitted field keeps the exact original instant and, for reminders, its delivery state. */
export function taskDateField(timeZone: string, saved: string | null, draft?: TaskDateDraft) {
  const validZone = isValidTimeZone(timeZone);
  const old = saved ? Date.parse(saved) : NaN;
  const initial = validZone && Number.isFinite(old) ? taskWallTime(old, timeZone) : "";
  const value = draft?.value ?? initial;
  const options = taskDateCandidates(value, timeZone);
  const original = options.find((iso) => Math.floor(old / 60_000) === Date.parse(iso) / 60_000);
  const selected = !value ? undefined : options.length === 1 ? options[0] : draft?.occurrence ?? original;
  const error = !validZone && (value || saved)
    ? "Check the workspace time zone before setting a time."
    : value && !options.length
      ? "That local time does not exist. Choose a different time."
      : value && (!selected || !options.includes(selected))
        ? "That time occurs twice. Choose the first or second occurrence."
        : null;
  const change = !draft || error || (value === initial && selected === original)
    ? undefined
    : selected ?? null;
  return { value, options, selected, error, change };
}

export function taskDateOffset(iso: string, timeZone: string): string {
  const offset = offsetMinutes(Date.parse(iso), timeZone);
  return `UTC${offset < 0 ? "−" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}
