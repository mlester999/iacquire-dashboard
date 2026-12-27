import Link from "next/link";
import { ArrowRight, Building2, ChevronRight, Database, Handshake, KanbanSquare, ListChecks, ListFilter, Tags, TextCursorInput, UserPlus, Users } from "lucide-react";
import { Card } from "@/components/ui/primitives";
import { getCrmOverview } from "@/server/crm/overview";
import { getWorkspace } from "@/server/crm/workspace";
import { auditSupportView, type CrmActor } from "@/server/crm/actor";
import type { CrmScope } from "@/server/crm/page";
import { TaskList } from "@/components/crm/record-panels";
import { money } from "@/lib/crm/format";
import { CAPABILITY_LABELS, CRM_CAPABILITIES } from "@/lib/crm/types";
import { RelativeTime } from "@/components/crm/relative-time";
import { unassignedContactsHref } from "@/lib/crm/contact-view";

function totals(t: Array<{ currency: string; value: number }>) {
  return t.length ? t.map((x) => money(x.value, x.currency)).join(" · ") : null;
}

function Stat({ label, value, sub, href, icon: Icon }: { label: string; value: string; sub?: string | null; href?: string; icon: typeof Users }) {
  const body = (
    <Card className="h-full min-w-0 p-3 transition-shadow group-hover:shadow-float sm:p-4">
      <div className="flex items-start justify-between gap-1">
        <p className="text-[13px] font-medium text-ink-2">{label}</p>
        <Icon className="mt-0.5 size-4 shrink-0 text-muted group-hover:text-primary max-[360px]:hidden" aria-hidden />
      </div>
      <p className="mt-1.5 text-[24px] font-semibold leading-tight tracking-[-0.03em] text-ink tabular-nums [overflow-wrap:anywhere]">{value}</p>
      {sub && <p className="mt-1 text-[12px] leading-snug text-muted [overflow-wrap:anywhere]">{sub}</p>}
    </Card>
  );
  return href ? <Link href={href} prefetch={false} className="group block min-w-0 rounded-2xl focus-visible:outline-2 focus-visible:outline-primary">{body}</Link> : body;
}

export async function OverviewView({ actor, scope }: { actor: CrmActor; scope: CrmScope }) {
  const [o, ws] = await Promise.all([getCrmOverview(actor), getWorkspace(actor)]);
  await auditSupportView(actor, "crm_overview");
  const b = scope.base;
  const n = (v: number | null) => (v === null ? "—" : v.toLocaleString("en-US"));
  const canViewContacts = Boolean(scope.can["contacts.view"]);
  const hasLocalContacts = canViewContacts && ws.capabilities.contacts === "native";
  const canManageContacts = hasLocalContacts && !scope.readOnly;
  const deals = scope.can["sales.view"] && ws.capabilities.opportunities === "native" ? o.deals : null;
  const pipeline = deals && ws.capabilities.pipelines === "native" ? o.pipeline : null;
  const ghlCaps = CRM_CAPABILITIES.filter((c) => ws.capabilities[c] === "ghl");
  const maxStage = Math.max(1, ...(pipeline?.stages.map((s) => s.count) ?? []));
  const unassignedHref = unassignedContactsHref(b);
  const openDealsHref = `${b}/opportunities?status=open`;
  const overdueHref = `${b}/tasks?view=overdue`;
  const setup = canManageContacts && o.counts.contacts === 0 ? [
    { href: `${b}/contacts`, icon: UserPlus, title: "Add a contact", body: "Open Contacts and choose New contact.", show: scope.can["contacts.create"] },
    { href: `${b}/settings/data`, icon: Database, title: "Import a spreadsheet", body: "Bring in contacts from a CSV file.", show: scope.can["contacts.import"] },
    { href: `${b}/fields`, icon: TextCursorInput, title: "Add custom fields", body: "Track the details your business needs.", show: ws.capabilities.custom_fields === "native" && scope.can["fields.manage"] },
    { href: `${b}/tags`, icon: Tags, title: "Create tags", body: "Group contacts by interest or source.", show: ws.capabilities.tags === "native" && scope.can["tags.manage"] },
    { href: `${b}/pipelines`, icon: KanbanSquare, title: "Review your pipeline", body: "Rename stages to match how you sell.", show: deals && ws.capabilities.pipelines === "native" && scope.can["pipelines.manage"] },
  ].filter((s) => s.show) : [];
  const unassigned = o.counts.unassigned ?? 0;
  const next = [
    { show: o.tasks.overdue > 0, icon: ListChecks, title: `${n(o.tasks.overdue)} overdue ${o.tasks.overdue === 1 ? "task" : "tasks"}`, detail: "Check which follow-ups are past due across your team.", href: overdueHref, action: "Review overdue tasks" },
    { show: hasLocalContacts && unassigned > 0, icon: UserPlus, title: `${n(unassigned)} ${unassigned === 1 ? "contact needs" : "contacts need"} an owner`, detail: canManageContacts && scope.can["contacts.edit"] && scope.can["contacts.assign"] ? "Choose who will handle the next follow-up." : "See which contacts have no one assigned.", href: unassignedHref, action: "Review unassigned" },
    { show: o.tasks.upcoming > 0, icon: ListChecks, title: `${n(o.tasks.upcoming)} ${o.tasks.upcoming === 1 ? "task" : "tasks"} due in the next 7 days`, detail: "Review upcoming work across your team.", href: `${b}/tasks?view=upcoming`, action: "View upcoming tasks" },
    { show: deals && deals.open > 0, icon: Handshake, title: `${n(deals?.open ?? 0)} open ${deals?.open === 1 ? "deal" : "deals"}`, detail: "Check stages and expected close dates across all pipelines.", href: openDealsHref, action: "Review open deals" },
  ].find((item) => item.show);

  return (
    <div className="space-y-5">
      <h2 className="text-[20px] font-semibold tracking-[-0.03em] text-ink">Overview</h2>
      {ghlCaps.length > 0 && (
        <p className="rounded-2xl border border-warning/30 bg-warning-soft px-4 py-3 text-[14px] text-warning-ink">
          This workspace uses GoHighLevel for {ghlCaps.map((c) => CAPABILITY_LABELS[c].toLowerCase()).join(", ")}. Check GoHighLevel for current records. {scope.can["crm.provider.manage"] && <Link href={`${b}/settings/provider`} prefetch={false} className="font-medium underline">CRM provider settings</Link>}
        </p>
      )}

      {next && (
        <section className="flex flex-wrap items-center gap-3 rounded-2xl bg-linear-to-br from-[#201937] via-[#33255e] to-[#4b3282] p-4 text-white sm:gap-4 sm:p-5">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-white/15 bg-white/10"><next.icon className="size-5" aria-hidden /></span>
          <div className="min-w-0 flex-[1_1_190px]">
            <h3 className="text-[17px] font-semibold tracking-tight">{next.title}</h3>
            <p className="mt-0.5 text-[13px] leading-relaxed text-white/85">{next.detail}</p>
          </div>
          <Link href={next.href} prefetch={false} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-white px-4 text-[14px] font-semibold text-[#35225f] hover:bg-white/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white sm:w-auto">
            {next.action}<ArrowRight className="size-4" aria-hidden />
          </Link>
        </section>
      )}

      {setup.length > 0 && (
        <Card className="p-5">
          <h3 className="text-[15px] font-semibold text-ink">Set up your CRM</h3>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2 2xl:grid-cols-3">
            {setup.map((s) => (
              <li key={s.href}>
                <Link href={s.href} prefetch={false} className="flex h-full items-start gap-3 rounded-xl border border-line p-3 hover:bg-surface-2">
                  <s.icon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                  <span><span className="block text-[14px] font-medium text-ink">{s.title}</span><span className="block text-[12px] text-muted">{s.body}</span></span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-3">
        {hasLocalContacts && o.counts.contacts !== null && <Stat icon={Users} label="Contacts" value={n(o.counts.contacts)} sub={`${n(o.counts.newThisWeek)} added in the last 7 days`} href={`${b}/contacts`} />}
        {hasLocalContacts && o.counts.unassigned !== null && <Stat icon={UserPlus} label="Unassigned" value={n(o.counts.unassigned)} sub="Contacts without an owner" href={unassignedHref} />}
        {deals && <Stat icon={Handshake} label="Open deals" value={n(deals.open)} sub={totals(deals.openValue) ?? "Across all pipelines"} href={openDealsHref} />}
        {deals && <Stat icon={KanbanSquare} label="Won this month" value={n(deals.wonThisMonth)} sub={totals(deals.wonValueThisMonth) ?? "Across all pipelines"} />}
        <Stat icon={ListChecks} label="Overdue tasks" value={n(o.tasks.overdue)} sub={`${n(o.tasks.upcoming)} due in the next 7 days`} href={overdueHref} />
        {ws.capabilities.companies === "native" && o.counts.companies !== null && <Stat icon={Building2} label="Companies" value={n(o.counts.companies)} sub="Active companies" href={`${b}/companies`} />}
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-5">
          {pipeline && (
            <Card className="p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-[15px] font-semibold text-ink [overflow-wrap:anywhere]">{pipeline.name}</h3>
                  <p className="text-[13px] text-muted">Open deals by stage</p>
                </div>
                <Link href={`${b}/pipelines?p=${pipeline.id}`} prefetch={false} className="inline-flex min-h-11 items-center gap-1 text-[14px] font-medium text-primary-ink hover:underline">Open board<ArrowRight className="size-3.5" aria-hidden /></Link>
              </div>
              {pipeline.stages.length === 0 && <p className="mt-3 text-[14px] text-muted">This pipeline has no open stages.</p>}
              <ul className="mt-2">
                {pipeline.stages.map((s) => (
                  <li key={s.id}>
                    <Link href={`${b}/opportunities?pipeline=${pipeline.id}&stage=${s.id}&status=open`} prefetch={false}
                      className="group -mx-2 grid min-h-11 grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-lg px-2 py-1.5 text-[14px] hover:bg-surface-2 sm:gap-3">
                      <span className="text-ink-2 [overflow-wrap:anywhere] group-hover:text-primary-ink">{s.name}</span>
                      <span className="h-2 overflow-hidden rounded-full bg-surface-2 group-hover:bg-line" aria-hidden><span className="block h-full rounded-full bg-primary/80" style={{ width: `${(s.count / maxStage) * 100}%` }} /></span>
                      <span className="min-w-6 text-right font-medium tabular-nums text-ink">{n(s.count)}<span className="sr-only"> open {s.count === 1 ? "deal" : "deals"}</span></span>
                      <ChevronRight className="size-4 text-muted group-hover:text-primary" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {canViewContacts && <Card className="p-4 sm:p-5">
            <h3 className="text-[15px] font-semibold text-ink">Recent activity</h3>
            {o.activity.length ? (
              <ul className="mt-3 divide-y divide-line">
                {o.activity.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2.5 text-[14px]">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="text-ink">{a.summary}</span>
                      {a.contact && <> · <Link href={`${b}/contacts/${a.contact.id}`} prefetch={false} className="font-medium text-primary hover:underline">{a.contact.name}</Link></>}
                    </span>
                    <span className="min-w-0 text-[12px] text-muted [overflow-wrap:anywhere]">{a.actor ? `${a.actor} · ` : ""}<RelativeTime iso={a.at} timezone={scope.timezone} /></span>
                  </li>
                ))}
              </ul>
            ) : <p className="mt-2 text-[14px] text-muted">Nothing yet. Changes to contacts, deals and tasks show up here as they happen.</p>}
          </Card>}
        </div>

        <aside className="min-w-0 space-y-5">
          {actor.kind === "member" && (
            <Card className="p-5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[15px] font-semibold text-ink">My tasks</h3>
                <Link href={`${b}/tasks?view=mine`} prefetch={false} className="inline-flex min-h-11 items-center text-[14px] font-medium text-primary-ink hover:underline">View my tasks</Link>
              </div>
              <div className="mt-3"><TaskList scope={scope} tasks={JSON.parse(JSON.stringify(o.myTasks))} emptyText="Nothing assigned to you right now." /></div>
            </Card>
          )}
          <Card className="p-5">
            <h3 className="text-[15px] font-semibold text-ink">Shortcuts</h3>
            <ul className="mt-2 space-y-1 text-[14px]">
              {[
                ...(canViewContacts ? [{ href: `${b}/smart-lists`, label: "Smart Lists", icon: ListFilter }] : []),
                { href: `${b}/tags`, label: `Tags (${o.counts.tags})`, icon: Tags },
                { href: `${b}/fields`, label: `Custom fields (${o.counts.customFields})`, icon: TextCursorInput },
              ].map((l) => (
                <li key={l.href}><Link href={l.href} prefetch={false} className="flex min-h-11 items-center gap-2.5 rounded-xl px-2 text-ink-2 hover:bg-surface-2 hover:text-ink"><l.icon className="size-4 text-muted" aria-hidden />{l.label}</Link></li>
              ))}
            </ul>
          </Card>
        </aside>
      </div>
    </div>
  );
}
