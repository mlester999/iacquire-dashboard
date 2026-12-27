// @vitest-environment jsdom
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { OverviewView } from "@/components/crm/views/overview-view";
import { ContactsView } from "@/components/crm/views/contacts-view";
import { ContactsWorkspace } from "@/components/crm/contacts-workspace";
import { myContacts, unassignedContacts, unassignedContactsHref } from "@/lib/crm/contact-view";
import { CRM_CAPABILITIES } from "@/lib/crm/types";
import type { CrmScope } from "@/server/crm/page";
import type { CrmActor } from "@/server/crm/actor";
import type { ContactPage, ContactRow } from "@/server/crm/directory";
import { AppError } from "@/server/errors";

const m = vi.hoisted(() => ({
  push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), list: vi.fn(), audit: vi.fn(), workspace: vi.fn(), overview: vi.fn(),
  fields: vi.fn(), create: vi.fn(), assign: vi.fn(), count: vi.fn(), touch: vi.fn(), companies: vi.fn(),
  preview: vi.fn(), archive: vi.fn(), createList: vi.fn(), updateList: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/crm/contacts", useRouter: () => m }));
vi.mock("next/link", () => ({
  default: ({ prefetch: _prefetch, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { prefetch?: boolean }) => <a {...props} />,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/crm/record-panels", () => ({ TaskList: () => null }));
vi.mock("@/components/crm/priority/priority-ui", () => ({ PriorityBadge: () => null }));
vi.mock("@/components/ui/overlays", () => {
  const panel = ({ open, title, children, footer }: React.PropsWithChildren<{ open: boolean; title: string; footer?: React.ReactNode }>) =>
    open ? <div role="dialog" aria-label={title}>{children}{footer}</div> : null;
  const hidden = () => null;
  return {
    Dialog: panel, Sheet: panel, Menu: hidden, MenuContent: hidden, MenuItem: hidden,
    MenuLabel: hidden, MenuTrigger: hidden, Segmented: hidden, Switch: hidden,
  };
});
vi.mock("@/app/actions/crm", () => ({
  createContactAction: m.create, assignContactsAction: m.assign, countContactsAction: m.count,
  searchCompaniesAction: m.companies, archiveContactsAction: m.archive, previewContactSelectionAction: m.preview, createSmartListAction: m.createList,
  pinSmartListAction: vi.fn(), tagContactsAction: vi.fn(), updateSmartListAction: m.updateList,
}));
vi.mock("@/server/crm/workspace", () => ({ getWorkspace: m.workspace }));
vi.mock("@/server/crm/overview", () => ({ getCrmOverview: m.overview }));
vi.mock("@/server/crm/directory", () => ({ listContacts: m.list }));
vi.mock("@/server/crm/actor", () => ({ auditSupportView: m.audit, crmRead: (_actor: unknown, read: (db: unknown) => unknown) => read({}) }));
vi.mock("@/server/crm/smart-lists", () => ({ listSmartLists: async () => [], touchSmartList: m.touch }));
vi.mock("@/server/crm/contacts", () => ({ listAssignableMembers: async () => [] }));
vi.mock("@/server/crm/fields", () => ({ listCustomFields: m.fields }));
vi.mock("@/server/crm/tags", () => ({ listTags: async () => [] }));
vi.mock("@/server/crm/pipelines", () => ({ listPipelines: async () => [] }));

const displayed = { workspaceId: "221a1827-35ed-4382-9b59-e83d13adb52e", viewerId: "54037449-d645-4373-9b25-e87331f6c623" };
const actor: CrmActor = {
  kind: "member", orgId: displayed.workspaceId, userId: displayed.viewerId, orgName: "Test workspace",
  timezone: "UTC", agentId: null, apiKeyId: null, supportSessionId: null, supportMode: null,
  label: "Test member", can: () => true,
};
const scope: CrmScope = {
  base: "/crm", orgId: null, agency: false, readOnly: false, userId: displayed.viewerId, timezone: "UTC", currency: "USD",
  can: { "contacts.view": true, "contacts.edit": true, "contacts.create": true, "contacts.assign": true, "contacts.bulk": true,
    "contacts.delete": true, "contacts.export": true, "sales.view": true, "companies.view": true },
};
const row: ContactRow = {
  id: "b3d83405-a87a-48ca-b148-05a0175abaea", displayName: "Test Contact", email: "test@example.invalid", phone: null,
  leadStatus: "new", leadScore: null, priorityLabel: null, priorityScore: null, prioritySource: null,
  source: "Demo", createdVia: "manual", city: null, country: null, createdAt: "2026-01-12T09:00:00Z", lastActivityAt: null,
  archived: false, owner: null, company: null, tags: [], fields: {},
};
const page: ContactPage = { page: 1, pageSize: 1, total: 2, rows: [row], smartList: null };
const props: React.ComponentProps<typeof ContactsWorkspace> = {
  displayed, scope, page, lists: [], tags: [], fields: [], members: [], pipelines: [],
  state: { list: null, filter: null, q: "", archived: "exclude", sort: null, dir: "desc", page: 1, columns: ["lead_status", "owner", "source"], cols: null },
};
const savedList: typeof props.lists[number] = {
  id: "e6645340-b21c-41f3-8ab3-84ec64373428", entity: "contact", name: "Team leads", filter: myContacts,
  description: null, folderId: null, folderName: null, columns: [], sort: {}, visibility: "team",
  ownerUserId: displayed.viewerId, ownerName: "Team member", isDefault: false, pinned: false, lastUsedAt: null,
  mine: true, updatedAt: "2026-12-27T00:00:00Z",
};
const overview = {
  counts: { contacts: 2, unassigned: 1, companies: 1, tags: 0, customFields: 0, smartLists: 0, newThisWeek: 2 },
  tasks: { overdue: 0, upcoming: 1 }, myTasks: [], activity: [],
  pipeline: { id: "p", name: "Sales", stages: [{ id: "s", name: "Qualified", count: 1 }] },
  deals: { open: 1, openValue: [], wonThisMonth: 0, wonValueThisMonth: [] },
};
const capabilities = Object.fromEntries(CRM_CAPABILITIES.map((key) => [key, "native"]));
const href = (name: RegExp | string) => screen.getByRole("link", { name }).getAttribute("href");

beforeEach(() => {
  vi.resetAllMocks();
  m.fields.mockResolvedValue([]);
  m.workspace.mockResolvedValue({ capabilities });
  m.overview.mockResolvedValue(overview);
  m.list.mockResolvedValue(page);
  m.count.mockResolvedValue({ ok: true, data: 0 });
  m.preview.mockResolvedValue({ ok: true, data: { fingerprint: "a".repeat(64) } });
});
afterEach(cleanup);

describe("CRM overview", () => {
  it("links to the matching contacts, all open deals, and the stage in the current client context", async () => {
    const base = "/admin/clients/" + displayed.workspaceId + "/crm";
    render(await OverviewView({ actor: { ...actor, kind: "agency" }, scope: { ...scope, base, agency: true, readOnly: true } }));
    expect(href("Review unassigned")).toBe(unassignedContactsHref(base));
    expect(href(/^Unassigned/)).toBe(unassignedContactsHref(base));
    expect(href(/^Open deals/)).toBe(base + "/opportunities?status=open");
    expect(href(/^Qualified/)).toBe(base + "/opportunities?pipeline=p&stage=s&status=open");
    expect(screen.queryByText("My tasks")).toBeNull();
    expect(screen.queryByText("Choose who will handle the next follow-up.")).toBeNull();
  });

  it("prioritizes team overdue work over upcoming tasks", async () => {
    m.overview.mockResolvedValue({ ...overview, tasks: { overdue: 1, upcoming: 2 } });
    render(await OverviewView({ actor, scope }));
    expect(href("Review overdue tasks")).toBe("/crm/tasks?view=overdue");
    expect(href("View my tasks")).toBe("/crm/tasks?view=mine");
  });

  it("hides unavailable sales metrics and avoids setup claims for a role without contacts", async () => {
    m.overview.mockResolvedValue({ ...overview, counts: { ...overview.counts, contacts: null, unassigned: null } });
    render(await OverviewView({ actor, scope: { ...scope, can: {} } }));
    expect(screen.queryByText("Set up your CRM")).toBeNull();
    expect(screen.queryByText("Open deals")).toBeNull();
    expect(screen.queryByText("Smart Lists")).toBeNull();
  });

  it("offers setup only for actions the person can complete", async () => {
    m.overview.mockResolvedValue({ ...overview, counts: { ...overview.counts, contacts: 0, unassigned: 0 } });
    render(await OverviewView({ actor, scope }));
    expect(href(/^Add a contact/)).toBe("/crm/contacts");
    expect(screen.queryByText("Import a spreadsheet")).toBeNull();
  });

  it("does not show stale native sales or contact counts for GoHighLevel-owned data", async () => {
    m.workspace.mockResolvedValue({ capabilities: { ...capabilities, contacts: "ghl", opportunities: "ghl" } });
    render(await OverviewView({ actor, scope }));
    expect(screen.queryByText("Open deals")).toBeNull();
    expect(screen.queryByText("Open board")).toBeNull();
    expect(screen.queryByText("Unassigned")).toBeNull();
    expect(screen.queryByText("CRM provider settings")).toBeNull();
  });
});

describe("Contact directory", () => {
  it.each([{ list: "broken" }, { f: "invalid" }, { q: ["first", "second"] }, { archived: "all" }])(
    "keeps malformed views from widening to the full contact list", async (searchParams) => {
      render(await ContactsView({ actor, scope, searchParams }));
      expect(screen.getByRole("alert").textContent).toContain("unavailable");
      expect(href("View all contacts")).toBe("/crm/contacts");
      expect(m.list).not.toHaveBeenCalled();
      expect(screen.queryByText("Export")).toBeNull();
    },
  );

  it("keeps an unavailable saved list separate from the default view", async () => {
    m.list.mockRejectedValue(new AppError("not_found", "List unavailable."));
    render(await ContactsView({ actor, scope, searchParams: { list: row.id } }));
    expect(screen.getByRole("alert").textContent).toContain("List unavailable.");
    expect(m.list).toHaveBeenCalledTimes(1);
    expect(m.touch).not.toHaveBeenCalled();
  });

  it("honors assignment notification links and exports the same visible selection", async () => {
    render(await ContactsView({ actor, scope, searchParams: { owner: "me" } }));
    expect(m.list).toHaveBeenCalledWith(actor, expect.objectContaining({ filter: myContacts }), expect.anything());
    expect(screen.getByRole("heading", { name: "My contacts" })).toBeTruthy();
    const params = new URL(href("Export")!, "https://example.invalid").searchParams;
    expect(params.get("workspaceId")).toBe(displayed.workspaceId);
    expect(params.get("viewerId")).toBe(displayed.viewerId);
    expect(params.get("f")).toBeTruthy();
  });

  it("drops an open all-matching confirmation when only the filter changes", async () => {
    const view = render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByText("Select all 2 matching"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    expect(screen.getByRole("dialog", { name: "Archive 2 contacts?" })).toBeTruthy();
    view.rerender(<ContactsWorkspace {...props} state={{ ...props.state, filter: unassignedContacts }} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByLabelText("Bulk actions")).toBeNull();
    expect((screen.getByLabelText("Select Test Contact") as HTMLInputElement).checked).toBe(false);
  });

  it("waits for the visible page to be verified and clears a stale confirmation after a conflict", async () => {
    m.archive.mockResolvedValue({ ok: false, code: "conflict", error: "The matching contacts changed." });
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByText("Select all 2 matching"));
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(m.preview).toHaveBeenCalledWith(null, { displayed, expectedCount: 2, visibleIds: [row.id], query: expect.anything() });
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    const dialog = screen.getByRole("dialog", { name: "Archive 2 contacts?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Archive" }));
    expect(m.archive).toHaveBeenCalledWith(null, {
      displayed, expectedCount: 2, query: expect.anything(), fingerprint: "a".repeat(64),
    }, true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByLabelText("Bulk actions")).toBeNull();
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });

  it("does not fall back to updating the current page after a preview fails", async () => {
    m.preview.mockRejectedValue(new Error("offline"));
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByText("Select all 2 matching"));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn’t verify");
    for (const name of ["Archive", "Assign", "Tags"]) expect(screen.queryByRole("button", { name })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh contacts" }));
    expect(screen.queryByLabelText("Bulk actions")).toBeNull();
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });

  it("discards an out-of-order preview response when the user cancels", async () => {
    let finish!: (result: unknown) => void;
    m.preview.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByLabelText("Select all on this page"));
    fireEvent.click(screen.getByText("Select all 2 matching"));
    expect(screen.getByRole("status").textContent).toContain("Checking all 2");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => { finish({ ok: true, data: { fingerprint: "a".repeat(64) } }); });
    expect(screen.queryByLabelText("Bulk actions")).toBeNull();
    expect((screen.getByLabelText("Select Test Contact") as HTMLInputElement).checked).toBe(false);
  });

  it("allows a single self-assignment while withholding bulk controls from a rep", async () => {
    m.assign.mockResolvedValue({ ok: true, data: { changed: 1 } });
    render(<ContactsWorkspace {...props} scope={{ ...scope, can: { "contacts.edit": true, "contacts.view": true } }} />);
    expect(screen.queryByLabelText("Select all on this page")).toBeNull();
    fireEvent.click(screen.getByLabelText("Select Test Contact"));
    fireEvent.click(screen.getByRole("button", { name: "Assign to me" }));
    await waitFor(() => expect(m.assign).toHaveBeenCalledWith(null, { displayed, ids: [row.id] }, displayed.viewerId));
    expect(screen.queryByText("New contact")).toBeNull();
  });

  it("offers no write controls or bulk downloads for a read-only GoHighLevel directory", async () => {
    m.workspace.mockResolvedValue({ capabilities: { ...capabilities, contacts: "ghl" } });
    render(await ContactsView({ actor, scope, searchParams: {} }));
    expect(screen.getByRole("note").textContent).toContain("read-only");
    expect(screen.queryByLabelText("Select Test Contact")).toBeNull();
    expect(screen.queryByText("New contact")).toBeNull();
    expect(screen.queryByText("Export")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.queryByText("Save as Smart List")).toBeNull();
  });

  it("expands mobile contact details without triggering row navigation", () => {
    render(<ContactsWorkspace {...props} />);
    const summary = screen.getByText("Details for Test Contact").closest("summary")!;
    fireEvent.click(summary);
    expect(summary.closest("details")!.open).toBe(true);
    expect(summary.closest("details")!.textContent).toContain("Demo");
    expect(m.push).not.toHaveBeenCalled();
  });

  it.each([
    { q: "Cora" }, { archived: "only" as const }, { archived: "include" as const }, { list: savedList.id },
  ])("reviews the actual saved audience before dropping a view constraint %o", async (extra) => {
    m.count.mockResolvedValue({ ok: true, data: 82 });
    m.createList.mockResolvedValue({ ok: true, data: { id: "saved" } });
    const parent = "list" in extra ? { ...savedList, mine: false } : null;
    render(<ContactsWorkspace {...props} lists={parent ? [parent] : []} page={{ ...page, smartList: parent }}
      state={{ ...props.state, filter: unassignedContacts, ...extra }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    expect(screen.queryByRole("button", { name: "Save as Smart List" })).toBeNull();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review Smart List" }));
    const save = screen.getByRole("button", { name: "Save as Smart List" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(await screen.findByText("82 contacts match", {}, { timeout: 4000 })).toBeTruthy();
    expect(m.count).toHaveBeenLastCalledWith(null, {
      smartListId: null, archived: "exclude", filter: unassignedContacts, search: undefined,
    }, displayed);
    fireEvent.click(save);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Unassigned leads" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(m.push).toHaveBeenCalledWith("/crm/contacts?list=saved"));
    expect(m.createList).toHaveBeenCalledWith(null, expect.objectContaining({ filter: unassignedContacts, visibility: "private" }), displayed);
  });

  it("does not overwrite a searched list if its full audience count failed", async () => {
    m.count.mockRejectedValue(new Error("disconnected"));
    render(<ContactsWorkspace {...props} lists={[savedList]} page={{ ...page, smartList: savedList }}
      state={{ ...props.state, list: savedList.id, q: "Jay" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.queryByRole("button", { name: "Save to list" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review Smart List" }));
    expect(await screen.findByText(/Count unavailable/, {}, { timeout: 4000 })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save to list" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back to current view" }));
    expect(screen.getByRole("button", { name: "Apply without saving" })).toBeTruthy();
    expect(m.updateList).not.toHaveBeenCalled();
  });

  it("keeps a direct save path for a filter with no additional scope", () => {
    render(<ContactsWorkspace {...props} state={{ ...props.state, filter: unassignedContacts }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save as Smart List" }));
    expect(screen.getByRole("dialog", { name: "Save as Smart List" })).toBeTruthy();
  });

  it("stops an incomplete filter from silently becoming an unrestricted view", () => {
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
    expect(screen.getByText(/Complete or remove/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save as Smart List" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("distinguishes an unavailable count from zero matches", async () => {
    m.count.mockRejectedValue(new Error("disconnected"));
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    expect(await screen.findByText(/Count unavailable/, {}, { timeout: 3000 })).toBeTruthy();
    expect(m.count).toHaveBeenCalledWith(null, expect.anything(), displayed);
  });

  it("does not repeatedly retry a failed company lookup while the field stays open", async () => {
    vi.useFakeTimers();
    try {
      m.companies.mockRejectedValue(new Error("disconnected"));
      render(<ContactsWorkspace {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "New contact" }));
      fireEvent.focus(screen.getByRole("combobox", { name: "Company" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(screen.getByRole("alert").textContent).toContain("load companies");
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(m.companies).toHaveBeenCalledTimes(1);
      expect(m.companies).toHaveBeenCalledWith(null, "", displayed);
    } finally {
      vi.useRealTimers();
    }
  });

  it("links to the duplicate phone even when a different email was entered", async () => {
    m.create.mockResolvedValue({ ok: false, code: "conflict", error: "+12025550123 already belongs to another contact." });
    render(<ContactsWorkspace {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "New contact" }));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sample@example.invalid" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "+12025550123" } });
    fireEvent.click(screen.getByRole("button", { name: "Add contact" }));
    await screen.findByRole("alert");
    expect(href("Check contacts in a new tab")).toBe("/crm/contacts?q=%2B12025550123");
  });

  it("preserves required field guidance and the entire draft after an unconfirmed save", async () => {
    m.fields.mockResolvedValue([{ id: "region", key: "region", label: "Region", type: "text", options: [], required: true, helpText: "Choose a region." }]);
    m.create.mockRejectedValue(new Error("disconnected"));
    render(await ContactsView({ actor, scope, searchParams: {} }));
    fireEvent.click(screen.getByRole("button", { name: "New contact" }));
    const region = screen.getByLabelText("Region") as HTMLInputElement;
    expect(region.getAttribute("aria-required")).toBe("true");
    expect(screen.getByText("Choose a region.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("First name"), { target: { value: "Sample" } });
    const add = screen.getByRole("button", { name: "Add contact" }) as HTMLButtonElement;
    fireEvent.click(add);
    expect(m.create).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Region is required.");
    expect(document.activeElement).toBe(region);
    fireEvent.change(region, { target: { value: "East" } });
    fireEvent.click(add);
    expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm");
    expect(m.create).toHaveBeenCalledWith(null, expect.objectContaining({ customFields: { region: "East" } }), displayed);
    expect(add.disabled).toBe(false);
    expect(region.value).toBe("East");
    expect(href("Check contacts in a new tab")).toBe("/crm/contacts?q=Sample");
  });
});
