import Link from "next/link";
import { listContacts } from "@/server/crm/directory";
import { listSmartLists, touchSmartList } from "@/server/crm/smart-lists";
import { listTags } from "@/server/crm/tags";
import { listCustomFields } from "@/server/crm/fields";
import { listAssignableMembers } from "@/server/crm/contacts";
import { listPipelines } from "@/server/crm/pipelines";
import { auditSupportView, crmRead, type CrmActor } from "@/server/crm/actor";
import { getWorkspace } from "@/server/crm/workspace";
import { AppError } from "@/server/errors";
import type { CrmScope } from "@/server/crm/page";
import { ContactsWorkspace } from "@/components/crm/contacts-workspace";
import { GhlOwnedNotice } from "@/components/crm/ghl-owned";
import { DEFAULT_CONTACT_COLUMNS } from "@/lib/crm/filters";
import { parseContactView } from "@/lib/crm/contact-view";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function UnavailableView({ base, reason }: { base: string; reason: string }) {
  return (
    <section role="alert" className="rounded-2xl border border-warning/30 bg-warning-soft p-5 text-warning-ink">
      <h2 className="text-[17px] font-semibold">This contact view is unavailable</h2>
      <p className="mt-1 text-[14px]">{reason}</p>
      <Link href={`${base}/contacts`} prefetch={false} className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-surface px-4 text-[14px] font-medium text-ink shadow-soft hover:underline">
        View all contacts
      </Link>
    </section>
  );
}

export async function ContactsView({ actor, scope, searchParams }: { actor: CrmActor; scope: CrmScope; searchParams: SP }) {
  const ghlOwned = (await getWorkspace(actor)).capabilities.contacts === "ghl";
  const view = parseContactView(searchParams);
  if (!actor.userId) throw new AppError("forbidden", "Sign in to see your contacts.");
  if (!view) {
    return <UnavailableView base={scope.base} reason="The link contains a missing or invalid filter or list. Open your contacts to choose a view." />;
  }
  const displayed = { workspaceId: actor.orgId, viewerId: actor.userId };
  const { list, filter, archived, q } = view;
  const sortBy = one(searchParams.sort);
  const dir = one(searchParams.dir) === "asc" ? "asc" : "desc";
  const requestedPage = Number(one(searchParams.page));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const colsParam = one(searchParams.cols);
  // One member transaction for the directory and its supporting menus. Six separate transactions
  // used to mean six BEGIN/COMMIT pairs plus six identity setups on every hosted navigation.
  const loaded = await crmRead(actor, async (db) => {
    let data: Awaited<ReturnType<typeof listContacts>> | null = null;
    try {
      data = await listContacts(actor, { smartListId: list, filter: filter ?? undefined, search: q, archived, sort: sortBy ? { by: sortBy, dir } : undefined, page, pageSize: 25, columns: colsParam ? colsParam.split(",") : undefined }, db);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      return { error: err.message } as const;
    }
    const [lists, tags, fields, members, pipelines] = await Promise.all([
      listSmartLists(actor, "contact", db),
      listTags(actor, {}, db),
      listCustomFields(actor, "contact", db),
      listAssignableMembers(actor, db),
      actor.can("sales.view") ? listPipelines(actor, {}, db) : Promise.resolve([]),
    ]);
    return { data, lists, tags, fields, members, pipelines, error: null };
  });
  if (loaded.error !== null) return <UnavailableView base={scope.base} reason={loaded.error} />;
  const { data, lists, tags, fields, members, pipelines } = loaded;
  if (list && !scope.readOnly && !ghlOwned) await touchSmartList(actor, list);
  await auditSupportView(actor, "contacts");
  const columns = colsParam ? colsParam.split(",").filter(Boolean).slice(0, 20) : data.smartList?.columns.length ? data.smartList.columns : DEFAULT_CONTACT_COLUMNS;
  const directory = (
    <ContactsWorkspace
      key={`${actor.orgId}:${actor.userId}:${scope.readOnly || ghlOwned}`}
      scope={ghlOwned ? { ...scope, readOnly: true } : scope}
      displayed={displayed}
      page={JSON.parse(JSON.stringify(data))}
      state={{ list, filter, q, archived, sort: sortBy ?? null, dir, page, columns, cols: colsParam ?? null }}
      lists={lists}
      tags={tags.map((t) => ({ id: t.id, name: t.name, color: t.color }))}
      fields={fields.filter((f) => !f.archived).map((f) => ({ id: f.id, key: f.key, label: f.label, type: f.type, options: f.options, required: f.required, helpText: f.helpText }))}
      members={members}
      pipelines={pipelines.map((p) => ({ id: p.id, name: p.name, stages: p.stages.map((s) => ({ id: s.id, name: s.name })) }))}
    />
  );
  if (!ghlOwned) return directory;
  if (!data.total && !list && !q && !filter && archived === "exclude") {
    return <GhlOwnedNotice what="Contacts" agency={scope.agency} href="/leads" />;
  }
  return (
    <div className="space-y-4">
      <p role="note" className="rounded-xl border border-warning/30 bg-warning-soft px-3 py-2 text-[14px] text-warning-ink">
        Contacts are managed in GoHighLevel for this workspace, so these are shown read-only. {scope.agency ? "Moving them to iAcquire is done from the CRM provider settings." : "An owner can move them to iAcquire in Settings → CRM Provider."}
      </p>
      {directory}
    </div>
  );
}
