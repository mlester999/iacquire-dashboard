import { z } from "zod";
import { decodeFilter, encodeFilter } from "./filter-codec";
import type { FilterGroup } from "./filters";

// Detects a stale tab. The server separately resolves and authorizes the current actor.
export const contactViewIdentity = z.object({ workspaceId: z.string().uuid(), viewerId: z.string().uuid() }).strict();
export type ContactViewIdentity = z.infer<typeof contactViewIdentity>;

export const myContacts: FilterGroup = { op: "and", conditions: [{ field: "owner", op: "is_me" }] };
export const unassignedContacts: FilterGroup = { op: "and", conditions: [{ field: "owner", op: "is_unassigned" }] };

export function unassignedContactsHref(base: string) {
  return `${base}/contacts?f=${encodeFilter(unassignedContacts)}`;
}

const viewParams = z.object({
  list: z.string().uuid().optional(),
  owner: z.literal("me").optional(), // Existing bulk-assignment notification links.
  archived: z.enum(["exclude", "include", "only"]).default("exclude"),
  f: z.string().min(1).optional(),
  q: z.string().trim().max(120).default(""),
});

/** The directory and export must agree on the audience. An invalid link never means "all". */
export function parseContactView(params: Record<string, string | string[] | undefined>) {
  const result = viewParams.safeParse(params);
  if (!result.success) return null;
  const { list, owner, archived, f, q } = result.data;
  if (owner && f) return null;
  const filter = owner ? myContacts : decodeFilter(f);
  if (f && !filter) return null;
  return { list: list ?? null, filter, archived, q };
}
