"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import { ArrowRight, BookOpen, CheckCircle2, ChevronDown, Clock, Download, FileText, History, RotateCcw, Search, ShieldAlert, Trash2, UploadCloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, Textarea } from "@/components/ui/primitives";
import { DataToolbar } from "@/components/ui/workspace";
import { Dialog, Sheet } from "@/components/ui/overlays";
import { saveKnowledgeAction, type KnowledgeScope, type KnowledgeEditScope } from "@/app/actions/knowledge";
import { reprocessKnowledgeDocumentAction } from "@/app/actions/workforce-knowledge";
import { KNOWLEDGE_GUIDANCE } from "@/lib/employee-field-guidance";
import { cn, formatDateTime, relativeTime } from "@/lib/utils";

interface Section {
  key: string;
  label: string;
  hint: string;
  content: string;
  version: number;
  revision?: number;
  updatedAt: string | null;
  appliedAt: string | null;
  held: boolean;
  /** The client's own edit while it waits for review. `content` stays the approved text the AI Growth Partner uses. */
  pendingContent?: string | null;
  updatedBy: string | null;
}

/** One saved version of a section, as the History drawer shows it. */
export interface KnowledgeRevisionView {
  id: string;
  version: number;
  content: string;
  review_status: "approved" | "held" | "rejected" | "superseded";
  risk_flags: string[];
  source: "client" | "onboarding" | "agency" | "restore" | "baseline";
  restored_from_version: number | null;
  created_at: string | Date;
  actor_name: string | null;
}

// The two actions behind the History drawer are passed in (not imported), so the drawer is offered only where the page wires them.
type LoadHistory = (section: string, scope?: KnowledgeScope) => Promise<{ ok: true; data: KnowledgeRevisionView[] } | { ok: false; error: string }>;
type RestoreRevision = (section: string, revisionId: string, scope?: KnowledgeEditScope) => Promise<{ ok: true; data: { held: boolean } } | { ok: false; error: string; code?: string }>;

const REVISION_STATUS: Record<KnowledgeRevisionView["review_status"], { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  approved: { label: "Approved", tone: "success" },
  held: { label: "Waiting for review", tone: "warning" },
  rejected: { label: "Not approved", tone: "danger" },
  superseded: { label: "Replaced before review", tone: "neutral" },
};
const REVISION_SOURCE: Record<KnowledgeRevisionView["source"], string> = {
  client: "Edited",
  onboarding: "From onboarding",
  agency: "By iAcquire",
  restore: "Restored",
  baseline: "Text before history began",
};

interface Doc {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  status: string;
  created_at: string;
  applied_at: string | null;
  has_text: boolean;
  uploaded_by_name: string | null;
  risk_flags?: string[];
  agent_instance_id?: string | null;
  processing_detail?: string | null;
  extraction_method?: string | null;
  processed_at?: string | null;
}

function documentStatus(d: Doc) {
  if (d.status === "processing") return d.processing_detail ?? "Processing…";
  if (d.status === "failed") return d.processing_detail ?? "Could not read this document";
  if (d.status === "unsupported") return d.processing_detail ?? "Not searchable; OCR isn't supported";
  if (d.status === "rejected") return "Not approved for AI use";
  if (d.risk_flags?.length) return "Held for iAcquire review";
  if (d.agent_instance_id && d.has_text && d.applied_at) return "Available to its assigned profile";
  if (d.has_text && d.applied_at) return "Readable by your AI Growth Partner";
  if (d.has_text) return "Pending review";
  return "Stored for your team";
}

function size(n: number) {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

const needsInformation = (s: Section) => !s.content.trim() && !s.held;
const EXAMPLES: Record<string, string> = {
  business_description: "Example — We repair residential roofs in Cebu. Most customers book an inspection before requesting a quote.",
  products_services: "Example — We offer roof inspections and leak repairs. We do not install solar panels.",
  faq: "Example — Do you offer estimates? Yes, after an on-site inspection.",
  business_hours: "Example — Monday to Friday, 9 am to 5 pm, Manila time. Closed on public holidays.",
};

export function KnowledgeCenter({ sections, documents, canEdit, accept, timeZone, loadHistory, restoreRevision, scope }: { sections: Section[]; documents: Doc[]; canEdit: boolean; accept: string; timeZone: string; loadHistory?: LoadHistory; restoreRevision?: RestoreRevision; scope?: KnowledgeScope }) {
  const approved = sections.filter((s) => s.content.trim()).length;
  const reviews = sections.filter((s) => s.held).length;
  const next = sections.find(needsInformation);
  const [search, setSearch] = React.useState("");
  const [filter, setFilter] = React.useState("all");
  const [jump, setJump] = React.useState<{ key: string } | null>(null);
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>(() => sections.length ? { [sections[0].key]: true } : {});
  const visible = sections.filter((s) => (filter === "all" || filter === "missing" && needsInformation(s) || filter === "review" && s.held) &&
    [s.label, s.hint, s.content, s.pendingContent].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const resetFilters = () => { setFilter("all"); setSearch(""); };
  return (
    <div className="module-stack space-y-4 sm:space-y-6" data-aqi-target="knowledge.list">
      <section className="workspace-hero workspace-hero-blue !p-5 sm:!p-7" aria-labelledby="knowledge-title">
        <div className="relative grid min-w-0 items-center gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(230px,30%)] lg:gap-8">
          <div>
            <h1 id="knowledge-title" className="flex items-center gap-2.5 text-[22px] font-semibold leading-tight tracking-tight sm:text-[30px]">
              <BookOpen aria-hidden className="size-6 shrink-0 text-primary-ink" />Knowledge Center
            </h1>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-ink-2">
              {!canEdit ? "See the company facts your AI Growth Partner can use. Ask an owner or manager to make changes."
                : approved ? "Keep your business details current. Your AI Growth Partner can use approved text in its next conversation."
                  : "Give your AI Growth Partner the facts it can use. Start with what you offer and who you serve."}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1">
              {canEdit && next && <Button size="sm" variant="brand" className="h-auto min-h-11 max-w-full whitespace-normal py-2 sm:min-h-10" onClick={() => {
                resetFilters();
                setExpanded((current) => ({ ...current, [next.key]: true }));
                setJump({ key: next.key });
              }}>
                Add {next.label.toLowerCase()} <ArrowRight className="size-4 shrink-0" aria-hidden />
              </Button>}
              <a href="#knowledge-documents" className="inline-flex min-h-10 items-center gap-1.5 text-[13px] font-semibold text-primary-ink hover:underline">
                <FileText className="size-4" aria-hidden />Documents ({documents.length})
              </a>
            </div>
          </div>
          <div className="min-w-0 rounded-xl border border-line bg-surface/80 px-4 py-3 sm:p-5">
            <p className="flex flex-wrap items-center justify-between gap-1 text-[12px] text-muted">
              <strong className="font-semibold text-ink">{approved} of {sections.length} with approved text</strong>
              {reviews > 0 && <span className="font-medium text-warning-ink">{reviews} in review</span>}
            </p>
            <div className="mt-2.5 flex gap-1" aria-hidden>{sections.map((s) => (
              <span key={s.key} className={cn("h-1.5 flex-1 rounded-full", s.content.trim() ? "bg-primary" : s.held ? "bg-warning" : "bg-surface-3")} />
            ))}</div>
          </div>
        </div>
      </section>
      <DataToolbar>
        <div className="relative w-full max-w-sm"><Search className="absolute left-3 top-3 size-4 text-muted" aria-hidden /><Input type="search" aria-label="Search business knowledge" placeholder="Find a section or business fact…" className="pl-10" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter knowledge sections">
          {[{ key: "all", label: "All sections" }, { key: "missing", label: "Needs information" }, { key: "review", label: "In review" }].map((f) => (
            <Button key={f.key} size="sm" variant={filter === f.key ? "soft" : "ghost"} aria-pressed={filter === f.key} className="px-2 text-[13px] sm:px-3" onClick={() => setFilter(f.key)}>{f.label}</Button>
          ))}
        </div>
      </DataToolbar>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="space-y-3 xl:col-span-2">
          {sections.map((s) => (
            <div key={s.key} hidden={!visible.includes(s)}>
              <SectionEditor section={s} scope={scope} jump={jump?.key === s.key ? jump : null} canEdit={canEdit} timeZone={timeZone}
                open={Boolean(expanded[s.key])} onToggle={() => setExpanded((current) => ({ ...current, [s.key]: !current[s.key] }))}
                loadHistory={loadHistory} restoreRevision={restoreRevision} />
            </div>
          ))}
          {!visible.length && <Card className="p-6 text-center"><p role="status" className="text-sm font-semibold">{search.trim() ? "No sections match this search." : filter === "review" ? "No updates are waiting for review." : "No empty sections in this view."}</p><Button variant="soft" size="sm" className="mt-3" onClick={resetFilters}>Show all sections</Button></Card>}
        </div>
        <Documents scope={scope} documents={documents} canEdit={canEdit} accept={accept} timeZone={timeZone} />
      </div>
    </div>
  );
}

function SectionEditor({ section, canEdit, timeZone, open, onToggle, loadHistory, restoreRevision, scope, jump }: {
  section: Section; canEdit: boolean; timeZone: string; open: boolean; onToggle: () => void;
  loadHistory?: LoadHistory; restoreRevision?: RestoreRevision; scope?: KnowledgeScope; jump: { key: string } | null;
}) {
  const router = useRouter();
  const input = React.useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = React.useState<{ value: string; revision: number; held: boolean } | null>(null);
  const [issue, setIssue] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [refreshing, startRefresh] = React.useTransition();
  const revision = section.revision ?? section.version;
  const saved = section.pendingContent ?? section.content;
  const value = draft?.value ?? saved;
  const dirty = value !== saved;
  const stale = dirty && draft !== null && (draft.revision !== revision || draft.held !== section.held);
  const busy = saving || refreshing;
  const editScope = scope ? { ...scope, revision, held: section.held } : undefined;

  // A refresh can confirm a save even when the response was lost. Follow subsequent updates normally.
  if (draft && !dirty) setDraft(null);

  React.useEffect(() => {
    if (jump) {
      input.current?.focus({ preventScroll: true });
      input.current?.scrollIntoView?.({ block: "center" });
    }
  }, [jump]);

  const refresh = () => {
    setIssue(null);
    startRefresh(() => router.refresh());
  };

  const save = async () => {
    if (!draft || stale || !dirty || issue || busy || !canEdit) return;
    setSaving(true);
    try {
      const res = await saveKnowledgeAction(section.key, draft.value, editScope);
      if (!res.ok) {
        if (res.code === "internal") setIssue("We couldn’t confirm the save. Check the latest version before trying again.");
        else if (res.code === "conflict") setIssue(res.error);
        else toast.error(res.error);
        return;
      }
      if (res.data.held) toast.warning("Saved for review", { description: "Your update will stay out of use until it is approved." });
      else toast.success(`${section.label} saved`);
      setDraft(null);
      refresh();
    } catch {
      setIssue("We couldn’t confirm the save. Your draft is still here. Check the latest version before trying again.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card className={cn("overflow-hidden transition", open && "shadow-float")}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-3 px-4 py-4 text-left sm:px-5">
        <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg", section.content ? "bg-success-soft text-success-ink" : "bg-surface-2 text-faint")}>
          {section.content ? <CheckCircle2 className="size-4" /> : <FileText className="size-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[14.5px] font-semibold">{section.label}</span>
          {(!open || section.content) && (
            <span className="block truncate text-[13px] text-muted">{section.content ? section.content.slice(0, 90) : section.hint}</span>
          )}
        </span>
        {dirty ? <Badge tone="warning">Unsaved</Badge> : section.held ? (
          <Badge tone="warning">
            <ShieldAlert className="size-3" /> In review
          </Badge>
        ) : section.appliedAt && section.content.trim() ? (
          <span className="hidden text-[12px] text-faint sm:block">Applied {relativeTime(section.appliedAt)}</span>
        ) : null}
        <ChevronDown className={cn("size-4 shrink-0 text-muted transition-transform", open && "rotate-180")} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22 }} className="overflow-hidden">
            <div className="space-y-3 border-t border-line px-4 pb-5 pt-4 sm:px-5">
              <p id={`hint-${section.key}`} className="text-[13px] leading-relaxed text-muted">{section.hint}</p>
              {section.held && (
                <div className="space-y-2 rounded-xl bg-warning-soft px-3 py-2.5 text-[13px] leading-relaxed text-warning-ink">
                  <p>{section.content ? "Your update is waiting for review. The last approved text remains available to your Partner." : "This section is waiting for review. Your Partner cannot use the proposed text yet."}</p>
                  {section.content && <details>
                    <summary className="cursor-pointer font-semibold">View approved text</summary>
                    <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{section.content}</p>
                  </details>}
                  {canEdit && <p>Saving again replaces the update in review.</p>}
                </div>
              )}
              <label htmlFor={`k-${section.key}`} className={cn("block text-[13px] font-medium", !section.held && "sr-only")}>
                {section.label}
                {section.held && " · Proposed update"}
              </label>
              <Textarea ref={input} id={`k-${section.key}`} aria-describedby={`hint-${section.key}`} rows={5} maxLength={12000}
                placeholder={canEdit ? EXAMPLES[section.key] : "No text supplied"} className="scroll-mt-24 placeholder:text-muted"
                value={value} readOnly={!canEdit || busy} onChange={(e) => {
                  const value = e.target.value;
                  setDraft(value === saved ? null : stale && draft ? { ...draft, value } : { revision, held: section.held, value });
                }} />
              {stale ? (
                <div role="alert" className="space-y-2 rounded-xl bg-warning-soft p-3 text-[13px] text-warning-ink">
                  <p>This section changed elsewhere. Copy any wording you want to keep before loading the latest version.</p>
                  <details>
                    <summary className="cursor-pointer font-semibold">Compare latest text</summary>
                    <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{saved || "No text"}</p>
                  </details>
                  <Button variant="secondary" size="sm" onClick={() => { setDraft(null); setIssue(null); }}>Load latest version</Button>
                </div>
              ) : issue ? (
                <div role="alert" className="space-y-2 rounded-xl bg-warning-soft p-3 text-[13px] text-warning-ink">
                  <p>{issue}</p>
                  <Button size="sm" variant="secondary" onClick={refresh} disabled={busy}>Check latest version</Button>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted [overflow-wrap:anywhere]">
                  <Clock className="size-3.5 shrink-0" aria-hidden />
                  {dirty ? `${value.length.toLocaleString("en-US")} of 12,000 characters` : section.held ? `Waiting for review · v${revision}` : section.updatedAt ? `v${section.version} · ${section.updatedBy ?? "Someone"} · ${formatDateTime(section.updatedAt, timeZone)}` : "Not written yet"}
                </span>
                {loadHistory && section.updatedAt ? (
                  <HistoryDrawer section={section} scope={editScope} canEdit={canEdit} locked={dirty || busy || Boolean(issue)} timeZone={timeZone} loadHistory={loadHistory} restoreRevision={restoreRevision} />
                ) : null}
                {canEdit && (
                  <div className="flex gap-2">
                    {dirty && !stale && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDraft(null); setIssue(null); }}>
                        Discard
                      </Button>
                    )}
                    <Button
                      size="sm"
                      disabled={!dirty || stale || Boolean(issue) || busy}
                      loading={saving}
                      onClick={save}
                    >
                      Save
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  );
}

/** Every saved version of one section, newest first, with a way back to an earlier one. A restore is checked again like any edit, so it may be held for review. */
function HistoryDrawer({ section, canEdit, timeZone, loadHistory, restoreRevision, scope, locked }: { section: Section; canEdit: boolean; timeZone: string; loadHistory: LoadHistory; restoreRevision?: RestoreRevision; scope?: KnowledgeEditScope; locked: boolean }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [rows, setRows] = React.useState<KnowledgeRevisionView[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [restoring, setRestoring] = React.useState<string | null>(null);
  const [openedAt, setOpenedAt] = React.useState<KnowledgeEditScope | undefined>();
  const generation = React.useRef(0);
  const changed = openedAt?.revision !== scope?.revision || openedAt?.held !== scope?.held;
  const load = async () => {
    const request = ++generation.current;
    setOpenedAt(scope);
    setRows(null);
    setError(null);
    try {
      const res = scope ? await loadHistory(section.key, scope) : await loadHistory(section.key);
      if (generation.current !== request) return;
      if (res.ok) setRows(res.data);
      else setError(res.error);
    } catch {
      if (generation.current === request) setError("The history could not be loaded. Please try again.");
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setOpen(true);
          void load();
        }}
        aria-label={`Version history for ${section.label}`}
      >
        <History className="size-4" aria-hidden /> History
      </Button>
      <Sheet open={open} onOpenChange={setOpen} title={`${section.label} history`} description={canEdit ? "Up to 50 recent versions. Restoring one saves a new version and checks the text again." : "Up to 50 recent versions."}>
        <div className="space-y-3 overflow-y-auto p-5">
          {error || changed ? <div role="alert" className="space-y-2 rounded-xl bg-warning-soft px-3 py-2 text-[13px] text-warning-ink">
            <p>{changed ? "This section changed. Check the latest version before restoring." : error}</p>
            <Button size="sm" variant="secondary" onClick={() => { setOpen(false); router.refresh(); }}>Refresh section</Button>
          </div> : null}
          {canEdit && locked && <p className="text-[13px] text-muted">Finish or discard your edit before restoring a version.</p>}
          {!rows && !error ? <p className="text-[13px] text-muted" role="status">Loading history…</p> : null}
          {rows && rows.length === 0 ? <p className="text-[13px] text-muted">No earlier versions yet. Versions are kept from your next save.</p> : null}
          {rows?.map((rev) => {
            const status = REVISION_STATUS[rev.review_status];
            const current = rev.review_status === "approved" && rev.version === section.version && rev.content === section.content;
            return (
              <Card key={rev.id} className="p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[13px] font-semibold">Version {rev.version}</p>
                  <Badge tone={status.tone}>{status.label}</Badge>
                  {current ? <Badge tone="primary">{section.appliedAt && section.content.trim() ? "In use now" : "Current version"}</Badge> : null}
                </div>
                <p className="mt-1 text-[12px] text-muted">
                  {REVISION_SOURCE[rev.source]}
                  {rev.restored_from_version ? ` (version ${rev.restored_from_version})` : ""} · {rev.actor_name ?? "Someone"} · {formatDateTime(rev.created_at, timeZone)}
                </p>
                <pre className="scrollbar-thin mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-[13px]">{rev.content || "(empty)"}</pre>
                {canEdit && restoreRevision && !current && !locked && !changed && !error ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="mt-2"
                    loading={restoring === rev.id}
                    disabled={restoring !== null}
                    aria-label={`Restore version ${rev.version} of ${section.label}`}
                    onClick={async () => {
                      if (restoring) return;
                      setRestoring(rev.id);
                      try {
                        const res = openedAt ? await restoreRevision(section.key, rev.id, openedAt) : await restoreRevision(section.key, rev.id);
                        if (!res.ok) {
                          setError(res.code === "internal" ? "We couldn’t confirm the restore. Check the latest version before trying again." : res.error);
                          return;
                        }
                        if (res.data.held) toast.warning("Restored for review", { description: "This version needs approval before it can be used." });
                        else toast.success("Version restored");
                        setOpen(false);
                        router.refresh();
                      } catch {
                        setError("We couldn’t confirm the restore. Check the latest version before trying again.");
                      } finally {
                        setRestoring(null);
                      }
                    }}
                  >
                    <RotateCcw className="size-4" aria-hidden /> Restore this version
                  </Button>
                ) : null}
              </Card>
            );
          })}
        </div>
      </Sheet>
    </>
  );
}

function Documents({ documents, canEdit, accept, timeZone, scope }: { documents: Doc[]; canEdit: boolean; accept: string; timeZone: string; scope?: KnowledgeScope }) {
  const router = useRouter();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [drag, setDrag] = React.useState(false);
  const [uploading, setUploading] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<Doc | null>(null);
  const [reprocessing, setReprocessing] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [uncertain, setUncertain] = React.useState(false);
  const [checking, startCheck] = React.useTransition();
  const busy = Boolean(uploading || reprocessing || deleting || uncertain || checking);

  const upload = async (file: File) => {
    if (busy || !canEdit) return;
    if (!file.size) return toast.error("The file is empty. Choose a document with text.");
    if (file.size > 10 * 1024 * 1024) return toast.error("Files can be up to 10 MB.");
    setUploading(file.name);
    const fd = new FormData();
    fd.append("file", file);
    if (scope) {
      fd.append("workspaceId", scope.workspaceId);
      fd.append("viewerId", scope.viewerId);
    }
    try {
      const res = await fetch("/api/knowledge/upload", { method: "POST", body: fd });
      const data = await res.json();
      if (res.status >= 500) return setUncertain(true);
      if (!res.ok) return toast.error(data.error ?? "Upload failed.");
      if (!data?.id || !data.filename || !["failed", "unsupported", "ready"].includes(data.status)) return setUncertain(true);
      if (data.status === "failed" || data.status === "unsupported") {
        toast.warning(`${data.filename} stored, but its text couldn't be read`, { description: data.processingDetail ?? "Upload a text version if you need it used in conversations." });
      } else if (data.held) {
        toast.warning(`${data.filename} uploaded`, { description: "Held for iAcquire review before AI use." });
      } else if (data.hasText) {
        toast.success(`${data.filename} uploaded`, { description: "Its extracted text is ready for your AI Growth Partner." });
      } else {
        toast.warning(`${data.filename} stored`, { description: "No usable text was found. Upload a text version to share it with your Partner." });
      }
      router.refresh();
    } catch {
      setUncertain(true);
    } finally {
      setUploading(null);
    }
  };

  return (
    <Card id="knowledge-documents" className="min-w-0 scroll-mt-24 self-start" data-aqi-target="knowledge.upload">
      <CardHeader>
        <div>
          <CardTitle>Reference documents</CardTitle>
          <CardDescription>Private to your workspace. PDF, Word, text, Markdown or CSV up to 10 MB.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {uncertain && <div role="alert" className="space-y-2 rounded-xl bg-warning-soft p-3 text-[13px] text-warning-ink">
          <p>We couldn’t confirm that change. Check your files before trying again.</p>
          <Button size="sm" variant="secondary" onClick={() => startCheck(() => { setUncertain(false); router.refresh(); })}>Check files</Button>
        </div>}
        <p className="rounded-xl border border-line bg-surface-2/60 p-3 text-[12px] leading-relaxed text-muted">
          {KNOWLEDGE_GUIDANCE.upload.description}
        </p>
        {canEdit && (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = e.dataTransfer.files[0];
              if (f) void upload(f);
            }}
            className={cn("flex flex-col items-center rounded-2xl border-2 border-dashed px-4 py-7 text-center transition", drag ? "border-primary bg-primary-soft/40" : "border-line")}
          >
            <UploadCloud className="size-7 text-primary" />
            <p className="mt-2 max-w-full text-[14px] font-medium [overflow-wrap:anywhere]">{uploading ? `Uploading ${uploading}…` : "Drop a file here"}</p>
            <p className="text-[12px] text-muted">or</p>
            <Button size="sm" variant="secondary" className="mt-2" disabled={busy} loading={Boolean(uploading)} onClick={() => inputRef.current?.click()}>
              Choose file
            </Button>
            <input
              ref={inputRef}
              type="file"
              disabled={busy}
              accept={accept}
              className="sr-only"
              aria-label="Upload a reference document"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void upload(f);
                e.target.value = "";
              }}
            />
          </div>
        )}
        {documents.length === 0 ? (
          <p className="py-4 text-center text-[14px] text-muted">No documents yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {documents.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-ink-2">
                  <FileText className="size-4" />
                </span>
                <div className="min-w-[min(100%,140px)] flex-1 [overflow-wrap:anywhere]">
                  <p className="text-[14px] font-medium">{d.filename}</p>
                  <p className="text-[12px] text-muted">
                    {size(d.size_bytes)} · {documentStatus(d)} · {formatDateTime(d.created_at, timeZone)}
                  </p>
                </div>
                <div className="ml-auto flex items-center">
                  <a href={`/api/knowledge/documents/${d.id}`} className="flex size-11 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink" aria-label={`Download ${d.filename}`}>
                    <Download className="size-4" />
                  </a>
                  {canEdit && ["failed", "unsupported", "processing"].includes(d.status) && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Retry processing ${d.filename}`}
                      onClick={async () => {
                        setReprocessing(d.id);
                        try {
                          const res = await reprocessKnowledgeDocumentAction(d.id);
                          if (!res.ok) {
                            if (res.code === "internal") setUncertain(true);
                            else toast.error(res.error);
                            return;
                          }
                          if (res.data.held) toast.warning("Document held for review", { description: "Your Partner cannot use this text until it is approved." });
                          else if (res.data.status === "ready" && res.data.hasText) toast.success("Document processed");
                          else toast.warning("Still not searchable", { description: res.data.processingDetail ?? "Upload a text version if you need it used in conversations." });
                          router.refresh();
                        } catch {
                          setUncertain(true);
                        } finally {
                          setReprocessing(null);
                        }
                      }}
                      className="flex min-h-11 items-center rounded-lg px-2 text-[12px] font-medium text-primary hover:bg-surface-2 disabled:opacity-50"
                    >
                      {reprocessing === d.id ? "Retrying…" : "Retry"}
                    </button>
                  )}
                  {canEdit && (
                    <button type="button" disabled={busy} onClick={() => setConfirm(d)} className="flex size-11 items-center justify-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger-ink" aria-label={`Delete ${d.filename}`}>
                      <Trash2 className="size-4" />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[12px] leading-relaxed text-muted">Your Partner can use approved text from shared documents. For scans, encrypted PDFs or damaged files, upload a copy with selectable text.</p>
      </CardContent>
      <Dialog
        open={Boolean(confirm)}
        onOpenChange={(o) => { if (!o && !deleting) setConfirm(null); }}
        title={`Delete ${confirm?.filename}?`}
        description="The file is removed from storage and your AI Growth Partner stops using it."
        size="sm"
        footer={
          <>
            <Button variant="secondary" disabled={deleting} onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={deleting}
              onClick={async () => {
                if (!confirm || busy) return;
                setDeleting(true);
                try {
                  const res = await fetch(`/api/knowledge/documents/${confirm.id}`, { method: "DELETE" });
                  if (res.status >= 500) return setUncertain(true);
                  if (!res.ok) return toast.error((await res.json().catch(() => ({}))).error ?? "Couldn't delete.");
                  if (!(await res.json()).ok) return setUncertain(true);
                  toast.success("Document deleted");
                  router.refresh();
                } catch {
                  setUncertain(true);
                } finally {
                  setConfirm(null);
                  setDeleting(false);
                }
              }}
            >
              Delete
            </Button>
          </>
        }
      />
    </Card>
  );
}
