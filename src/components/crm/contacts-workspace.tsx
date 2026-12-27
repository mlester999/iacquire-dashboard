"use client";

import * as React from "react";
import { PriorityBadge } from "@/components/crm/priority/priority-ui";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Archive, ArrowDownUp, ChevronDown, Columns3, Download, Filter, Pin, Plus, Save, Search, Star, Tag, UserCheck, Users, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, Card, EmptyState, Field, Input, Select } from "@/components/ui/primitives";
import { Dialog, Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger, Sheet } from "@/components/ui/overlays";
import { cn } from "@/lib/utils";
import { archiveContactsAction, assignContactsAction, countContactsAction, createSmartListAction, pinSmartListAction, previewContactSelectionAction, tagContactsAction, updateSmartListAction } from "@/app/actions/crm";
import { FilterBuilder, completeFilter, describeFilter, useFilterFields, type FilterOptions } from "@/components/crm/filter-builder";
import { ContactFormDialog } from "@/components/crm/contact-form-dialog";
import { displayFieldValue, type FieldDef } from "@/components/crm/field-input";
import { Avatar, ConfirmDialog, LeadStatusBadge, Pagination, TagChip, useCrmAction } from "@/components/crm/ui";
import { useUrlSearch } from "@/components/crm/url-search";
import { CONTACT_COLUMN_LABELS, CONTACT_COLUMNS, CONTACT_SORT_LABELS, CONTACT_SORTS, EMPTY_FILTER, type FilterGroup } from "@/lib/crm/filters";
import { CREATED_VIA_LABELS, formatPhone } from "@/lib/crm/types";
import { encodeFilter } from "@/lib/crm/filter-codec";
import type { ContactPage } from "@/server/crm/directory";
import type { SmartListView } from "@/server/crm/smart-lists";
import type { CrmScope } from "@/server/crm/page";
import { RelativeTime } from "@/components/crm/relative-time";
import { myContacts, unassignedContacts, type ContactViewIdentity } from "@/lib/crm/contact-view";

interface State {
  list: string | null;
  filter: FilterGroup | null;
  q: string;
  archived: "exclude" | "only" | "include";
  sort: string | null;
  dir: "asc" | "desc";
  page: number;
  columns: string[];
  /** The raw column list from the URL, if the person chose columns. */
  cols: string | null;
}

const encode = encodeFilter;
const compactTool = "max-sm:flex-auto max-sm:gap-1 max-sm:px-2 max-sm:text-[13px]";
type BulkPreview = { status: "checking" } | { status: "ready"; fingerprint: string } | { status: "error"; message: string };

const BUILT_IN: Array<{ key: string; label: string; filter: FilterGroup | null; archived?: "only"; icon: React.ComponentType<{ className?: string }> }> = [
  { key: "all", label: "All contacts", filter: null, icon: Users },
  { key: "mine", label: "My contacts", filter: myContacts, icon: UserCheck },
  { key: "unassigned", label: "Unassigned", filter: unassignedContacts, icon: Users },
  { key: "new", label: "New this week", filter: { op: "and", conditions: [{ field: "created_at", op: "within_last_days", value: 7 }] }, icon: Star },
  { key: "archived", label: "Archived", filter: null, archived: "only", icon: Archive },
];

export function ContactsWorkspace({
  scope, displayed, page, state, lists, tags, fields, members, pipelines,
}: {
  scope: CrmScope;
  page: ContactPage;
  displayed: ContactViewIdentity;
  state: State;
  lists: SmartListView[];
  tags: Array<{ id: string; name: string; color: string }>;
  fields: FieldDef[];
  members: Array<{ id: string; name: string; role: string }>;
  pipelines: Array<{ id: string; name: string; stages: Array<{ id: string; name: string }> }>;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { run, busy, pending } = useCrmAction();
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [preview, setPreview] = React.useState<BulkPreview | null>(null);
  const [filterOpen, setFilterOpen] = React.useState(false);
  const [reviewList, setReviewList] = React.useState(false);
  const [draft, setDraft] = React.useState<FilterGroup>(state.filter ?? EMPTY_FILTER);
  const [draftCount, setDraftCount] = React.useState<{ key: string; value: number | null } | null>(null);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [saveOpen, setSaveOpen] = React.useState(false);
  const [tagOpen, setTagOpen] = React.useState(false);
  const [assignOpen, setAssignOpen] = React.useState(false);
  const [archiveOpen, setArchiveOpen] = React.useState(false);
  const filterOptions: FilterOptions = React.useMemo(() => ({ tags, members, pipelines, customFields: fields }), [tags, members, pipelines, fields]);
  const catalog = useFilterFields("contact", filterOptions);
  const completeDraft = React.useMemo(() => completeFilter(draft, catalog), [draft, catalog]);
  const incomplete = JSON.stringify(draft.conditions) !== JSON.stringify(completeDraft.conditions);
  // With a saved list open and no extra filter on top, the filter sheet edits that list's own conditions.
  const listMeta = state.list ? lists.find((l) => l.id === state.list) : undefined;
  const editingList = Boolean(page.smartList && !state.filter && listMeta && !scope.readOnly && (listMeta.mine || (listMeta.visibility === "team" && scope.can["smartlists.share"])));
  // Smart Lists store a single filter group. A search, archive scope or parent list
  // can change the audience without being part of that saved group.
  const scopedView = Boolean(state.q || state.archived !== "exclude" || (state.list && !editingList));
  const reviewRequired = scopedView && !scope.readOnly;

  // A new view must never silently retarget an existing bulk action or confirmation.
  const selectionKey = JSON.stringify([displayed.workspaceId, displayed.viewerId, scope.readOnly, scope.can, page.page, page.total,
    state.list, page.smartList?.filter, state.filter, state.q, state.archived, state.sort, state.dir, page.rows.map((row) => row.id)]);
  const [selectionFor, setSelectionFor] = React.useState(selectionKey);
  if (selectionFor !== selectionKey) {
    setSelectionFor(selectionKey);
    setSelected(new Set());
    setPreview(null);
    setTagOpen(false);
    setAssignOpen(false);
    setArchiveOpen(false);
    setSaveOpen(false);
    setFilterOpen(false);
  }

  const hrefWith = React.useCallback(
    (changes: Partial<Record<"list" | "f" | "q" | "archived" | "sort" | "dir" | "page" | "cols", string | null>>) => {
      const params = new URLSearchParams();
      const cur: Record<string, string | null> = {
        list: state.list, f: state.filter ? encode(state.filter) : null, q: state.q || null, archived: state.archived === "exclude" ? null : state.archived,
        sort: state.sort, dir: state.sort ? state.dir : null, page: state.page > 1 ? String(state.page) : null, cols: state.cols,
      };
      const next = { ...cur, ...changes };
      if (!("page" in changes)) next.page = null;
      for (const [k, v] of Object.entries(next)) if (v) params.set(k, v);
      const s = params.toString();
      return `${pathname}${s ? `?${s}` : ""}`;
    },
    [pathname, state],
  );

  // Typing replaces the address after a pause; a search changed elsewhere (Back, a link, a filter that clears it) replaces the box's text.
  const search = useUrlSearch(state.q, state, (q) => router.replace(hrefWith({ q: q || null })));
  const searching = search.text.trim() !== state.q;

  // Keep the count tied to the current draft, including when responses arrive out of order.
  const countList = reviewList || editingList ? null : state.list;
  const countSearch = reviewList ? undefined : state.q || undefined;
  const countArchived = reviewList ? "exclude" : state.archived;
  const countKey = JSON.stringify([draft, countList, countSearch, countArchived]);
  const saveBlocked = incomplete || (reviewRequired && (!reviewList || draftCount?.key !== countKey || draftCount.value === null));
  React.useEffect(() => {
    if (!filterOpen || incomplete) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const res = await countContactsAction(scope.orgId, { filter: completeDraft, smartListId: countList, search: countSearch, archived: countArchived }, displayed);
        if (!cancelled) setDraftCount({ key: countKey, value: res.ok ? res.data : null });
      } catch {
        if (!cancelled) setDraftCount({ key: countKey, value: null });
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
  }, [completeDraft, countKey, filterOpen, displayed, scope.orgId, incomplete, countList, countSearch, countArchived]);

  const matching = { displayed, expectedCount: page.total, query: { smartListId: state.list, filter: state.filter ?? undefined, search: state.q || undefined, archived: state.archived } };
  const allMatching = preview?.status === "ready";
  const blocked = preview !== null && !allMatching;
  const selection = allMatching
    ? { ...matching, fingerprint: preview.fingerprint }
    : { displayed, ids: [...selected] };
  const selectionCount = allMatching ? page.total : selected.size;
  const canSelect = !scope.readOnly && Boolean(scope.can["contacts.edit"] || scope.can["contacts.delete"]);
  const canBulk = canSelect && Boolean(scope.can["contacts.bulk"]);
  const canCreate = !scope.readOnly && scope.can["contacts.create"];
  const visibleCols = [...new Set(state.columns)].filter((c) => (CONTACT_COLUMNS as readonly string[]).includes(c) || fields.some((field) => c === `cf:${field.id}`));
  const views = BUILT_IN.filter((v) => !scope.agency || v.key !== "mine");
  const activeBuiltIn = !state.list ? views.find((b) => (b.archived ?? "exclude") === state.archived && JSON.stringify(b.filter) === JSON.stringify(state.filter)) : undefined;
  const filterActive = Boolean(state.filter?.conditions.length) && !activeBuiltIn;
  const hasFilter = Boolean(state.filter?.conditions.length || state.q || state.list || state.archived !== "exclude");
  const pinned = lists.filter((l) => l.pinned);
  const team = lists.filter((l) => !l.pinned && l.visibility === "team");
  const mine = lists.filter((l) => !l.pinned && l.visibility === "private");
  // The export covers exactly what this view shows: the same saved list, filter, search and archive setting.
  const exportHref = `/api/crm/export?${new URLSearchParams({ ...displayed, ...(state.list ? { list: state.list } : {}), ...(state.filter?.conditions.length ? { f: encode(state.filter) } : {}), ...(state.q ? { q: state.q } : {}), ...(state.archived !== "exclude" ? { archived: state.archived } : {}), ...(scope.orgId ? { org: scope.orgId } : {}) }).toString()}`;

  const toggleAll = () => {
    if (selected.size === page.rows.length) setSelected(new Set());
    else setSelected(new Set(page.rows.map((r) => r.id)));
    setPreview(null);
  };

  const clearSelection = () => {
    setPreview(null);
    setSelected(new Set());
    setTagOpen(false);
    setAssignOpen(false);
    setArchiveOpen(false);
  };

  const selectAllMatching = async () => {
    const request = { status: "checking" } as const;
    setPreview(request);
    let next: BulkPreview;
    try {
      const result = await previewContactSelectionAction(scope.orgId, { ...matching, visibleIds: page.rows.map((row) => row.id) });
      next = result.ok ? { status: "ready", fingerprint: result.data.fingerprint } : { status: "error", message: result.error };
    } catch {
      next = { status: "error", message: "Couldn’t verify the selection. Refresh your contacts and try again." };
    }
    // A cancelled request or a previous view must never revive a selection.
    setPreview((current) => current === request ? next : current);
  };

  const assignTo = async (member: { id: string; name: string } | null) => {
    const result = await run(`assign-${member?.id ?? "none"}`, () => assignContactsAction(scope.orgId, selection, member?.id ?? null),
      (data) => member ? `${data.changed} assigned to ${member.name}.` : `${data.changed} unassigned.`);
    if (result || allMatching) clearSelection();
  };

  const fieldDef = (col: string) => fields.find((f) => `cf:${f.id}` === col);
  const cell = (row: ContactPage["rows"][number], col: string): React.ReactNode => {
    switch (col) {
      case "email": return row.email ?? <span className="text-faint">—</span>;
      case "phone": return row.phone ? formatPhone(row.phone) : <span className="text-faint">—</span>;
      case "company": return row.company && scope.can["companies.view"] ? <Link className="hover:underline" prefetch={false} href={`${scope.base}/companies/${row.company.id}`} onClick={(e) => e.stopPropagation()}>{row.company.name}</Link> : <span className="text-faint">—</span>;
      case "owner": return row.owner?.name ?? <span className="text-faint">Unassigned</span>;
      case "lead_status": return <LeadStatusBadge status={row.leadStatus} />;
      case "source": return row.source || <span className="text-faint">—</span>;
      case "tags": return row.tags.length ? <div className="flex max-w-[240px] items-center gap-1 overflow-hidden">{row.tags.slice(0, 2).map((t) => <TagChip key={t.id} name={t.name} color={t.color} className="max-w-[110px]" />)}{row.tags.length > 2 && <span className="shrink-0 text-[12px] text-muted" title={row.tags.slice(2).map((t) => t.name).join(", ")}>+{row.tags.length - 2}</span>}</div> : <span className="text-faint">—</span>;
      case "lead_score": return row.leadScore ?? <span className="text-faint">—</span>;
      case "priority": return <PriorityBadge label={row.priorityLabel} score={row.priorityScore} source={row.prioritySource} />;
      case "created_at": return <RelativeTime iso={row.createdAt} timezone={scope.timezone} />;
      case "last_activity_at": return row.lastActivityAt ? <RelativeTime iso={row.lastActivityAt} timezone={scope.timezone} /> : <span className="text-faint">—</span>;
      case "city": return row.city ?? <span className="text-faint">—</span>;
      case "country": return row.country ?? <span className="text-faint">—</span>;
      case "created_via": return CREATED_VIA_LABELS[row.createdVia] ?? row.createdVia;
      default: {
        const def = fieldDef(col);
        return def ? displayFieldValue(def, row.fields[def.id], scope.currency) : "";
      }
    }
  };
  const colLabel = (col: string) => (CONTACT_COLUMN_LABELS as Record<string, string>)[col] ?? fieldDef(col)?.label ?? col;

  return (
    <div className="grid min-w-0 gap-5 2xl:grid-cols-[230px_minmax(0,1fr)]">
      {/* Views */}
      <aside aria-label="Views" className="hidden min-w-0 2xl:sticky 2xl:top-24 2xl:block 2xl:self-start">
        <div className="hidden space-y-4 2xl:block">
          <ul className="space-y-0.5">
            {views.map((b) => {
              const active = activeBuiltIn?.key === b.key && !state.list;
              return (
                <li key={b.key}>
                  <Link prefetch={false} href={hrefWith({ list: null, f: b.filter ? encode(b.filter) : null, archived: b.archived ?? null })} aria-current={active ? "page" : undefined}
                    className={cn("flex min-h-9 items-center gap-2 rounded-xl px-2.5 text-[14px] font-medium", active ? "bg-surface text-ink shadow-soft ring-1 ring-line" : "text-ink-2 hover:bg-surface-2")}>
                    <b.icon className="size-4 text-muted" />{b.label}
                  </Link>
                </li>
              );
            })}
          </ul>
          {[{ title: "Pinned", items: pinned }, { title: "Shared with the team", items: team }, { title: "My lists", items: mine }].filter((g) => g.items.length).map((g) => (
            <div key={g.title}>
              <p className="px-2.5 pb-1 text-[12px] font-semibold uppercase tracking-[0.1em] text-faint">{g.title}</p>
              <ul className="space-y-0.5">
                {g.items.map((l) => {
                  const active = state.list === l.id;
                  return (
                    <li key={l.id} className="group flex items-center">
                      <Link prefetch={false} href={hrefWith({ list: l.id, f: null, archived: null })} aria-current={active ? "page" : undefined}
                        className={cn("flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-xl px-2.5 text-[14px] font-medium", active ? "bg-surface text-ink shadow-soft ring-1 ring-line" : "text-ink-2 hover:bg-surface-2")}>
                        <span className="truncate">{l.name}</span>
                        {l.isDefault && <Badge tone="primary" className="h-5 px-1.5 text-[12px]">Default</Badge>}
                      </Link>
                      {!scope.readOnly && <button type="button" onClick={() => run(`pin-${l.id}`, () => pinSmartListAction(scope.orgId, l.id, !l.pinned, displayed))} aria-label={l.pinned ? `Unpin ${l.name}` : `Pin ${l.name}`}
                        className="ml-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-faint opacity-0 hover:bg-surface-2 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100">
                        <Pin className={cn("size-3.5", l.pinned && "fill-current text-primary")} />
                      </button>}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          <Link prefetch={false} href={`${scope.base}/smart-lists`} className="block px-2.5 text-[13px] font-medium text-primary-ink hover:underline">Manage Smart Lists</Link>
        </div>
      </aside>

      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-[20px] font-semibold tracking-[-0.03em] text-ink">{page.smartList?.name ?? activeBuiltIn?.label ?? "Filtered contacts"}</h2>
            <p className="mt-0.5 text-[14px] text-muted [overflow-wrap:anywhere]">{page.total.toLocaleString("en-US")} {page.total === 1 ? "contact" : "contacts"}{filterActive && ` · ${describeFilter(state.filter!, catalog, filterOptions)}`}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {scope.can["contacts.export"] && !scope.readOnly && !searching && page.total > 0 && <a href={exportHref} className="inline-flex h-11 items-center gap-2 rounded-xl border border-line bg-surface px-3 text-[14px] font-medium text-ink shadow-soft hover:bg-surface-2 sm:h-9"><Download className="size-4" />Export</a>}
            {canCreate && <Button size="sm" data-aqi-target="crm.contacts.new" onClick={() => setCreateOpen(true)}><Plus className="size-4" />New contact</Button>}
          </div>
        </div>

        {activeBuiltIn?.key === "unassigned" && page.total > 0 && !scope.readOnly && scope.can["contacts.edit"] && (
          <p className="flex items-start gap-2.5 rounded-xl bg-primary-soft px-3.5 py-3 text-[13px] leading-relaxed text-primary-ink">
            <UserCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
            {scope.can["contacts.assign"]
              ? canBulk ? "Select contacts, then choose Assign to give each person a point of contact." : "Select a contact, then choose Assign to give them a point of contact."
              : "Select a contact and choose Assign to me to take the next follow-up."}
          </p>
        )}

        <Card className="overflow-hidden" data-aqi-target="crm.contacts.table">
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <div className="w-full sm:w-52 2xl:hidden">
          <label htmlFor="view-select" className="sr-only">View</label>
          <Select
            id="view-select"
            value={state.list ? `list:${state.list}` : activeBuiltIn ? `builtin:${activeBuiltIn.key}` : "custom"}
            onChange={(e) => {
              const [kind, key] = e.target.value.split(":");
              if (kind === "list") router.push(hrefWith({ list: key, f: null, archived: null }));
              else {
                const b = views.find((x) => x.key === key);
                if (!b) return;
                router.push(hrefWith({ list: null, f: b.filter ? encode(b.filter) : null, archived: b.archived ?? null }));
              }
            }}
          >
            {!state.list && !activeBuiltIn && <option value="custom" disabled>Filtered contacts</option>}
            <optgroup label="Views">{views.map((b) => <option key={b.key} value={`builtin:${b.key}`}>{b.label}</option>)}</optgroup>
            {lists.length > 0 && <optgroup label="Smart Lists">{lists.map((l) => <option key={l.id} value={`list:${l.id}`}>{l.name}</option>)}</optgroup>}
          </Select>
        </div>
            <div className="relative min-w-[200px] flex-1 max-sm:basis-full">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
              <Input aria-label="Search contacts" data-aqi-target="crm.contacts.search" maxLength={120} placeholder="Search contacts" value={search.text} onChange={(e) => search.setText(e.target.value)} className="pl-9 text-[16px] sm:text-[14px]" />
            </div>
            <Button variant={filterActive ? "soft" : "secondary"} size="sm" className={compactTool} disabled={searching} onClick={() => { setReviewList(false); setDraftCount(null); setDraft(state.filter ?? (editingList ? page.smartList!.filter : EMPTY_FILTER)); setFilterOpen(true); }}>
              <Filter className={cn("size-4", filterActive && "max-[360px]:hidden")} aria-hidden />Filter{filterActive ? ` (${state.filter!.conditions.length})` : ""}
            </Button>
            <Menu>
              <MenuTrigger asChild><Button variant="secondary" size="sm" className={compactTool}><Columns3 className="size-4" aria-hidden />Columns</Button></MenuTrigger>
              <MenuContent className="max-h-80 overflow-y-auto">
                <MenuLabel>Show columns</MenuLabel>
                {[...CONTACT_COLUMNS, ...fields.map((f) => `cf:${f.id}`)].map((col) => {
                  const on = visibleCols.includes(col);
                  return (
                    <MenuItem key={col} onSelect={(e) => { e.preventDefault(); const next = on ? visibleCols.filter((c) => c !== col) : [...visibleCols, col]; router.replace(hrefWith({ cols: next.join(",") || "email" })); }}>
                      <span className={cn("mr-2 inline-flex size-4 items-center justify-center rounded border", on ? "border-primary bg-primary text-primary-on" : "border-line-strong")} aria-hidden>{on ? "✓" : ""}</span>
                      {colLabel(col)}
                    </MenuItem>
                  );
                })}
              </MenuContent>
            </Menu>
            <Menu>
              <MenuTrigger asChild><Button variant="secondary" size="sm" className={compactTool}><ArrowDownUp className="size-4" aria-hidden />Sort</Button></MenuTrigger>
              <MenuContent>
                <MenuLabel>Sort by</MenuLabel>
                {CONTACT_SORTS.map((s) => (
                  <MenuItem key={s} onSelect={() => router.replace(hrefWith({ sort: s, dir: state.sort === s && state.dir === "desc" ? "asc" : "desc" }))}>
                    {CONTACT_SORT_LABELS[s]}{state.sort === s ? (state.dir === "asc" ? " ↑" : " ↓") : ""}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
            {(filterActive || state.q) && (
              <Button variant="ghost" size="sm" onClick={() => { search.reset(); router.replace(hrefWith({ f: null, q: null })); }}><X className="size-4" />Clear</Button>
            )}
          </div>

          {searching && <p role="status" className="border-b border-line bg-surface-2 px-4 py-2 text-[13px] text-muted">Updating matches…</p>}
          {!searching && canSelect && selectionCount > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-line bg-primary-soft/50 px-3 py-2 text-[14px]" role="region" aria-label="Bulk actions">
              <strong className="font-semibold text-primary-ink">{selectionCount.toLocaleString("en-US")} selected</strong>
              {canBulk && !preview && selected.size === page.rows.length && page.total > page.rows.length && page.total <= 5000 && (
                <button type="button" className="min-h-11 font-medium text-primary-ink underline sm:min-h-8" onClick={selectAllMatching}>Select all {page.total.toLocaleString("en-US")} matching</button>
              )}
              {preview?.status === "checking" && <span role="status" className="text-[13px] text-muted">Checking all {page.total.toLocaleString("en-US")} matches…</span>}
              {preview?.status === "error" && (
                <span role="alert" className="text-[13px] text-danger-ink">
                  {preview.message}{" "}
                  <button type="button" className="font-medium underline" onClick={() => { clearSelection(); router.refresh(); }}>Refresh contacts</button>
                </span>
              )}
              {allMatching && <span role="status" className="text-[13px] text-muted">If the matching contacts change, this update will stop.</span>}
              {canBulk && selected.size === page.rows.length && page.total > 5000 && <span className="text-[13px] text-muted">Only this page is selected. Narrow the view to 5,000 contacts or fewer to select every match.</span>}
              <div className="ml-auto flex flex-wrap gap-1.5">
                {!blocked && scope.can["contacts.edit"] && (selectionCount === 1 || canBulk) && <Button size="sm" variant="secondary" onClick={() => setTagOpen(true)}><Tag className="size-4" />Tags</Button>}
                {!blocked && scope.can["contacts.edit"] && (selectionCount === 1 || canBulk) && (scope.can["contacts.assign"] ? (
                  <Button size="sm" variant="secondary" onClick={() => setAssignOpen(true)}><UserCheck className="size-4" />Assign</Button>
                ) : selectionCount === 1 && scope.userId && !scope.agency && page.rows.some((row) => selected.has(row.id) && !row.owner) && (
                  <Button size="sm" variant="secondary" loading={busy("assign-self")} onClick={async () => {
                    if (await run("assign-self", () => assignContactsAction(scope.orgId, selection, scope.userId), "Contact assigned to you.")) setSelected(new Set());
                  }}><UserCheck className="size-4" />Assign to me</Button>
                ))}
                {!blocked && scope.can["contacts.delete"] && (selectionCount === 1 || canBulk) && <Button size="sm" variant="secondary" onClick={() => setArchiveOpen(true)}><Archive className="size-4" />{state.archived === "only" ? "Restore" : "Archive"}</Button>}
                <Button size="sm" variant="ghost" onClick={clearSelection}>Cancel</Button>
              </div>
            </div>
          )}

          {page.rows.length === 0 ? (
            <EmptyState
              icon={<Users className="size-5" />}
              title={page.total > 0 ? "This page has no contacts" : activeBuiltIn?.key === "unassigned" && !state.q ? "No unassigned contacts" : activeBuiltIn?.key === "archived" && !state.q ? "Nothing archived" : hasFilter ? "No contacts match" : "No contacts yet"}
              description={page.total > 0 ? "The list has changed. Return to the first page to see the current matches." : hasFilter ? "Choose another view or check the full contact list." : canCreate ? "Add your first contact to track conversations, deals and follow-ups." : "Contacts your team adds will appear here."}
              action={page.total > 0 ? <Link href={hrefWith({ page: null })} prefetch={false} className="inline-flex min-h-11 items-center text-[14px] font-semibold text-primary-ink hover:underline">Go to first page</Link>
                : hasFilter ? <Link href={pathname} prefetch={false} className="inline-flex min-h-11 items-center text-[14px] font-semibold text-primary-ink hover:underline">View all contacts</Link>
                : canCreate ? (
                <>
                  <Button size="sm" onClick={() => setCreateOpen(true)}><Plus className="size-4" />Add a contact</Button>
                  {scope.can["contacts.import"] && <Link prefetch={false} href={`${scope.base}/settings/data`} className="text-[14px] font-medium text-primary-ink hover:underline">Import a spreadsheet</Link>}
                </>
              ) : undefined}
            />
          ) : (
            <div className="overflow-x-auto" role="region" aria-label="Contact results" aria-busy={searching} tabIndex={0}>
              <table aria-label="Contacts" className="block w-full text-left text-[14px] md:table md:min-w-[720px]">
                <thead className="block bg-surface-2/60 text-[12px] font-semibold uppercase tracking-[0.06em] text-muted md:table-header-group">
                  <tr className="flex items-center md:table-row">
                    {canSelect && <th scope="col" className="w-11 text-center">
                      {canBulk ? <label className="inline-flex size-11 items-center justify-center">
                        <input type="checkbox" aria-label="Select all on this page" className="size-4 accent-[var(--primary)]" disabled={searching || blocked} checked={selected.size === page.rows.length && page.rows.length > 0} onChange={toggleAll} />
                      </label> : <span className="sr-only">Select contact</span>}
                    </th>}
                    <th scope="col" className="px-3 py-2.5">Name</th>
                    {visibleCols.map((c) => <th key={c} scope="col" className="hidden whitespace-nowrap px-3 py-2.5 md:table-cell">{colLabel(c)}</th>)}
                  </tr>
                </thead>
                <tbody className="block divide-y divide-line md:table-row-group">
                  {page.rows.map((row) => {
                    const on = allMatching || selected.has(row.id);
                    return (
                      <tr key={row.id} className={cn("group flex cursor-pointer items-start transition-colors hover:bg-surface-2/60 md:table-row", on && "bg-primary-soft/30")} onClick={() => router.push(`${scope.base}/contacts/${row.id}`)}>
                        {canSelect && <td className="shrink-0 pt-2.5 text-center md:pt-0" onClick={(e) => e.stopPropagation()}>
                          <label className="inline-flex size-11 items-center justify-center">
                            <input type="checkbox" aria-label={`Select ${row.displayName || row.email || row.phone || "contact"}`} className="size-4 accent-[var(--primary)]" checked={on} disabled={Boolean(preview) || searching}
                              onChange={() => setSelected((s) => { const n = canBulk ? new Set(s) : new Set<string>(); if (s.has(row.id)) n.delete(row.id); else n.add(row.id); return n; })} />
                          </label>
                        </td>}
                        <td className={cn("block min-w-0 flex-1 px-3 py-2.5 md:table-cell md:max-w-[260px]", canSelect && "max-md:pl-0")}>
                          <Link prefetch={false} href={`${scope.base}/contacts/${row.id}`} className="flex min-w-0 items-center gap-2.5 font-medium text-ink" onClick={(e) => e.stopPropagation()}>
                            <Avatar name={row.displayName || row.email || "?"} size="sm" />
                            <span className="min-w-0">
                              <span className="block truncate group-hover:underline">{row.displayName || row.email || row.phone || "Unnamed contact"}</span>
                              <span className="block truncate text-[12px] font-normal text-muted">{row.archived ? "Archived · " : ""}{row.email ?? (row.displayName && row.phone ? formatPhone(row.phone) : null) ?? ""}</span>
                            </span>
                          </Link>
                          {visibleCols.length > 0 && (
                            <details className="group/details mt-1 cursor-default md:hidden" onClick={(event) => event.stopPropagation()}>
                              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg bg-surface-2/60 px-2.5 py-1.5 text-[13px] text-ink-2 [&::-webkit-details-marker]:hidden">
                                <span className="sr-only">Details for {row.displayName || row.email || row.phone || "contact"}</span>
                                {visibleCols.includes("owner") && <span className="min-w-0 truncate">{row.owner?.name || "Unassigned"}</span>}
                                {visibleCols.includes("lead_status") && <LeadStatusBadge status={row.leadStatus} />}
                                {!visibleCols.includes("owner") && !visibleCols.includes("lead_status") && <span>Contact details</span>}
                                <ChevronDown className="ml-auto size-4 shrink-0 text-muted group-open/details:rotate-180" aria-hidden />
                              </summary>
                              <dl className="mt-1 space-y-1.5 px-1 py-2">
                                {visibleCols.map((c) => <div key={c} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start gap-2 text-[13px] [overflow-wrap:anywhere]">
                                  <dt className="text-muted">{colLabel(c)}</dt>
                                  <dd className="min-w-0 text-ink-2">{c === "tags" && row.tags.length
                                    ? <div className="flex flex-wrap gap-1">{row.tags.map((tag) => <TagChip key={tag.id} name={tag.name} color={tag.color} className="max-w-full" />)}</div>
                                    : cell(row, c)}</dd>
                                </div>)}
                              </dl>
                            </details>
                          )}
                        </td>
                        {visibleCols.map((c) => <td key={c} className="hidden whitespace-nowrap px-3 py-2.5 text-ink-2 md:table-cell">{cell(row, c)}</td>)}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {page.rows.length > 0 && <div className="border-t border-line p-3">
            <Pagination page={page.page} pageSize={page.pageSize} total={page.total} hrefFor={(p) => hrefWith({ page: String(p) })} />
          </div>}
        </Card>
      </div>

      {/* Filter builder */}
      <Sheet open={filterOpen} onOpenChange={setFilterOpen} title={editingList ? `Edit "${page.smartList!.name}"` : "Filter contacts"} description={editingList ? "Change the conditions, then save them to the list, or apply them just for now." : "Conditions are checked live against your contacts. Apply a filter to narrow the list."}>
        <div className="space-y-4 p-5">
          <FilterBuilder value={draft} onChange={setDraft} options={filterOptions} />
          {reviewRequired && (
            <p className="text-[14px] text-ink-2">
              {reviewList
                ? "This Smart List will use only the conditions above across all active contacts."
                : "You can apply these conditions here. To save a Smart List, first review the matches without searches, archived contacts or other lists."}
            </p>
          )}
          <p className="rounded-xl bg-surface-2 px-3 py-2 text-[14px] text-ink-2" aria-live="polite">{incomplete ? "Complete or remove each unfinished condition before continuing." : draftCount?.key !== countKey ? "Counting…" : draftCount.value === null ? (reviewList ? "Count unavailable. Go back and review again before saving." : "Count unavailable. Apply the filter to see the results.") : `${draftCount.value.toLocaleString("en-US")} ${draftCount.value === 1 ? "contact matches" : "contacts match"}`}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setDraft(EMPTY_FILTER)}>Reset</Button>
            {reviewRequired && (
              <Button variant="secondary" disabled={incomplete && !reviewList} onClick={() => { setDraftCount(null); setReviewList(!reviewList); }}>
                {reviewList ? "Back to current view" : "Review Smart List"}
              </Button>
            )}
            {!scope.readOnly && (!reviewRequired || reviewList) && <Button variant={reviewList && !editingList ? "primary" : "secondary"} disabled={saveBlocked} onClick={() => { setFilterOpen(false); setSaveOpen(true); }}><Save className="size-4" />{editingList ? "Save as new list" : "Save as Smart List"}</Button>}
            {editingList ? (
              <>
                {!reviewList && <Button variant={reviewRequired ? "primary" : "secondary"} disabled={incomplete} onClick={() => { setFilterOpen(false); router.push(hrefWith({ f: completeDraft.conditions.length ? encode(completeDraft) : null, list: null })); }}>Apply without saving</Button>}
                {(!reviewRequired || reviewList) && <Button disabled={saveBlocked} loading={busy("update-list")} onClick={async () => {
                  if (await run("update-list", () => updateSmartListAction(scope.orgId, state.list!, { filter: completeDraft }, displayed), "List updated.")) setFilterOpen(false);
                }}>Save to list</Button>}
              </>
            ) : !reviewList && (
              <Button disabled={incomplete} onClick={() => { setFilterOpen(false); router.push(hrefWith({ f: completeDraft.conditions.length ? encode(completeDraft) : null, list: state.list })); }}>Apply</Button>
            )}
          </div>
        </div>
      </Sheet>

      {saveOpen && <SaveListDialog displayed={displayed} open={saveOpen} onOpenChange={setSaveOpen} scope={scope} filter={completeDraft} columns={visibleCols} onSaved={(id) => router.push(hrefWith({ list: id, f: null, q: null, archived: null }))} />}

      {tagOpen && <BulkTagDialog open={tagOpen} onOpenChange={setTagOpen} tags={tags} count={selectionCount} onSubmit={async (add, remove) => {
        const r = await run("bulk-tag", () => tagContactsAction(scope.orgId, selection, add, remove), (d) => `Tags updated: ${d.added} added, ${d.removed} removed.`);
        if (r || allMatching) clearSelection();
      }} loading={busy("bulk-tag")} />}

      <Dialog open={assignOpen} onOpenChange={setAssignOpen} title={`Assign ${selectionCount.toLocaleString("en-US")} ${selectionCount === 1 ? "contact" : "contacts"}`} size="sm">
        <ul className="space-y-1">
          <li><Button variant="ghost" className="w-full justify-start" disabled={pending !== null} loading={busy("assign-none")} onClick={() => assignTo(null)}>Unassigned</Button></li>
          {members.map((m) => (
            <li key={m.id}><Button variant="ghost" className="w-full justify-start" disabled={pending !== null} loading={busy(`assign-${m.id}`)} onClick={() => assignTo(m)}>{m.name}</Button></li>
          ))}
        </ul>
      </Dialog>

      <ConfirmDialog open={archiveOpen} onOpenChange={setArchiveOpen} title={`${state.archived === "only" ? "Restore" : "Archive"} ${selectionCount.toLocaleString("en-US")} ${selectionCount === 1 ? "contact" : "contacts"}?`} confirmLabel={state.archived === "only" ? "Restore" : "Archive"}
        description={state.archived === "only" ? "They return to your lists and automations." : "Archived contacts leave your lists and automations but keep their full history. You can restore them any time."}
        loading={busy("archive")}
        onConfirm={async () => {
          const result = await run("archive", () => archiveContactsAction(scope.orgId, selection, state.archived !== "only"), (d) => `${d.changed} ${state.archived === "only" ? "restored" : "archived"}.`);
          if (result || allMatching) clearSelection();
        }} />

      {createOpen && <ContactFormDialog displayed={displayed} open={createOpen} onOpenChange={setCreateOpen} scope={scope} members={members} tags={tags} fields={fields} />}
    </div>
  );
}

function SaveListDialog({ open, onOpenChange, scope, displayed, filter, columns, onSaved }: { displayed: ContactViewIdentity; open: boolean; onOpenChange: (o: boolean) => void; scope: CrmScope; filter: FilterGroup; columns: string[]; onSaved: (id: string) => void }) {
  const [name, setName] = React.useState("");
  const [team, setTeam] = React.useState(false);
  const { run, busy } = useCrmAction();
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Save as Smart List" description="The list stays live: people join and leave it as their details change." size="sm"
      footer={<><Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button><Button loading={busy("save")} disabled={!name.trim()} onClick={async () => { const r = await run("save", () => createSmartListAction(scope.orgId, { name, filter, columns, visibility: team ? "team" : "private" }, displayed), "Smart List saved."); if (r) { onOpenChange(false); setName(""); onSaved(r.id); } }}>Save</Button></>}>
      <div className="space-y-3">
        <Field label="Name" htmlFor="sl-name"><Input id="sl-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="New leads without an appointment" autoFocus /></Field>
        {scope.can["smartlists.share"] && (
          <label className="flex items-center gap-2 text-[14px] text-ink-2"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={team} onChange={(e) => setTeam(e.target.checked)} />Share with the whole team</label>
        )}
      </div>
    </Dialog>
  );
}

function BulkTagDialog({ open, onOpenChange, tags, count, onSubmit, loading }: { open: boolean; onOpenChange: (o: boolean) => void; tags: Array<{ id: string; name: string; color: string }>; count: number; onSubmit: (add: string[], remove: string[]) => void; loading: boolean }) {
  const [state, setState] = React.useState<Record<string, "add" | "remove" | undefined>>({});
  const add = Object.entries(state).filter(([, v]) => v === "add").map(([k]) => k);
  const remove = Object.entries(state).filter(([, v]) => v === "remove").map(([k]) => k);
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={`Tags for ${count.toLocaleString("en-US")} ${count === 1 ? "contact" : "contacts"}`} description="Click a tag once to add it, twice to remove it." size="sm"
      footer={<><Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button><Button loading={loading} disabled={!add.length && !remove.length} onClick={() => onSubmit(add, remove)}>Apply</Button></>}>
      {tags.length === 0 ? <p className="text-[14px] text-muted">There are no tags yet. Create them under Tags &amp; Segments.</p> : (
        <div className="flex flex-wrap gap-1.5">
          {tags.map((t) => {
            const s = state[t.id];
            return (
              <button key={t.id} type="button" onClick={() => setState((x) => ({ ...x, [t.id]: s === undefined ? "add" : s === "add" ? "remove" : undefined }))} aria-label={`${t.name}: ${s === "add" ? "will be added" : s === "remove" ? "will be removed" : "unchanged"}`}
                className={cn("inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium", s === "add" ? "border-success/40 bg-success-soft text-success-ink" : s === "remove" ? "border-danger/40 bg-danger-soft text-danger-ink line-through" : "border-line bg-surface text-ink-2")}>
                <i className="size-2 rounded-full" style={{ background: t.color }} aria-hidden />{s === "add" ? "+ " : s === "remove" ? "− " : ""}{t.name}
              </button>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}
