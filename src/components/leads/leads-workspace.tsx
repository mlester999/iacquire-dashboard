"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Info,
  Loader2,
  MapPin,
  Radar,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Target,
  X,
} from "lucide-react";
import { AgentStatusBadge } from "@/components/brand";
import { Button, ButtonLink } from "@/components/ui/button";
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState, Field, Input, Select, Textarea } from "@/components/ui/primitives";
import { AvatarTile, InfoChip, StatusPill, type StatusTone } from "@/components/ui/status";
import { AccentTop, IconTile, Panel } from "@/components/overview/panel";
import { Segmented, Sheet, Switch, Tabs } from "@/components/ui/overlays";
import { PageHero,CoverageBar } from "@/components/ui/workspace";
import { addLeadCompanyEvidenceAction, createResearchAction, requestCrmImportAction, retryResearchAction, reviewLeadsAction, saveTargetingAction, type LeadCompanyEvidenceActionState } from "@/app/actions/leads";
import { type AgentStatus } from "@/lib/agents";
import {
  INFLUENCER_PLATFORM_ADAPTERS, INFLUENCER_RESEARCH_AVAILABLE, TARGETING_CHANGED, TARGETING_TAG_LENGTH,
  TARGETING_TAG_LIMITS, type Targeting, type TargetingTag,
} from "@/lib/leads-targeting";
import { WorkViewContext } from "@/components/work/use-work-action";
import type { WorkViewScope } from "@/lib/work-view-scope";
import { LEAD_EXPORT_LIMIT, LEAD_PAGE_SIZE, leadViewUrl, parseLeadView, type LeadCounts, type LeadView } from "@/lib/lead-view";
import { useUrlSearch } from "@/components/crm/url-search";
import { WorkJobPanel } from "@/components/work/job-progress";
import { LeadListUploadForm } from "@/components/leads/lead-list-upload-form";
import { leadSourceLabel } from "@/lib/lead-list-upload";
import { FSA_DIRECTORY_LICENCE, FSA_DIRECTORY_NAME, type ResearchSourceKey } from "@/lib/lead-research-sources";
import { cn, formatDateTime, relativeTime, sentenceCase } from "@/lib/utils";

interface Lead {
  id: string;
  business_name: string;
  website: string | null;
  domain: string | null;
  industry: string | null;
  location: string | null;
  source_platform?: string;
  score: number | null;
  score_breakdown: Record<string, number>;
  qualification_summary: string | null;
  qualification_state: "evidence_backed" | "needs_evidence" | "duplicate" | "possible_duplicate" | "disqualified";
  qualification_reasons: string[];
  recommended_next_action: string;
  buying_signals: string[];
  signal_records: Array<{
    signal: string;
    source: string | null;
    evidence_url: string | null;
    recorded_at: string | null;
    confidence: number | null;
    client_fit: string | null;
  }>;
  evidence: Array<{ url: string; observed_at?: string | null; reviewed_at?: string | null; summary?: string | null; source?: ResearchSourceKey | "tenant_upload" | "reviewer_company_website" | null }>;
  duplicate_status: string;
  duplicate_matches?: Array<{ kind: "lead" | "crm_company"; id: string; label: string; domain: string | null }>;
  public_contact?: { name?: string | null; role?: string | null; email?: string | null; phone?: string | null; source_url?: string | null };
  review_status: "pending" | "approved" | "rejected";
  crm_sync_status: string;
  crm_company_id?: string | null;
  created_at: string;
}

interface ResearchRequest {
  id: string;
  prompt: string;
  campaign_type: string;
  status: string;
  result_count: number;
  failure_reason: string | null;
  created_at: string;
  completed_at: string | null;
  requested_by_name: string | null;
  retained_profile?: boolean;
  work_job_id: string | null;
  job_status: string | null;
  job_stage: string | null;
  job_stage_label: string | null;
  job_progress: Record<string, unknown> | null;
}

const QUALIFICATION_LABEL: Record<Lead["qualification_state"], string> = {
  evidence_backed: "Cited evidence present",
  needs_evidence: "Needs more evidence",
  duplicate: "Duplicate found",
  possible_duplicate: "Possible duplicate",
  disqualified: "Disqualified by targeting",
};
const QUALIFICATION_TONE: Record<Lead["qualification_state"], StatusTone> = {
  evidence_backed: "success",
  needs_evidence: "warning",
  duplicate: "danger",
  possible_duplicate: "warning",
  disqualified: "danger",
};

const SCORE_LABELS: Record<string, [string, number]> = {
  service_fit: ["Service fit", 30],
  problem_evidence: ["Problem evidence", 25],
  buying_intent: ["Buying signal", 20],
  market_fit: ["Market fit", 15],
  source_quality: ["Source quality", 10],
};

function ScorePill({ score }: { score: number | null }) {
  if (score === null) return <StatusPill tone="neutral" size="sm" dot={false}>No score</StatusPill>;
  const tone: StatusTone = score >= 75 ? "success" : score >= 50 ? "primary" : "neutral";
  return (
    <span title={`Fit score ${score} of 100`} className="inline-flex items-center gap-2">
      <StatusPill tone={tone} dot={false} className="min-w-10 justify-center tabular-nums">{score}</StatusPill>
      <span aria-hidden className="hidden h-1.5 w-12 overflow-hidden rounded-full bg-surface-3 lg:block"><span className={cn("block h-full rounded-full", tone === "success" ? "bg-success" : tone === "primary" ? "bg-primary" : "bg-faint")} style={{ width: `${Math.max(4, Math.min(100, score))}%` }} /></span>
    </span>
  );
}

const SYNC_TONE: Record<string, StatusTone> = { not_synced: "neutral", awaiting_approval: "warning", blocked: "warning", synced: "success", failed: "danger" };
const REVIEW_TONE: Record<Lead["review_status"], StatusTone> = { pending: "warning", approved: "success", rejected: "danger" };

function DuplicateChip({ status }: { status: string }) {
  return status === "no_match" ? <InfoChip icon={<CheckCircle2 />}>No duplicates</InfoChip> : <StatusPill tone="warning" size="sm">{sentenceCase(status)}</StatusPill>;
}

const SYNC_LABEL: Record<string, string> = {
  not_synced: "Not in CRM",
  awaiting_approval: "Import awaiting approval",
  blocked: "CRM import on hold",
  synced: "In CRM",
  failed: "CRM import failed",
};

function needsCompanyEvidence(lead: Lead) {
  return lead.qualification_state === "needs_evidence"
    && ["approved_source", "synthetic_fixture"].includes(lead.source_platform ?? "")
    && lead.evidence.some((item) => item.source === "fsa_directory" || item.source === "openstreetmap");
}

function canRequestLeadImport(lead: Lead) {
  return lead.review_status === "approved" && lead.qualification_state === "evidence_backed" && lead.duplicate_status === "no_match"
    && ["not_synced", "blocked", "failed"].includes(lead.crm_sync_status);
}

function useLeadScope() {
  const scope = React.useContext(WorkViewContext);
  if (!scope) throw new Error("Lead controls require a workspace.");
  return scope;
}

export function LeadsWorkspace(props: {
  scope: WorkViewScope;
  view: LeadView;
  counts: LeadCounts;
  leads: Lead[];
  requests: ResearchRequest[];
  targeting: Targeting | null;
  hunterReady: boolean;
  hunterStatus: AgentStatus;
  canResearch: boolean;
  canUpload?: boolean;
  canReview: boolean;
  canViewApprovals: boolean;
  canExport: boolean;
  timeZone: string;
}) {
  const router = useRouter();
  const [changing, startTransition] = React.useTransition();
  const { scope, view, counts } = props;
  const selectTab = (tab: string) => startTransition(() => {
    router.push(leadViewUrl(parseLeadView({ tab }, Boolean(props.canUpload))), { scroll: false });
  });
  const exportParams = new URLSearchParams({ workspaceId: scope.workspaceId, viewerId: scope.viewerId, status: view.status, sort: view.sort });
  if (view.q) exportParams.set("q", view.q);
  if (view.handoff) exportParams.set("handoff", "1");
  const review = view.tab === "review";
  return (
    <WorkViewContext.Provider value={scope}>
      <div className="space-y-6">
        <PageHero
          eyebrow="Lead intelligence"
          title="Leads"
          description={props.canReview
            ? "Review the sources behind each lead. Approving a lead confirms fit. Adding it to your CRM takes a separate approval."
            : "Check the sources, fit scores and review decisions for your workspace’s leads."}
          icon={<Radar className="size-4" />}
          action={props.canExport && counts.matching > 0 ? (
            <ButtonLink href={`/api/leads/export?${exportParams}`} variant="secondary" prefetch={false}>
              <Download className="size-4" aria-hidden />
              {counts.matching > LEAD_EXPORT_LIMIT ? `Export first ${LEAD_EXPORT_LIMIT} matches` : `Export ${counts.matching} ${counts.matching === 1 ? "lead" : "leads"} as CSV`}
            </ButtonLink>
          ) : undefined}
          aside={<div className="min-w-0 rounded-2xl border border-line bg-surface/90 p-5">
            <p className="text-[12px] font-medium uppercase tracking-wider text-muted">Your lead pipeline</p>
            <div className="mt-2 flex flex-wrap items-baseline gap-2">
              <strong className="text-[30px] font-semibold tracking-tight tabular-nums">{counts.total.toLocaleString("en-US")}</strong>
              <span className="text-[14px] text-muted">{counts.total === 1 ? "candidate" : "candidates"}</span>
            </div>
            <div className="mt-3"><CoverageBar label="Lead review status" parts={[
              { label: "Review", count: counts.pending, color: "var(--warning)" },
              { label: "Approved", count: counts.approved, color: "var(--success)" },
              { label: "Other", count: counts.total - counts.pending - counts.approved, color: "var(--muted)" },
            ]} /></div>
          </div>}
        />
        <HunterBanner ready={props.hunterReady} status={props.hunterStatus} canResearch={props.canResearch} />
        <div data-aqi-target="leads.tabs" aria-busy={changing}>
          <Tabs
            id="leads-tabs"
            className="flex-wrap"
            value={view.tab}
            onValueChange={selectTab}
            items={[
              { value: "review", label: "Review queue", count: counts.pending },
              { value: "all", label: "All leads", count: counts.total },
              { value: "research", label: "Research" },
              ...(props.canUpload ? [{ value: "upload", label: "Upload CSV" }] : []),
              { value: "targeting", label: "Targeting rules" },
            ]}
          >
            {changing && <p className="mb-2 text-sm text-muted" role="status">Loading leads…</p>}
            {(review || view.tab === "all") && <LeadTable
              key={view.tab} view={view} counts={counts} leads={props.leads} canReview={props.canReview}
              timeZone={props.timeZone} changing={changing} canViewApprovals={props.canViewApprovals}
              emptyTitle={review ? "No leads waiting for review" : "No leads yet"}
              emptyBody={review && counts.total > 0 ? "Your queue is clear. You can find past decisions in All leads."
                : props.canUpload ? "Start a research request or upload a company list. New candidates appear here for review."
                : "New candidates appear here when your workspace has leads to review."}
              emptyAction={review && counts.total > 0
                ? <Button variant="secondary" size="sm" onClick={() => selectTab("all")}>View all leads</Button>
                : props.canResearch
                  ? <Button variant="secondary" size="sm" onClick={() => selectTab("research")}>Open research</Button>
                  : undefined}
            />}
            {view.tab === "research" && <ResearchPanel {...props} />}
            {view.tab === "upload" && props.canUpload && <LeadListUploadForm scope={scope} openReview={() => selectTab("review")} />}
            {view.tab === "targeting" && props.targeting && <TargetingForm targeting={props.targeting} canEdit={props.canResearch} />}
          </Tabs>
        </div>
      </div>
    </WorkViewContext.Provider>
  );
}

function HunterBanner({ ready, status, canResearch }: { ready: boolean; status: AgentStatus; canResearch: boolean }) {
  return (
    <div className="card-surface relative flex flex-col gap-3 overflow-hidden rounded-2xl p-4 sm:flex-row sm:items-center">
      <AccentTop tone={ready ? "success" : "warning"} />
      <IconTile tone={ready ? "success" : "warning"} size="md"><Sparkles className="size-5" /></IconTile>
      <div className="relative min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">
          AI Growth Partner <AgentStatusBadge status={status} />
        </p>
        <p className="mt-0.5 text-[14px] text-muted">{!canResearch ? "Workspace owners and admins can request research. You can follow its progress in Research history." : ready ? "Research uses only sources enabled with saved request and spend limits in Growth Partner Settings. If no discovery source is enabled, the run stays blocked." : "You can save research requests now. Choose Run now in Research history when AI Growth Partner is ready."}</p>
      </div>
    </div>
  );
}

function LeadTable({ leads, counts, view, canReview, canViewApprovals, timeZone, emptyTitle, emptyBody, emptyAction, changing }: {
  leads: Lead[];
  counts: LeadCounts;
  view: LeadView;
  canReview: boolean;
  canViewApprovals: boolean;
  timeZone: string;
  emptyTitle: string;
  emptyBody: string;
  emptyAction?: React.ReactNode;
  changing: boolean;
}) {
  const router = useRouter();
  const scope = useLeadScope();
  const [navigating, startTransition] = React.useTransition();
  const [saving, setSaving] = React.useState(false);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [openLeadId, setOpenLeadId] = React.useState<string | null>(null);
  const [shown, setShown] = React.useState(view);
  if (shown !== view) {
    setShown(view);
    setSelected([]);
    if (leadViewUrl(shown) !== leadViewUrl(view)) setOpenLeadId(null);
  }
  const navigate = (patch: Partial<LeadView>, replace = false) => {
    setSelected([]);
    const url = leadViewUrl({ ...view, page: 1, ...patch });
    startTransition(() => {
      if (replace) router.replace(url, { scroll: false });
      else router.push(url, { scroll: false });
    });
  };
  const search = useUrlSearch(view.q, view, (q) => navigate({ q }, true));
  const mode = view.tab;
  const searching = search.text.trim() !== view.q;
  const busy = changing || saving || searching || navigating;
  const activeLead = leads.find((lead) => lead.id === openLeadId) ?? null;
  const pages = Math.ceil(counts.matching / LEAD_PAGE_SIZE);
  const first = (view.page - 1) * LEAD_PAGE_SIZE + 1;
  const pageSelected = leads.length > 0 && leads.every((lead) => selected.includes(lead.id));
  const selectPage = (checked: boolean) => setSelected(checked ? leads.map((lead) => lead.id) : []);
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const clearFilters = () => {
    search.reset();
    navigate({ status: mode === "review" ? "pending" : "all", q: "", handoff: false });
  };

  const review = async (ids: string[], decision: "approve" | "reject") => {
    setSaving(true);
    try {
      const res = await reviewLeadsAction(scope, ids, decision);
      if (!res.ok) return toast.error(res.error);
      toast.success(`${res.data.updated} lead${res.data.updated === 1 ? "" : "s"} ${decision === "approve" ? "approved" : "rejected"}`);
      setSelected([]);
      setOpenLeadId(null);
      startTransition(() => router.refresh());
    } catch {
      toast.error("We couldn't confirm the review. Refresh to check its status before trying again.");
    } finally {
      setSaving(false);
    }
  };
  const importToCrm = async (ids: string[]) => {
    setSaving(true);
    try {
      const res = await requestCrmImportAction(scope, ids);
      if (!res.ok) return toast.error(res.error);
      toast.success("CRM import requested. An approver must review it before any records are added.", canViewApprovals
        ? { action: { label: "Approvals", onClick: () => router.push("/approvals") } }
        : undefined);
      setSelected([]);
      startTransition(() => router.refresh());
    } catch {
      toast.error("We couldn't confirm the import request. Refresh the lead status before trying again.");
    } finally {
      setSaving(false);
    }
  };

  if (!leads.length && !view.q && !view.handoff && (mode === "review" || view.status === "all")) {
    return (
      <Card>
        <EmptyState icon={<Radar className="size-5" />} title={emptyTitle} description={emptyBody} action={emptyAction} />
      </Card>
    );
  }
  const selectedLeads = leads.filter((l) => selected.includes(l.id));
  const pendingLeads = selectedLeads.filter((lead) => lead.review_status === "pending");
  const eligibleReviewIds = pendingLeads.filter((lead) => lead.qualification_state !== "disqualified" && !needsCompanyEvidence(lead)).map((lead) => lead.id);
  const eligibleImportIds = selectedLeads.filter(canRequestLeadImport).map((lead) => lead.id);
  return (
    <Card className="overflow-hidden" data-aqi-target="leads.review-table">
      {view.handoff && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-primary-soft/40 px-4 py-3">
          <span className="text-sm font-medium">Approved leads awaiting a CRM handoff</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => navigate({ handoff: false })}>Show all approved</Button>
        </div>
      )}
      <div className="flex flex-col gap-3 border-b border-line p-4 lg:flex-row lg:flex-wrap lg:items-center">
        <div className="relative min-w-[min(100%,220px)] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
          <label htmlFor={`lead-search-${mode}`} className="sr-only">
            Search leads
          </label>
          <Input id={`lead-search-${mode}`} value={search.text} maxLength={120} onChange={(e) => { setSelected([]); search.setText(e.target.value); }} placeholder="Search by name, industry or location" className="pl-9" />
        </div>
        <Select value={view.sort} disabled={busy} onChange={(event) => navigate({ sort: event.target.value as LeadView["sort"] })} aria-label="Sort leads" className="lg:max-w-44">
          <option value="newest">Newest research</option><option value="score">Highest fit score</option><option value="name">Business A–Z</option>
        </Select>
        {mode === "all" && (
          <div className="max-w-full overflow-x-auto">
          <Segmented
            id="lead-status"
            ariaLabel="Filter by review status"
            size="sm"
            value={view.status}
            onChange={(status) => { if (!busy) navigate({ status: status as LeadView["status"], handoff: false }); }}
            options={[
              { value: "all", label: "All" },
              { value: "pending", label: "Pending" },
              { value: "approved", label: "Approved" },
              { value: "rejected", label: "Rejected" },
            ]}
          />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5 text-[12px] text-muted">
        <span role="status">{searching || navigating ? "Updating leads…" : counts.matching > 0
          ? `${first}–${first + leads.length - 1} of ${counts.matching} ${counts.matching === 1 ? "lead" : "leads"}`
          : "0 leads"}</span>
        {canReview && leads.length > 0 && <label className="flex min-h-11 cursor-pointer items-center gap-2 md:hidden">
          <input type="checkbox" className="size-4 accent-[var(--primary)]" disabled={busy} checked={pageSelected} onChange={(e) => selectPage(e.target.checked)} />
          Select this page
        </label>}
      </div>
      <AnimatePresence>
        {selected.length > 0 && canReview && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden border-b border-line bg-primary-soft/40">
            <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
              <span className="text-[14px] font-medium">{selectedLeads.length} selected</span>
              <div className="ml-auto flex flex-wrap gap-2">
                {pendingLeads.length > 0 && (
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => review(pendingLeads.map((lead) => lead.id), "reject")}>
                    <X className="size-3.5" /> Reject {pendingLeads.length}
                  </Button>
                )}
                {eligibleReviewIds.length > 0 && (
                  <Button size="sm" disabled={busy} onClick={() => review(eligibleReviewIds, "approve")}>
                    <Check className="size-3.5" /> Approve {eligibleReviewIds.length}
                  </Button>
                )}
                {eligibleImportIds.length > 0 && (
                  <Button size="sm" variant="brand" disabled={busy} onClick={() => importToCrm(eligibleImportIds)}>
                    <Send className="size-3.5" /> Request CRM import for {eligibleImportIds.length}
                  </Button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="divide-y divide-line md:hidden">
        {leads.map((lead) => (
          <article key={lead.id} className={cn("px-4 py-4", selected.includes(lead.id) && "bg-primary-soft/30")}>
            <div className="flex items-start gap-3">
              {canReview && (
                <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg hover:bg-surface-2">
                  <input type="checkbox" aria-label={`Select ${lead.business_name}`} className="size-4 accent-[var(--primary)]" disabled={busy} checked={selected.includes(lead.id)} onChange={() => toggle(lead.id)} />
                </label>
              )}
              <button type="button" onClick={() => setOpenLeadId(lead.id)} className="flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary">
                <AvatarTile name={lead.business_name} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[14px] font-semibold text-ink">{lead.business_name}</span>
                  <span className="mt-0.5 block text-[12px] text-muted">{lead.industry ?? "Industry unknown"}</span>
                  <span className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <ScorePill score={lead.score} />
                    <StatusPill tone={REVIEW_TONE[lead.review_status]}>{sentenceCase(lead.review_status)}</StatusPill>
                    {lead.review_status === "approved" && <StatusPill tone={SYNC_TONE[lead.crm_sync_status] ?? "neutral"} size="sm">{SYNC_LABEL[lead.crm_sync_status] ?? sentenceCase(lead.crm_sync_status)}</StatusPill>}
                  </span>
                  <span className="mt-2 flex flex-wrap items-center gap-1.5">
                    <InfoChip icon={<MapPin />}>{lead.location ?? "Location not recorded"}</InfoChip>
                    <DuplicateChip status={lead.duplicate_status} />
                    <InfoChip icon={<Clock />}><span suppressHydrationWarning>{relativeTime(lead.created_at)}</span></InfoChip>
                  </span>
                </span>
              </button>
            </div>
          </article>
        ))}
      </div>
      <div className="scrollbar-thin hidden overflow-x-auto md:block" tabIndex={0}>
        <table className="workspace-table w-full min-w-[760px] text-left text-[14px]">
          <thead className="bg-surface-2/60 text-[12px] text-muted">
            <tr>
              {canReview && (
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label="Select all leads on this page"
                    className="size-4 accent-[var(--primary)]"
                    checked={pageSelected} disabled={busy}
                    onChange={(e) => selectPage(e.target.checked)}
                  />
                </th>
              )}
              <th className="px-3 py-3 font-medium">Business</th>
              <th className="px-3 py-3 font-medium">Location</th>
              <th className="px-3 py-3 font-medium">Fit score</th>
              <th className="px-3 py-3 font-medium">Status</th>
              <th className="px-3 py-3 font-medium">Duplicates</th>
              <th className="px-4 py-3 text-right font-medium">Researched</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {leads.map((l) => (
              <tr key={l.id} className={cn("cursor-pointer transition hover:bg-surface-2/60", selected.includes(l.id) && "bg-primary-soft/30")} onClick={() => setOpenLeadId(l.id)}>
                {canReview && (
                  <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" aria-label={`Select ${l.business_name}`} className="size-4 accent-[var(--primary)]" disabled={busy} checked={selected.includes(l.id)} onChange={() => toggle(l.id)} />
                  </td>
                )}
                <td className="px-3 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <AvatarTile name={l.business_name} size="md" />
                    <div className="min-w-0">
                      <button type="button" onClick={() => setOpenLeadId(l.id)} title={l.business_name} className="block max-w-[260px] truncate rounded-md text-left font-semibold text-ink hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary">{l.business_name}</button>
                      <p className="mt-0.5 max-w-[260px] truncate text-[12px] text-muted" title={l.industry ?? undefined}>{l.industry ?? "Industry unknown"}</p>
                    </div>
                  </div>
                </td>
                <td className="px-3 py-3">{l.location ? <InfoChip icon={<MapPin />}>{l.location}</InfoChip> : <span className="text-faint">—</span>}</td>
                <td className="px-3 py-3">
                  <ScorePill score={l.score} />
                </td>
                <td className="px-3 py-3">
                  <div className="flex flex-col items-start gap-1">
                    <StatusPill tone={REVIEW_TONE[l.review_status]}>{sentenceCase(l.review_status)}</StatusPill>
                    {l.review_status === "approved" && <StatusPill tone={SYNC_TONE[l.crm_sync_status] ?? "neutral"} size="sm">{SYNC_LABEL[l.crm_sync_status] ?? sentenceCase(l.crm_sync_status)}</StatusPill>}
                  </div>
                </td>
                <td className="px-3 py-3"><DuplicateChip status={l.duplicate_status} /></td>
                <td className="px-4 py-3 text-right text-[13px] tabular-nums text-muted" title={formatDateTime(l.created_at, timeZone)}><span suppressHydrationWarning>{relativeTime(l.created_at)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {leads.length === 0 && <EmptyState compact icon={<Search className="size-5" />} title="No matching leads" description="Try another search or review status." action={<Button variant="secondary" size="sm" onClick={clearFilters}>Clear filters</Button>} />}
      {pages > 1 && (
        <nav className="flex flex-wrap items-center justify-between gap-2 border-t border-line p-3" aria-label="Lead pages">
          <Button size="sm" variant="secondary" disabled={busy || view.page <= 1} onClick={() => navigate({ page: view.page - 1 })}>Previous</Button>
          <span className="text-[13px] tabular-nums text-muted">Page {view.page} of {pages}</span>
          <Button size="sm" variant="secondary" disabled={busy || view.page >= pages} onClick={() => navigate({ page: view.page + 1 })}>Next</Button>
        </nav>
      )}
      <LeadSheet lead={activeLead} onClose={() => setOpenLeadId(null)} canReview={canReview} canViewApprovals={canViewApprovals} timeZone={timeZone} onReview={review} onImport={importToCrm} busy={busy} />
    </Card>
  );
}

function LeadSheet({ lead, onClose, canReview, canViewApprovals, timeZone, onReview, onImport, busy }: { lead: Lead | null; onClose: () => void; canReview: boolean; canViewApprovals: boolean; timeZone: string; onReview: (ids: string[], d: "approve" | "reject") => void; onImport: (ids: string[]) => void; busy: boolean }) {
  const sourceLabel = leadSourceLabel(lead?.source_platform ?? "");
  const uploaded = lead?.source_platform === "tenant_upload";
  const canAddCompanyEvidence = lead && canReview && needsCompanyEvidence(lead)
    && lead.review_status !== "rejected" && lead.crm_sync_status === "not_synced";
  return (
    <Sheet open={Boolean(lead)} onOpenChange={(o) => !o && onClose()} title={lead?.business_name ?? "Lead"} description={lead ? [lead.industry, lead.location].filter(Boolean).join(" · ") : undefined}>
      {lead && (
        <div className="space-y-6 p-5">
          <div className="flex flex-wrap gap-2">
            <StatusPill tone={REVIEW_TONE[lead.review_status]}>{sentenceCase(lead.review_status)}</StatusPill>
            <StatusPill tone={QUALIFICATION_TONE[lead.qualification_state]}>{uploaded && lead.qualification_state === "evidence_backed" ? "Source link supplied" : QUALIFICATION_LABEL[lead.qualification_state]}</StatusPill>
            {sourceLabel && <StatusPill tone="neutral" dot={false}>{sourceLabel}</StatusPill>}
            {lead.review_status === "approved" && <StatusPill tone={SYNC_TONE[lead.crm_sync_status] ?? "neutral"}>{SYNC_LABEL[lead.crm_sync_status] ?? sentenceCase(lead.crm_sync_status)}</StatusPill>}
          </div>
          {!uploaded && <div className="flex items-center gap-4 rounded-2xl border border-line bg-surface-2/50 p-4">
            <div className="text-center">
              <p className="text-[32px] font-semibold leading-none tracking-tight tabular-nums">{lead.score ?? "—"}</p>
              <p className="mt-1 text-[12px] text-muted">of 100</p>
            </div>
            <p className="text-[13px] leading-relaxed text-muted">A research-priority score from cited evidence. It is not a measure of interest or consent.</p>
          </div>}
          {!uploaded && <div className="space-y-2.5">
            {Object.entries(SCORE_LABELS).map(([k, [label, max]]) => {
              const v = lead.score_breakdown?.[k] ?? 0;
              return (
                <div key={k}>
                  <div className="mb-1 flex justify-between text-[13px]">
                    <span className="text-ink-2">{label}</span>
                    <span className="tabular-nums text-muted">
                      {v} / {max}
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-surface-2">
                    <div className="h-1.5 rounded-full" style={{ width: `${(v / max) * 100}%`, background: "var(--series-1)" }} />
                  </div>
                </div>
              );
            })}
          </div>}
          {lead.qualification_summary && (
            <div>
              <p className="mb-1 text-[12px] font-medium uppercase tracking-wider text-faint">Growth Partner fit notes</p>
              <p className="text-[14px] leading-relaxed">{lead.qualification_summary}</p>
              <p className="mt-1 text-[12px] text-faint">Check these notes against the linked sources. Workspace duplicate and review statuses are shown separately.</p>
            </div>
          )}
          <div className="rounded-xl border border-line bg-surface-2/40 p-3.5">
            <p className="text-[12px] font-medium uppercase tracking-wider text-faint">Qualification review</p>
            {lead.qualification_reasons.length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-ink-2">
                {lead.qualification_reasons.map((reason, index) => <li key={`${index}:${reason}`}>{reason}</li>)}
              </ul>
            )}
            <p className="mt-2 text-[13px] leading-relaxed"><span className="font-medium">Next step:</span> {lead.recommended_next_action}</p>
            <p className="mt-1 text-[12px] text-faint">{uploaded ? "Review the supplied data and confirm fit. Contact permission is checked separately." : "Cited evidence and an AI confidence estimate still need human review; neither confirms interest or consent."}</p>
          </div>
          {lead.signal_records.length > 0 ? (
            <div>
              <p className="mb-2 text-[12px] font-medium uppercase tracking-wider text-faint">Buying signals</p>
              <ul className="space-y-2">
                {lead.signal_records.map((signal, index) => (
                  <li key={`${index}:${signal.signal}`} className="rounded-xl border border-line p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="text-[14px] font-medium leading-relaxed">{signal.signal}</p>
                      <Badge tone={signal.confidence === null ? "neutral" : "violet"}>
                        {signal.confidence === null ? "No cited confidence" : `AI estimate ${Math.round(signal.confidence * 100)}%`}
                      </Badge>
                    </div>
                    {signal.client_fit && <p className="mt-1.5 text-[13px] text-muted"><span className="font-medium text-ink-2">Fit estimate:</span> {signal.client_fit}</p>}
                    {signal.evidence_url ? (
                      <a href={signal.evidence_url} target="_blank" rel="noopener noreferrer nofollow" className="mt-1.5 inline-flex items-center gap-1 break-all text-[13px] text-primary hover:underline">
                        {signal.source ?? signal.evidence_url} <ExternalLink className="size-3 shrink-0" />
                      </a>
                    ) : <p className="mt-1.5 text-[12px] text-warning-ink">No matching source was saved for this signal.</p>}
                    {signal.recorded_at && <p className="mt-1 text-[12px] text-faint">Recorded {formatDateTime(signal.recorded_at, timeZone)}</p>}
                  </li>
                ))}
              </ul>
            </div>
          ) : lead.buying_signals.length > 0 ? (
            <div>
              <p className="mb-2 text-[12px] font-medium uppercase tracking-wider text-faint">Older signals</p>
              <div className="flex flex-wrap gap-1.5">{lead.buying_signals.map((signal, index) => <Badge key={`${index}:${signal}`} tone="neutral">{signal}</Badge>)}</div>
              <p className="mt-1.5 text-[12px] text-faint">These records predate per-signal source links and confidence estimates.</p>
            </div>
          ) : null}
          <div>
            <p className="mb-2 text-[12px] font-medium uppercase tracking-wider text-faint">Source evidence</p>
            {lead.evidence.length === 0 ? (
              <p className="flex items-center gap-2.5 rounded-xl bg-warning-soft p-3 text-[14px] text-warning-ink ring-1 ring-inset ring-warning/25">
                <AlertCircle className="size-4 shrink-0" /> No cited sources — treat with caution.
              </p>
            ) : (
              <ul className="space-y-2">
                {lead.evidence.map((e, i) => (
                  <li key={i} className="rounded-xl border border-line p-3">
                    <a href={e.url} target="_blank" rel="noopener noreferrer nofollow" className="flex items-center gap-1.5 break-all text-[14px] font-medium text-primary hover:underline">
                      {e.url} <ExternalLink className="size-3 shrink-0" />
                    </a>
                    {e.source && <p className="mt-1 text-[12px] font-medium text-faint">
                      {e.source === "fsa_directory" ? <>{FSA_DIRECTORY_NAME} · <a className="underline" href={FSA_DIRECTORY_LICENCE} target="_blank" rel="noreferrer">Open Government Licence</a></>
                        : { tenant_upload: "Link supplied by your workspace", openstreetmap: "OpenStreetMap", company_website: "Company website", reviewer_company_website: "Company page checked by your workspace" }[e.source]}
                    </p>}
                    {e.summary && <p className="mt-1 text-[13px] text-muted">{e.summary}</p>}
                    {e.observed_at && <p className="mt-0.5 text-[12px] text-faint">Observed {formatDateTime(e.observed_at, timeZone)}</p>}
                    {e.reviewed_at && <p className="mt-0.5 text-[12px] text-faint">Review recorded {formatDateTime(e.reviewed_at, timeZone)}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {canAddCompanyEvidence && <LeadCompanyEvidenceForm key={lead.id} leadId={lead.id} />}
          <dl className="grid grid-cols-2 gap-3 text-[13px]">
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">Duplicate check</dt>
              <dd className="mt-1.5">
                {lead.duplicate_status === "no_match" ? <StatusPill tone="success" size="sm">No match</StatusPill> : <StatusPill tone="warning" size="sm">{sentenceCase(lead.duplicate_status)}</StatusPill>}
                {Boolean(lead.duplicate_matches?.length) && (
                  <ul className="mt-1.5 space-y-0.5 text-[12px] text-warning-ink">
                    {lead.duplicate_matches!.slice(0, 3).map((match) => (
                      <li key={`${match.kind}:${match.id}`}>
                        {match.kind === "crm_company" ? "CRM company" : "Existing lead"}: {match.label}
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
            {lead.public_contact && (lead.public_contact.name || lead.public_contact.email || lead.public_contact.phone) && (
              <div className="rounded-xl bg-surface-2 p-3">
                <dt className="text-muted">Public business contact</dt>
                <dd className="mt-1 space-y-0.5 text-[12px] text-ink-2">
                  {lead.public_contact.name && <p>{lead.public_contact.name}{lead.public_contact.role ? ` · ${lead.public_contact.role}` : ""}</p>}
                  {lead.public_contact.email && <p className="break-all">{lead.public_contact.email}</p>}
                  {lead.public_contact.phone && <p>{lead.public_contact.phone}</p>}
                  {lead.public_contact.source_url && <a href={lead.public_contact.source_url} target="_blank" rel="noopener noreferrer nofollow" className="text-primary hover:underline">Source</a>}
                </dd>
              </div>
            )}
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">CRM</dt>
              <dd className="mt-1.5 flex flex-col items-start gap-2">
                <StatusPill tone={SYNC_TONE[lead.crm_sync_status] ?? "neutral"} size="sm">{SYNC_LABEL[lead.crm_sync_status] ?? sentenceCase(lead.crm_sync_status)}</StatusPill>
                {lead.crm_sync_status === "awaiting_approval" && (
                  <>
                    <p className="text-[13px] text-muted">An approver must review this request before the lead is added to the CRM.</p>
                    {canViewApprovals && <ButtonLink size="sm" variant="secondary" href="/approvals">Open approvals</ButtonLink>}
                  </>
                )}
                {lead.crm_sync_status === "synced" && lead.crm_company_id && (
                  <ButtonLink size="sm" variant="secondary" href={`/crm/companies/${lead.crm_company_id}?tab=tasks`}>Open CRM tasks</ButtonLink>
                )}
              </dd>
            </div>
          </dl>
          <div className="flex items-start gap-3 rounded-xl bg-surface-2 p-3 text-[13px] text-muted">
            <IconTile tone="neutral" size="sm"><ShieldAlert /></IconTile>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill tone="warning" size="sm">Contact consent unknown</StatusPill>
              <StatusPill tone="neutral" size="sm">Outreach blocked until separately approved</StatusPill>
            </div>
          </div>
          {canReview && (
            <div className="flex flex-wrap gap-2 border-t border-line pt-4">
              {lead.review_status === "pending" && (
                <>
                  <Button variant="secondary" disabled={busy} onClick={() => onReview([lead.id], "reject")}>
                    <X className="size-4" /> Reject
                  </Button>
                  {lead.qualification_state !== "disqualified" && !needsCompanyEvidence(lead) && (
                    <Button disabled={busy} onClick={() => onReview([lead.id], "approve")}>
                      <Check className="size-4" /> Approve lead
                    </Button>
                  )}
                </>
              )}
              {canRequestLeadImport(lead) && (
                <Button variant="brand" disabled={busy} onClick={() => onImport([lead.id])}>
                  <Send className="size-4" /> Request CRM import
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}

const initialCompanyEvidenceState: LeadCompanyEvidenceActionState = { status: "idle" };

function LeadCompanyEvidenceForm({ leadId }: { leadId: string }) {
  const scope = useLeadScope();
  const [state, action, pending] = React.useActionState(addLeadCompanyEvidenceAction.bind(null, scope, leadId), initialCompanyEvidenceState);
  return (
    <form action={action} className="space-y-3 rounded-xl border border-line p-4">
      <div>
        <h3 className="font-medium">Add first-party evidence</h3>
        <p className="mt-1 text-[13px] text-muted">Open the company’s public website and record what the page shows about this business. The link will be saved for workspace review.</p>
      </div>
      <Field label="Company page" htmlFor={`company-page-${leadId}`}>
        <Input id={`company-page-${leadId}`} name="companyPage" type="url" maxLength={500} placeholder="https://…" required />
      </Field>
      <Field label="What the page shows" htmlFor={`company-evidence-${leadId}`}>
        <Textarea id={`company-evidence-${leadId}`} name="companyEvidence" rows={3} maxLength={500} required />
      </Field>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" name="firstPartyConfirmed" value="yes" className="size-4 shrink-0 accent-[var(--primary)]" required />
        I checked this public page and confirmed it was published by this business.
      </label>
      <Button type="submit" variant="secondary" disabled={pending}>{pending ? "Saving evidence…" : "Save evidence"}</Button>
      {state.status !== "idle" && <p role={state.status === "error" ? "alert" : "status"} className={cn("text-sm", state.status === "error" ? "text-danger" : "text-success")}>{state.message}</p>}
    </form>
  );
}

function ResearchPanel({ requests, hunterReady, canResearch, timeZone }: { requests: ResearchRequest[]; hunterReady: boolean; canResearch: boolean; timeZone: string }) {
  const router = useRouter();
  const scope = useLeadScope();
  const [prompt, setPrompt] = React.useState("");
  const [campaign, setCampaign] = React.useState<"business" | "influencer">("business");
  const [pending, setPending] = React.useState(false);
  const [retrying, setRetrying] = React.useState<string | null>(null);
  const [activeJobId, setActiveJobId] = React.useState<string | null>(null);
  const running = requests.some((r) => r.status === "queued" || r.status === "running" || r.job_status === "queued" || r.job_status === "running");

  React.useEffect(() => {
    if (!running) return;
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [running, router]);

  const uncertain = "We couldn't confirm the request. Check Research history before trying again.";
  const submit = async () => {
    if (pending) return;
    setPending(true);
    try {
      const res = await createResearchAction(scope, prompt, campaign, hunterReady ? "run" : "save");
      if (!res.ok) return toast.error(res.error);
      toast[res.data.status === "queued" ? "success" : "info"](res.data.status === "queued" ? "Research queued" : "Request saved. Choose Run now in Research history when AI Growth Partner is ready.");
      setActiveJobId(res.data.jobId ?? null);
      setPrompt((current) => current === prompt ? "" : current);
      router.refresh();
    } catch {
      toast.error(uncertain);
    } finally {
      setPending(false);
    }
  };
  const retry = async (requestId: string) => {
    if (retrying) return;
    setRetrying(requestId);
    try {
      const res = await retryResearchAction(scope, requestId);
      if (!res.ok) return toast.error(res.error);
      toast.success("Research queued");
      router.refresh();
    } catch {
      toast.error(uncertain);
    } finally {
      setRetrying(null);
    }
  };
  const statusBadge = (s: string) => {
    const map: Record<string, ["success" | "primary" | "warning" | "danger" | "neutral", string]> = {
      waiting_for_agent: ["neutral", "Saved"],
      queued: ["primary", "Queued"],
      running: ["primary", "Researching"],
      completed: ["success", "Completed"],
      failed: ["danger", "Failed"],
      cancelled: ["neutral", "Cancelled"],
    };
    const [tone, label] = map[s] ?? ["neutral", sentenceCase(s)];
    return (
      <StatusPill tone={tone} icon={s === "running" ? <Loader2 className="size-3 animate-spin" aria-hidden /> : undefined}>
        {label}
      </StatusPill>
    );
  };
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
      <Panel className="lg:col-span-2" icon={<Radar />} tone="primary" title="New research request" description="Describe who you want to find. Your targeting rules are applied automatically." bodyClassName="space-y-4">
          <Segmented
            id="campaign"
            ariaLabel="Campaign type"
            value={campaign}
            onChange={setCampaign}
            className="grid w-full grid-cols-1 text-balance text-center min-[375px]:grid-cols-[auto_minmax(0,1fr)] [&>label]:min-w-0 [&>label]:px-2 [&>label]:py-1.5"
            options={[
              { value: "business", label: "Businesses" },
              { value: "influencer", label: "Influencer partners (not available yet)", disabled: !INFLUENCER_RESEARCH_AVAILABLE },
            ]}
          />
          <Field label="What should AI Growth Partner look for?" htmlFor="research-prompt">
            <Textarea id="research-prompt" data-aqi-target="leads.research" rows={4} maxLength={1000} value={prompt} onChange={(e) => setPrompt(e.target.value)} disabled={!canResearch} placeholder="Find businesses in California that may need appointment automation." />
          </Field>
          {campaign === "influencer" && (
            <p className="flex items-start gap-2 rounded-xl bg-surface-2 p-3 text-[13px] text-muted">
              <Info className="mt-0.5 size-3.5 shrink-0" /> Influencer research requires an approved platform adapter. Saved influencer settings are kept for future use.
            </p>
          )}
          {!hunterReady && (
            <p className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-soft/50 p-3 text-[13px] text-warning-ink">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" /> This saves your request without starting research.
            </p>
          )}
          <Button variant="brand" className="w-full" loading={pending} disabled={!canResearch || prompt.trim().length < 3} onClick={submit}>
            <Radar className="size-4" /> {hunterReady ? "Start research" : "Save request"}
          </Button>
          {activeJobId && (
            <WorkJobPanel
              jobId={activeJobId}
              compact
              onDone={() => {
                router.refresh();
              }}
            />
          )}
          {!canResearch && <p className="text-[13px] text-muted">Only owners and admins can request research.</p>}
      </Panel>
      <Panel className="lg:col-span-3" icon={<Clock />} tone="neutral" title="Research history" description="Real status of every request.">
          {requests.length === 0 ? (
            <EmptyState compact icon={<Radar className="size-5" />} title="No research requests yet" description="Describe the businesses you want to find and AI Growth Partner will research them from approved public sources." />
          ) : (
            <ul className="divide-y divide-line">
              {requests.map((r) => (
                <li key={r.id} className="py-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {statusBadge(r.status)}
                    {r.campaign_type === "influencer" && <StatusPill tone="violet" dot={false}>Influencer</StatusPill>}
                    <span className="ml-auto"><InfoChip icon={<Clock />}>{formatDateTime(r.created_at, timeZone)}</InfoChip></span>
                  </div>
                  <p className="mt-2 text-[14px] leading-snug text-ink">{r.prompt}</p>
                  {r.job_stage_label && (r.job_status === "running" || r.job_status === "queued") && (
                    <p className="mt-1.5 flex items-center gap-1.5 text-[12px] text-primary-ink">
                      <Loader2 className="size-3.5 animate-spin" aria-hidden /> {r.job_stage_label}…
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {r.status === "completed" && <InfoChip icon={<CheckCircle2 />}>{r.result_count} result{r.result_count === 1 ? "" : "s"} added to review</InfoChip>}
                    {r.status !== "completed" && r.failure_reason && <span className={cn("text-[12px]", r.status === "failed" ? "text-danger-ink" : "text-muted")}>{r.failure_reason}</span>}
                    {r.requested_by_name && <InfoChip>{r.requested_by_name}</InfoChip>}
                  </div>
                  {(r.status === "waiting_for_agent" || r.status === "failed" || r.status === "cancelled" || r.job_status === "failed") && canResearch && (r.retained_profile ? (
                    <p className="mt-2 text-[13px] text-muted">This request belongs to a previous profile. Create a new request to use AI Growth Partner.</p>
                  ) : hunterReady && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="-ml-2 mt-1"
                      loading={retrying === r.id}
                      disabled={retrying !== null}
                      onClick={() => retry(r.id)}
                    >
                      <RefreshCw className="size-3.5" /> Run now
                    </Button>
                  ))}
                </li>
              ))}
            </ul>
          )}
      </Panel>
    </div>
  );
}

function tagIssue(field: TargetingTag, values: string[], next: string) {
  if (!next) return null;
  if (next.length > TARGETING_TAG_LENGTH) return `Use ${TARGETING_TAG_LENGTH} characters or fewer. Your entry has ${next.length}.`;
  if (values.some((value) => value.toLowerCase() === next.toLowerCase())) return "This item is already listed. Clear the entry or enter a different item.";
  const limit = TARGETING_TAG_LIMITS[field];
  return values.length >= limit ? `This list holds up to ${limit} items. Remove one or clear your entry.` : null;
}

function TagInput({ id, label, field, values, draft, setDraft, onChange, placeholder, disabled }: {
  id: string;
  label: string;
  field: TargetingTag;
  values: string[];
  draft: string;
  setDraft: (draft: string) => void;
  onChange: (values: string[]) => void;
  placeholder: string;
  disabled: boolean;
}) {
  const next = draft.trim();
  const error = tagIssue(field, values, next);
  const add = () => {
    if (disabled || !next || error) return;
    onChange([...values, next]);
    setDraft("");
  };
  return (
    <Field label={label} htmlFor={id} optional className="min-w-0">
      <div className={cn(
        "flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border bg-surface px-2 py-1.5 shadow-soft focus-within:ring-4",
        error ? "border-danger focus-within:ring-danger/15" : "border-line-strong focus-within:border-primary focus-within:ring-primary/12",
        disabled && "opacity-60",
      )}>
        {values.map((value, index) => (
          <span key={`${index}-${value}`} className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg bg-surface-2 px-2 py-1 text-[13px]">
            <span className="min-w-0 [overflow-wrap:anywhere]">{value}</span>
            {!disabled && (
              <button type="button" onClick={() => onChange(values.filter((_, i) => i !== index))} aria-label={`Remove ${value}`} className="grid size-6 shrink-0 place-items-center rounded-md text-muted hover:text-ink">
                <X className="size-3.5" aria-hidden />
              </button>
            )}
          </span>
        ))}
        <input
          id={id}
          value={draft}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-feedback`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !draft && values.length) {
              e.preventDefault();
              setDraft(values[values.length - 1]);
              onChange(values.slice(0, -1));
            }
          }}
          onBlur={add}
          placeholder={values.length ? "" : placeholder}
          className="h-8 min-w-[min(100%,120px)] flex-1 bg-transparent px-1 text-base outline-none placeholder:text-faint sm:text-[14px]"
        />
      </div>
      <p id={`${id}-feedback`} role={error ? "alert" : undefined} className={cn("text-[12px]", error ? "text-danger-ink" : "text-muted")}>
        {error ?? `${values.length} of ${TARGETING_TAG_LIMITS[field]} items`}
      </p>
    </Field>
  );
}

function TargetingForm({ targeting, canEdit }: { targeting: Targeting; canEdit: boolean }) {
  const router = useRouter();
  const scope = useLeadScope();
  const [t, setT] = React.useState<Targeting>(targeting);
  const [baseline, setBaseline] = React.useState(targeting);
  const [seen, setSeen] = React.useState(targeting);
  const [drafts, setDrafts] = React.useState<Partial<Record<TargetingTag, string>>>({});
  const [conflict, setConflict] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const set = <K extends keyof Targeting>(k: K, v: Targeting[K]) => setT((p) => ({ ...p, [k]: v }));
  // A direct Save from the focused field must include its uncommitted text.
  const candidate = { ...t };
  let invalid = false;
  for (const field of Object.keys(drafts) as TargetingTag[]) {
    const next = drafts[field]?.trim();
    if (!next) continue;
    if (tagIssue(field, t[field], next)) invalid = true;
    else candidate[field] = [...t[field], next];
  }
  const dirty = invalid || JSON.stringify(candidate) !== JSON.stringify(baseline);
  // A refresh may advance an untouched editor. A dirty editor stays attached
  // to the exact version its owner saw, even when the page receives new props.
  if (!saving && seen !== targeting) {
    setSeen(targeting);
    if (!dirty || (!invalid && JSON.stringify(candidate) === JSON.stringify(targeting))) {
      setT(targeting);
      setBaseline(targeting);
      setDrafts({});
      setConflict("");
    } else if (JSON.stringify(targeting) !== JSON.stringify(baseline)) {
      setConflict(TARGETING_CHANGED);
    }
  }

  const tags = (field: TargetingTag, id: string, label: string, placeholder: string) => (
    <TagInput
      field={field} id={id} label={label} placeholder={placeholder} disabled={!canEdit}
      values={t[field]} onChange={(v) => set(field, v)}
      draft={drafts[field] ?? ""} setDraft={(draft) => setDrafts((prev) => ({ ...prev, [field]: draft }))}
    />
  );

  const save = async () => {
    if (!canEdit || saving || !dirty || invalid || conflict) return;
    setSaving(true);
    try {
      const res = await saveTargetingAction(scope, candidate, baseline);
      if (!res.ok) {
        if (res.code === "conflict") setConflict(res.error);
        else toast.error(res.error);
        return;
      }
      setBaseline(res.data);
      setT(res.data);
      setDrafts({});
      toast.success("Targeting rules saved");
      router.refresh();
    } catch {
      toast.error("We couldn't confirm the save. Your edits are still here. Check the saved rules before trying again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset disabled={saving} className="m-0 grid min-w-0 grid-cols-1 gap-6 border-0 p-0 lg:grid-cols-3">
      <Panel className="lg:col-span-2" icon={<Target />} tone="violet" title="Who should we look for?" description="Press Enter after each item. These rules shape every research request." bodyClassName="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {tags("industries", "t-ind", "Industries", "e.g. Dental clinics")}
            {tags("countries", "t-countries", "Countries", "e.g. United States")}
            {tags("regions", "t-regions", "Regions or cities", "e.g. California")}
            {tags("servicesNeeded", "t-services", "Services they need", "e.g. Appointment booking")}
            {tags("keywords", "t-keywords", "Keywords", "e.g. online booking")}
            {tags("buyingSignals", "t-signals", "Buying signals", "e.g. Hiring a receptionist")}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Business size" htmlFor="t-size">
              <Select id="t-size" value={t.businessSize} disabled={!canEdit} onChange={(e) => set("businessSize", e.target.value as Targeting["businessSize"])}>
                {[["any", "Any size"], ["solo", "Solo"], ["2-10", "2–10 people"], ["11-50", "11–50 people"], ["51-200", "51–200 people"], ["200+", "200+ people"]].map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Customer type" htmlFor="t-type">
              <Select id="t-type" value={t.customerType} disabled={!canEdit} onChange={(e) => set("customerType", e.target.value as Targeting["customerType"])}>
                <option value="b2b">Businesses (B2B)</option>
                <option value="b2c">Consumers (B2C)</option>
                <option value="both">Both</option>
              </Select>
            </Field>
          </div>
          {tags("excluded", "t-excluded", "Exclude these businesses or domains", "e.g. competitor.com")}
          <Field label="Minimum qualification criteria" htmlFor="t-min" optional>
            <Textarea id="t-min" rows={2} maxLength={1000} value={t.minimumCriteria} disabled={!canEdit} onChange={(e) => set("minimumCriteria", e.target.value)} placeholder="e.g. Has a website and at least 5 employees" />
          </Field>
      </Panel>
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Influencer partnerships</CardTitle>
              <CardDescription>Influencer research requires an approved platform adapter. Saved influencer settings are kept for future use.</CardDescription>
            </div>
            <Switch checked={t.influencer.enabled} disabled={!canEdit || !INFLUENCER_RESEARCH_AVAILABLE} onCheckedChange={(v) => set("influencer", { ...t.influencer, enabled: v })} aria-label="Enable influencer partnerships" />
          </CardHeader>
          {t.influencer.enabled && (
            <CardContent className="space-y-3">
              <Field label="Platform" htmlFor="i-platform">
                <Select id="i-platform" value={t.influencer.platform} disabled={!canEdit || !INFLUENCER_RESEARCH_AVAILABLE} onChange={(e) => set("influencer", { ...t.influencer, platform: e.target.value as Targeting["influencer"]["platform"] })}>
                  {!INFLUENCER_PLATFORM_ADAPTERS.includes(t.influencer.platform) && (
                    <option value={t.influencer.platform}>{sentenceCase(t.influencer.platform)} (saved setting, not used)</option>
                  )}
                  {INFLUENCER_PLATFORM_ADAPTERS.map((p) => (
                    <option key={p} value={p}>
                      {p === "x" ? "X" : sentenceCase(p)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Niche" htmlFor="i-niche" optional>
                <Input id="i-niche" value={t.influencer.niche} disabled={!canEdit} maxLength={120} onChange={(e) => set("influencer", { ...t.influencer, niche: e.target.value })} />
              </Field>
              <Field label="Region" htmlFor="i-region" optional>
                <Input id="i-region" value={t.influencer.region} disabled={!canEdit} maxLength={120} onChange={(e) => set("influencer", { ...t.influencer, region: e.target.value })} />
              </Field>
              <Field label="Minimum followers" htmlFor="i-min" optional>
                <Input id="i-min" inputMode="numeric" value={String(t.influencer.minFollowers || "")} disabled={!canEdit} onChange={(e) => set("influencer", { ...t.influencer, minFollowers: Number(e.target.value.replace(/\D/g, "")) || 0 })} />
              </Field>
              <Field label="Engagement criteria" htmlFor="i-eng" optional>
                <Input id="i-eng" value={t.influencer.engagementCriteria} disabled={!canEdit} maxLength={300} onChange={(e) => set("influencer", { ...t.influencer, engagementCriteria: e.target.value })} />
              </Field>
              <Field label="Partnership objective" htmlFor="i-obj" optional>
                <Input id="i-obj" value={t.influencer.objective} disabled={!canEdit} maxLength={300} onChange={(e) => set("influencer", { ...t.influencer, objective: e.target.value })} />
              </Field>
            </CardContent>
          )}
        </Card>
        {canEdit && (
          <div className="space-y-3">
            {conflict && (
              <div role="alert" className="space-y-2 rounded-xl border border-warning/25 bg-warning-soft p-3 text-[13px] text-warning-ink">
                <p>{conflict}</p>
                {conflict === TARGETING_CHANGED && (
                  <>
                    <p>Open the latest rules in a new tab to compare and reapply the changes you want to keep.</p>
                    <ButtonLink href="/leads?tab=targeting" target="_blank" rel="noopener noreferrer" variant="secondary" size="sm">
                      Compare saved rules <ExternalLink className="size-3.5" aria-hidden />
                    </ButtonLink>
                  </>
                )}
              </div>
            )}
            {invalid && <p className="text-[13px] text-danger-ink">Correct or clear the highlighted entry before saving.</p>}
            <Button variant="brand" className="w-full" disabled={!dirty || invalid || Boolean(conflict)} loading={saving} onClick={save}>
              <CheckCircle2 className="size-4" aria-hidden /> Save targeting rules
            </Button>
          </div>
        )}
      </div>
    </fieldset>
  );
}
