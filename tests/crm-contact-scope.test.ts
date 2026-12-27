import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveContactsAction, assignContactsAction, countContactsAction, createContactAction, previewContactSelectionAction, tagContactsAction } from "@/app/actions/crm";
import { GET } from "@/app/api/crm/export/route";
import { AppError } from "@/server/errors";
import { myContacts, unassignedContacts, unassignedContactsHref } from "@/lib/crm/contact-view";

const m = vi.hoisted(() => ({
  actor: vi.fn(), create: vi.fn(), archive: vi.fn(), assign: vi.fn(), tag: vi.fn(), ids: vi.fn(), sql: vi.fn(),
  refresh: vi.fn(), consume: vi.fn(), csv: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: m.refresh }));
vi.mock("@/server/crm/request", () => ({ resolveCrmActor: m.actor }));
vi.mock("@/server/crm/contacts", () => ({ createContact: m.create, setContactsArchived: m.archive, assignContacts: m.assign }));
vi.mock("@/server/security/rate-limit", () => ({ consumeRateLimit: m.consume }));
vi.mock("@/server/crm/exports", () => ({ exportContactsCsv: m.csv }));
vi.mock("@/server/tenancy/context", () => ({}));
vi.mock("@/server/crm/actor", () => ({
  crmRead: (_actor: unknown, read: (db: unknown) => unknown) => read({ query: m.sql }),
  assertCan: (actor: { can: (permission: string) => boolean }, permission: string) => {
    if (!actor.can(permission)) throw new AppError("forbidden", "Permission denied.");
  },
}));
vi.mock("@/server/crm/companies", () => ({}));
vi.mock("@/server/crm/tags", () => ({ tagContacts: m.tag }));
vi.mock("@/server/crm/fields", () => ({}));
vi.mock("@/server/crm/smart-lists", () => ({}));
vi.mock("@/server/crm/notes", () => ({}));
vi.mock("@/server/crm/timeline", () => ({}));
vi.mock("@/server/crm/pipelines", () => ({}));
vi.mock("@/server/crm/opportunities", () => ({}));
vi.mock("@/server/crm/tasks", () => ({}));
vi.mock("@/server/crm/imports", () => ({}));
vi.mock("@/server/crm/permissions", () => ({}));
vi.mock("@/server/crm/workspace", () => ({}));

const workspaceId = "221a1827-35ed-4382-9b59-e83d13adb52e";
const viewerId = "54037449-d645-4373-9b25-e87331f6c623";
const other = "b3d83405-a87a-48ca-b148-05a0175abaea";
const displayed = { workspaceId, viewerId };
const member = { kind: "member", orgId: workspaceId, userId: viewerId, can: () => true };
const input = { firstName: "Test" };
const query = { filter: unassignedContacts };
const contact = (index: number) => "d30ec0a2-cd9d-4574-b8c6-" + String(index).padStart(12, "0");
const preview = { displayed, query, expectedCount: 2, visibleIds: [contact(1)] };
const request = (params: string) => new Request("https://example.invalid/api/crm/export?" + params);

beforeEach(() => {
  vi.resetAllMocks();
  m.actor.mockResolvedValue(member);
  m.ids.mockReturnValue([contact(1), contact(2)]);
  // Use the real directory filter and limit. Only the backing rows are synthetic.
  m.sql.mockImplementation(async (sql: string) => {
    if (sql.includes("from crm_custom_fields")) return { rows: [] };
    const limit = /limit (\d+)$/.exec(sql);
    if (!limit || !sql.startsWith("select c.id from contacts c")) throw new Error("Unexpected query.");
    return { rows: (m.ids() as string[]).slice(0, Number(limit[1])).map((id) => ({ id })) };
  });
  m.create.mockResolvedValue({ id: other });
  m.consume.mockResolvedValue({ allowed: true });
  m.csv.mockImplementation(async function* () { yield "Name\r\n"; });
});

describe("Displayed contact scope", () => {
  it("authorizes a member independently and keeps the server actor for the write", async () => {
    expect(await createContactAction(null, input, displayed)).toEqual({ ok: true, data: { id: other } });
    expect(m.actor).toHaveBeenCalledWith(null, "contacts.create");
    expect(m.create).toHaveBeenCalledWith(member, input);
  });

  it("keeps a legitimate agency write session scoped to its client", async () => {
    const agency = { ...member, kind: "agency", supportMode: "write" };
    m.actor.mockResolvedValue(agency);
    expect(await createContactAction(workspaceId, input, displayed)).toMatchObject({ ok: true });
    expect(m.actor).toHaveBeenCalledWith(workspaceId, "contacts.create");
    expect(m.create).toHaveBeenCalledWith(agency, input);
    expect(m.refresh).toHaveBeenCalledWith("/admin/clients/" + workspaceId + "/crm", "layout");
  });

  it("does not turn a matching client ID into permission to write in read-only support", async () => {
    m.actor.mockRejectedValue(new AppError("forbidden", "Read-only support session."));
    expect(await createContactAction(workspaceId, input, displayed)).toMatchObject({ ok: false, code: "forbidden" });
    expect(m.create).not.toHaveBeenCalled();
  });

  it.each([{ ...member, orgId: other }, { ...member, userId: other }, { ...member, kind: "agency" }])(
    "rejects changed identities or support contexts before reading or writing contacts", async (actor) => {
      m.actor.mockResolvedValue(actor);
      expect(await createContactAction(null, input, displayed)).toMatchObject({ ok: false, code: "conflict" });
      expect(await countContactsAction(null, query, displayed)).toMatchObject({ ok: false, code: "conflict" });
      expect(await archiveContactsAction(null, { displayed, ids: [other] }, true)).toMatchObject({ ok: false, code: "conflict" });
      expect(m.sql).not.toHaveBeenCalled();
      expect(m.create).not.toHaveBeenCalled();
      expect(m.archive).not.toHaveBeenCalled();
      expect(m.refresh).not.toHaveBeenCalled();
    },
  );

  it("refuses a missing displayed scope and an unbounded selection", async () => {
    // @ts-expect-error A pre-upgrade tab can still submit an older argument list.
    expect(await createContactAction(null, input)).toMatchObject({ ok: false, code: "invalid_input" });
    // @ts-expect-error Old count-only selections must not be accepted.
    expect(await archiveContactsAction(null, { displayed, query, expectedCount: 2 }, true)).toMatchObject({ ok: false, code: "conflict" });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.sql).not.toHaveBeenCalled();
    expect(m.archive).not.toHaveBeenCalled();
  });

});

async function reviewedSelection(expectedCount = 2) {
  const result = await previewContactSelectionAction(null, { ...preview, expectedCount });
  if (!result.ok) throw new Error(result.error);
  expect(Object.keys(result.data)).toEqual(["fingerprint"]);
  expect(result.data.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(m.actor).toHaveBeenCalledWith(null, "contacts.bulk");
  expect(m.refresh).not.toHaveBeenCalled();
  return { displayed, query, expectedCount, fingerprint: result.data.fingerprint };
}

describe("All matching contacts", () => {
  it("rejects a replacement outside the visible page even when the total stays the same", async () => {
    const selection = await reviewedSelection();
    m.ids.mockReturnValue([contact(1), contact(3)]);
    const conflict = { ok: false, code: "conflict" };
    expect(await archiveContactsAction(null, selection, true)).toMatchObject(conflict);
    expect(await assignContactsAction(null, selection, viewerId)).toMatchObject(conflict);
    expect(await tagContactsAction(null, selection, [other], [])).toMatchObject(conflict);
    expect(m.archive).not.toHaveBeenCalled();
    expect(m.assign).not.toHaveBeenCalled();
    expect(m.tag).not.toHaveBeenCalled();
    expect(m.refresh).not.toHaveBeenCalled();
  });

  it("refuses a stale visible page before selecting the rest", async () => {
    m.ids.mockReturnValue([contact(2), contact(3)]);
    expect(await previewContactSelectionAction(null, preview)).toMatchObject({ ok: false, code: "conflict" });
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("refuses changed totals and fetches only one extra row, including at the 5,000 contact cap", async () => {
    const selection = await reviewedSelection();
    m.ids.mockReturnValueOnce([contact(1), contact(2), contact(3)]).mockReturnValueOnce([contact(1)]);
    for (let i = 0; i < 2; i++) {
      expect(await archiveContactsAction(null, selection, true)).toMatchObject({ ok: false, code: "conflict" });
    }
    expect(m.sql).toHaveBeenCalledWith(expect.stringMatching(/limit 3$/), [workspaceId]);
    const ids = Array.from({ length: 5001 }, (_, i) => contact(i + 1));
    m.ids.mockReturnValueOnce(ids.slice(0, 5000)).mockReturnValueOnce(ids);
    const maximum = await reviewedSelection(5000);
    expect(await archiveContactsAction(null, maximum, true)).toMatchObject({ ok: false, code: "conflict" });
    expect(m.sql).toHaveBeenCalledWith(expect.stringMatching(/limit 5001$/), [workspaceId]);
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("rejects oversized previews before reading, and rechecks the current role before committing", async () => {
    expect(await previewContactSelectionAction(null, { ...preview, expectedCount: 5001 })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(m.sql).not.toHaveBeenCalled();
    const selection = await reviewedSelection();
    m.actor.mockResolvedValue({ ...member, can: (permission: string) => permission !== "contacts.bulk" });
    expect(await archiveContactsAction(null, selection, true)).toMatchObject({ ok: false, code: "forbidden" });
    expect(m.ids).toHaveBeenCalledTimes(1);
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("binds the preview to its filter, viewer and workspace even if the row IDs happen to match", async () => {
    const selection = await reviewedSelection();
    expect(await archiveContactsAction(null, { ...selection, query: {} }, true)).toMatchObject({ ok: false, code: "conflict" });
    m.actor.mockResolvedValue({ ...member, userId: other });
    expect(await archiveContactsAction(null, { ...selection, displayed: { workspaceId, viewerId: other } }, true)).toMatchObject({ ok: false, code: "conflict" });
    m.actor.mockResolvedValue({ ...member, orgId: other });
    expect(await archiveContactsAction(null, { ...selection, displayed: { workspaceId: other, viewerId } }, true)).toMatchObject({ ok: false, code: "conflict" });
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("accepts ordering changes and sends only the checked IDs to the authorized service", async () => {
    const selection = await reviewedSelection();
    m.ids.mockReturnValue([contact(2), contact(1)]);
    m.archive.mockResolvedValue({ changed: 2 });
    expect(await archiveContactsAction(null, selection, true)).toMatchObject({ ok: true, data: { changed: 2 } });
    expect(m.actor).toHaveBeenCalledWith(null, "contacts.delete");
    expect(m.archive).toHaveBeenCalledWith(member, [contact(1), contact(2)], true);
  });
});

describe("Contact export scope", () => {
  it.each(["list=bad", "org=bad", "f=bad", "owner=other", "archived=invalid", "q=one&q=two"])(
    "refuses invalid or ambiguous links before starting an export (%s)", async (params) => {
      expect((await GET(request(params))).status).toBe(400);
      expect(m.csv).not.toHaveBeenCalled();
    },
  );

  it("rejects a changed account before consuming quota or starting an export", async () => {
    const response = await GET(request(new URLSearchParams({ ...displayed, viewerId: other }).toString()));
    expect(response.status).toBe(409);
    expect(m.actor).toHaveBeenCalledWith(null, "contacts.export");
    expect(m.consume).not.toHaveBeenCalled();
    expect(m.csv).not.toHaveBeenCalled();
  });

  it("keeps the same unassigned filter and notification view as the directory", async () => {
    const filter = unassignedContactsHref("/crm").split("?")[1];
    for (const [params, expected] of [[filter, unassignedContacts], ["owner=me", myContacts]] as const) {
      const response = await GET(request(new URLSearchParams(displayed) + "&" + params));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Name");
      expect(m.csv).toHaveBeenLastCalledWith(member, expect.objectContaining({ filter: expected, archived: "exclude" }));
    }
  });
});
