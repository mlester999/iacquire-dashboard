"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { motion } from "motion/react";
import { ArrowLeft, Ban, Banknote, Building2, CheckCircle2, ChevronDown, ClipboardCheck, DoorClosed, Globe, Copy, FileCode2, HandCoins, KeyRound, Link2, Lock, MessagesSquare, PlayCircle, RefreshCw, RotateCcw, ShieldAlert, XCircle, Stethoscope, UserPlus } from "lucide-react";
import { AgentAvatar, AgentStatusBadge } from "@/components/brand";
import { Button, ButtonLink } from "@/components/ui/button";
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input, ProgressBar, Select, Textarea } from "@/components/ui/primitives";
import { Dialog, Switch, Tabs } from "@/components/ui/overlays";
import { PageHero } from "@/components/ui/workspace";
import { ConfigReviewCard } from "@/components/admin/config-review-card";
import { GrowthPartnerMigrationPlanStage } from "@/components/admin/growth-partner-migration-plan";
import { GrowthPartnerOperationsPanel } from "@/components/admin/growth-partner-operations";
import { RuntimeControls, type RuntimeControlsData } from "@/components/admin/runtime-controls";
import { ResendInvitationButton, deliverySummary } from "@/components/admin/resend-invitation";
import {
  assignStaffAction,
  connectHermesAction,
  decideHeldDocumentAction,
  decideHeldEmployeeNoteAction,
  decideHeldKnowledgeAction,
  healthCheckAction,
  inviteClientUserAction,
  provisioningBundleAction,
  requeueProvisioningAction,
  revokeInvitationAction,
  setAgentEnabledAction,
  setGhlMappingAction,
  setTenantStatusAction,
  syncGhlAction,
  updateBillingAction,
  updateProvisioningJobAction,
  updateUsageLimitsAction,
  verifyGhlAction,
} from "@/app/(admin)/admin/actions";
import { prepareGrowthPartnerMigrationCandidateAction, previewGrowthPartnerScheduleMigrationAction } from "@/app/(admin)/admin/migration-actions";
import { PaymentRow, RecordPaymentDialog, RefundDialog, WaiveFeeDialog } from "@/components/admin/payments-workspace";
import { setupStatusCopy } from "@/lib/billing-clearance";
import { summarizeGrowthPartnerMigration } from "@/lib/growth-partner-migration-readiness";
import type { AgencyPaymentView } from "@/server/billing/payments-view";
import type { ProvisioningEvent, TenantDetail } from "@/server/admin/queries";
import type { GrowthPartnerScheduleMigrationPreview } from "@/server/admin/growth-partner-migration";
import type { ProvisioningBundle } from "@/server/workforce/provisioning";
import { AGENT_BY_KEY, AGENT_ROLE_KEYS, workforceIdentityLabel } from "@/lib/agents";
import { cn, formatDate, formatDateTime, formatNumber, initials, relativeTime, sentenceCase } from "@/lib/utils";

type Detail = TenantDetail;

function useAction() {
  const router = useRouter();
  const [pending, setPending] = React.useState<string | null>(null);
  const run = async <T,>(key: string, fn: () => Promise<{ ok: true; data?: T } | { ok: false; error: string }>, success?: string | ((d: T | undefined) => string)) => {
    setPending(key);
    try {
    const res = await fn();
    setPending(null);
    if (!res.ok) {
      toast.error(res.error);
      return null;
    }
    if (success) toast.success(typeof success === "function" ? success(res.data) : success);
    router.refresh();
    return res;
    } catch { toast.error("The change could not be saved. Please try again.");return null; }
    finally {setPending(null);}
  };
  return { pending, run };
}

export function ClientDetail({ data, superAdmin, initialTab, timeZone, runtime = null }: { data: Detail; superAdmin: boolean; initialTab: string; timeZone: string; runtime?: RuntimeControlsData | null }) {
  const [tab, setTab] = React.useState(["overview","workforce","reviews","integrations","usage","billing","team"].includes(initialTab)?initialTab:"overview");
  const held = data.heldVersions.length + data.heldKnowledge.length + data.heldNotes.length + data.heldDocuments.length;
  // The owner's pending invitation (expired ones included) can be re-sent straight from the header.
  const ownerInvite = data.invitations.find((i) => i.role === "owner") ?? null;
  return (
    <div className="module-stack">
        <Link href="/admin/clients" className="inline-flex items-center gap-1.5 text-[14px] text-muted hover:text-ink">
          <ArrowLeft className="size-3.5" /> Clients
        </Link>
        <PageHero eyebrow="Client workspace" icon={<Building2 className="size-5"/>} title={data.org.name} description={<span>{data.org.industry??"Industry not set"} · {data.org.timezone.replaceAll("_"," ")}<span className="mt-1 block text-xs">Registered {formatDate(data.org.created_at,timeZone)} · Private, tenant-scoped workspace</span></span>} aside={<div className="flex items-center gap-4"><span className="grid size-16 place-items-center rounded-2xl border border-primary/15 bg-surface/70 text-xl font-semibold text-primary-ink">{initials(data.org.name)}</span><div className="space-y-2"><Badge tone={data.org.status === "active" ? "success" : data.org.status === "suspended" ? "danger" : "primary"}>{sentenceCase(data.org.status)}</Badge>{data.org.is_demo&&<div><Badge tone="violet">Demo data</Badge></div>}</div></div>} action={<><ButtonLink href={`/admin/clients/${data.org.id}/setup`} variant="brand" size="sm">
            <ClipboardCheck className="size-4" /> Setup manager
          </ButtonLink>
          {superAdmin&&ownerInvite&&<ResendInvitationButton orgId={data.org.id} invitation={ownerInvite} label="Resend invite" />}
          <ButtonLink href={`/admin/clients/${data.org.id}/integrations`} variant="secondary" size="sm"><KeyRound className="size-4" /> Secure integrations</ButtonLink><ButtonLink href={`/admin/clients/${data.org.id}/communications`} variant="secondary" size="sm"><MessagesSquare className="size-4" /> Messaging channels</ButtonLink><ButtonLink href={`/admin/clients/${data.org.id}/website`} variant="secondary" size="sm"><Globe className="size-4" /> Website</ButtonLink><ButtonLink href={`/admin/clients/${data.org.id}/activation`} variant="ghost" size="sm">Readiness review</ButtonLink>{superAdmin&&<ButtonLink href={`/admin/clients/${data.org.id}/offboarding`} variant="ghost" size="sm"><DoorClosed className="size-4" /> Offboarding</ButtonLink>}</>}><dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">{[{label:"Client team",value:data.members.filter(m=>m.status==="active").length},{label:"Enabled profile records",value:data.agents.filter(a=>a.enabled).length},{label:"Awaiting review",value:held},{label:"Assigned agency staff",value:data.staff.filter(s=>s.assigned).length}].map(s=><div key={s.label}><dt className="text-xs text-muted">{s.label}</dt><dd className="mt-1 text-xl font-semibold tabular-nums text-ink">{s.value}</dd></div>)}</dl></PageHero>
      <Tabs
        id="client-tabs"
        value={tab}
        onValueChange={setTab}
        items={[
          { value: "overview", label: "Overview" },
          { value: "workforce", label: "Partner & retained profiles" },
          { value: "reviews", label: "Reviews", count: held || undefined },
          { value: "integrations", label: "Integrations" },
          { value: "usage", label: "Usage & limits" },
          { value: "billing", label: "Billing" },
          { value: "team", label: "Team & staff" },
        ]}
      >
      <motion.div key={tab} initial={false} animate={{opacity:1,y:0}} transition={{duration:.2}} className="page-in min-w-0">
      {tab === "overview" && <OverviewTab data={data} superAdmin={superAdmin} />}
      {tab === "workforce" && (
        <div className="space-y-6">
          <WorkforceTab key={data.org.id} data={data} superAdmin={superAdmin} timeZone={timeZone} />
          {/* Only ever given something for a Super Admin looking at a real client workspace (the page decides on the server); it renders nothing otherwise. */}
          <RuntimeControls data={runtime} />
        </div>
      )}
      {tab === "reviews" && <ReviewsTab data={data} timeZone={timeZone} canDecide={data.access.workforceManage} />}
      {tab === "integrations" && <IntegrationsTab data={data} superAdmin={superAdmin} />}
      {tab === "usage" && <UsageTab data={data} superAdmin={superAdmin} />}
      {tab === "billing" && <BillingTab data={data} superAdmin={superAdmin} timeZone={timeZone} />}
      {tab === "team" && <TeamTab data={data} superAdmin={superAdmin} />}
      </motion.div>
      </Tabs>
    </div>
  );
}

function OverviewTab({ data, superAdmin }: { data: Detail; superAdmin: boolean }) {
  const { run, pending } = useAction();
  const [reason, setReason] = React.useState("");
  const [confirm, setConfirm] = React.useState(false);
  const partnerOnline = data.growthPartner?.status === "configured";
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <Card className="lg:col-span-2 overflow-hidden">
        <CardHeader>
          <div>
            <CardTitle>Workspace essentials</CardTitle>
            <CardDescription>The key account milestones recorded for this client.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {[
            ["Owner accepted invitation", data.members.some((m) => m.role === "owner")],
            ["Onboarding completed", Boolean(data.org.onboarding_completed_at)],
            ["AI Growth Partner runtime online", partnerOnline],
            ["CRM location verified", data.ghl?.status === "connected"],
            ["Setup fee paid or waived", ["paid", "waived"].includes(data.billing?.setup_payment_status ?? "")],
          ].map(([label, done]) => (
            <div key={String(label)} className={cn("flex items-center gap-3 rounded-xl border px-4 py-3 text-[14px]",done?"border-success/15 bg-success-soft/35":"border-line bg-surface-2/50")}>
              {done ? <CheckCircle2 className="size-5 text-success" /> : <span className="size-5 shrink-0 rounded-full border-2 border-line-strong" />}
              <span className={done ? "text-ink" : "text-muted"}>{label}</span>
              <span className="ml-auto text-[12px] text-muted">{done?"Recorded":"Pending"}</span>
            </div>
          ))}
        </CardContent>
      </Card>
      <Card className="border-primary/15 bg-primary-soft/20">
        <CardHeader>
          <div>
            <CardTitle>Workspace access</CardTitle>
            <CardDescription>Suspending blocks every client user immediately.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {data.org.status === "suspended" ? (
            <>
              <p className="rounded-xl bg-danger-soft px-3 py-2 text-[14px] text-danger-ink">Suspended: {data.org.suspended_reason}</p>
              {superAdmin && (
                <Button className="w-full" loading={pending === "reactivate"} onClick={() => run("reactivate", () => setTenantStatusAction(data.org.id, "active"), "Workspace reactivated")}>
                  Reactivate workspace
                </Button>
              )}
            </>
          ) : superAdmin ? (
            <Button variant="outline" className="w-full text-danger-ink" onClick={() => setConfirm(true)}>
              <Ban className="size-4" /> Suspend access
            </Button>
          ) : (
            <p className="text-[14px] text-muted">Only super admins can suspend workspaces.</p>
          )}
        </CardContent>
      </Card>
      <Card className="lg:col-span-3">
        <CardHeader>
          <div>
            <CardTitle>Recent failed AI runs</CardTitle>
            <CardDescription>Sanitized execution status only — message content is private to the client.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          {data.failedRuns.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-success/15 bg-success-soft/30 p-4"><span className="grid size-10 shrink-0 place-items-center rounded-xl bg-success-soft text-success-ink"><CheckCircle2 className="size-5"/></span><div><p className="text-sm font-medium text-ink">No failed runs recorded.</p><p className="mt-1 text-xs text-muted">Execution issues will appear here with sanitized diagnostics when they occur.</p></div></div>
          ) : (
            <ul className="divide-y divide-line">
              {data.failedRuns.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 py-2.5 text-[14px]">
                  <span className="font-medium">{workforceIdentityLabel(r.agent_role)}</span>
                  <span className="min-w-0 flex-1 truncate text-muted">{r.error_message ?? r.error_code}</span>
                  <span className="text-[12px] text-faint">{r.finished_at ? relativeTime(r.finished_at) : ""}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Suspend ${data.org.name}?`}
        description="Client users lose access until the workspace is reactivated. Data is kept."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!reason.trim()}
              loading={pending === "suspend"}
              onClick={async () => {
                const ok = await run("suspend", () => setTenantStatusAction(data.org.id, "suspended", reason), "Workspace suspended");
                if (ok) setConfirm(false);
              }}
            >
              Suspend
            </Button>
          </>
        }
      >
        <Field label="Reason (visible to agency staff)" htmlFor="suspend-reason">
          <Textarea id="suspend-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
        </Field>
      </Dialog>
    </div>
  );
}

function WorkforceTab({ data, superAdmin, timeZone }: { data: Detail; superAdmin: boolean; timeZone: string }) {
  const { run, pending } = useAction();
  const [connectFor, setConnectFor] = React.useState<Detail["agents"][number] | null>(null);
  const [bundle, setBundle] = React.useState<ProvisioningBundle | null>(null);
  const [requeueFor, setRequeueFor] = React.useState<Detail["provisioning"][number] | null>(null);
  const [planChange, setPlanChange] = React.useState<{ agent: Detail["agents"][number]; enabled: boolean } | null>(null);
  const [prepareMigrationOpen, setPrepareMigrationOpen] = React.useState(false);
  const [schedulePreview, setSchedulePreview] = React.useState<GrowthPartnerScheduleMigrationPreview | null>(null);
  const migration = data.migrationInventory;
  const migrationReadiness = superAdmin ? summarizeGrowthPartnerMigration({
    workspace: data.org,
    inventory: migration,
    candidate: data.growthPartner,
    schedulePreview,
  }) : null;
  const candidatePrepared = Boolean(
    data.growthPartner?.status === "migration_required"
    && data.growthPartner.runtime_agent_instance_id === null
    && data.growthPartner.current_version === null
    && data.growthPartner.latest_version === null
    && migration?.permanentGrowthPartnerConversations === 0,
  );
  const canPrepareMigration = Boolean(
    superAdmin && data.access.workforceManage && migration
    && data.org.kind === "client" && data.org.status === "active"
    && migration.legacyProfiles === AGENT_ROLE_KEYS.length
    && (migration.growthPartnerIdentities === 0 || candidatePrepared),
  );
  return (
    <div className="space-y-6">
      {data.growthPartner && (
        <Card className="border-primary/25 bg-primary-soft/20">
          <CardHeader>
            <div>
              <CardTitle>AI Growth Partner</CardTitle>
              <CardDescription>Tenant-scoped partner runtime and Business Brain status. Conversation content stays private to the client workspace.</CardDescription>
            </div>
            <Badge tone={data.growthPartner.status === "configured" ? "success" : data.growthPartner.status === "paused" || data.growthPartner.status === "migration_required" || data.growthPartner.status === "needs_attention" ? "warning" : "neutral"}>
              {data.growthPartner.status.replaceAll("_", " ")}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-3">
            <dl className="grid gap-3 text-[13px] sm:grid-cols-2 lg:grid-cols-4">
              <div><dt className="text-muted">Runtime</dt><dd className="mt-1 font-medium">{data.growthPartner.runtime_agent_instance_id ? data.growthPartner.enabled ? data.growthPartner.runtime_status ?? "Unknown" : "Disabled" : "Not bound"}</dd></div>
              <div><dt className="text-muted">Hermes profile</dt><dd className="mt-1 truncate font-mono text-[12px]">{data.growthPartner.hermes_profile ?? "Not connected"}</dd></div>
              <div><dt className="text-muted">Business Brain</dt><dd className="mt-1 font-medium">{data.growthPartner.current_version ? `Active v${data.growthPartner.current_version}` : data.growthPartner.latest_version ? `Draft v${data.growthPartner.latest_version}` : "Not prepared"}</dd></div>
              <div><dt className="text-muted">Runs · 30 days</dt><dd className="mt-1 font-medium">{data.growthPartner.runs_30d}{data.growthPartner.failed_30d > 0 ? ` · ${data.growthPartner.failed_30d} failed` : ""}</dd></div>
            </dl>
            {data.growthPartner.last_health_detail && <p className="rounded-xl border border-line bg-surface px-3 py-2 text-[13px] text-ink-2">{data.growthPartner.last_health_detail}</p>}
            <p className="text-[12px] text-muted">Last partner conversation activity: {data.growthPartner.last_message_at ? relativeTime(data.growthPartner.last_message_at) : "No messages yet"}. This view contains status only and does not open the client conversation.</p>
            {data.access.workforceManage && data.growthPartner.runtime_agent_instance_id && data.growthPartner.has_credential && (
              <Button
                size="sm"
                variant="secondary"
                loading={pending === `gp-hc-${data.growthPartner.runtime_agent_instance_id}`}
                onClick={() => run(`gp-hc-${data.growthPartner!.runtime_agent_instance_id}`, () => healthCheckAction(data.growthPartner!.runtime_agent_instance_id!), (d) => (d && "status" in (d as object) ? `Health check: ${(d as { status: string }).status.replaceAll("_", " ")}` : "Health check complete"))}
              >
                <Stethoscope className="size-3.5" /> Health check
              </Button>
            )}
          </CardContent>
        </Card>
      )}
      {data.growthPartnerOperations && <GrowthPartnerOperationsPanel operations={data.growthPartnerOperations} timeZone={timeZone} />}
      {(data.failedWorkJobs.length > 0 || data.failedApprovalExecutions.length > 0) && (
        <Card aria-label="Growth Partner failures">
          <CardHeader>
            <div>
              <CardTitle>Recent Growth Partner failures</CardTitle>
              <CardDescription>Work job failure codes and approval execution statuses only. Private request and response text is not shown.</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-line text-[13px]">
              {data.failedWorkJobs.map((job) => (
                <li key={`job-${job.id}`} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="font-medium">Work job · {job.capability.replaceAll("_", " ")}</span>
                  <span className="text-muted">Failure code: {job.failure_code ?? "not recorded"}</span>
                  <span className="ml-auto text-faint">{job.finished_at ? relativeTime(job.finished_at) : ""}</span>
                </li>
              ))}
              {data.failedApprovalExecutions.map((approval) => (
                <li key={`approval-${approval.id}`} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="font-medium">Approval execution</span>
                  <span className="text-muted">Status: {sentenceCase(approval.execution_status)}</span>
                  <span className="ml-auto text-faint">{approval.executed_at ? relativeTime(approval.executed_at) : ""}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
      <Card className="border-primary/20 bg-primary-soft/30">
        <CardContent className="pt-5 text-[14px] leading-relaxed text-primary-ink">
          <details><summary className="flex cursor-pointer items-center gap-2 font-medium"><ShieldAlert className="size-4 shrink-0" />Dedicated identities and restricted tool access<ChevronDown className="ml-auto size-3.5"/></summary><p className="mt-3">
            The AI Growth Partner is the current client identity. Previous role profiles are retained for history and staged migration. Each connected profile needs its own <strong>blank</strong> Hermes profile (never a clone of an internal <code>iacquire-*</code> profile) and its own API key. Hermes profiles don&apos;t sandbox the agent on the
            local terminal backend, so a profile is only marked online after an authenticated capabilities check <em>and</em> a toolsets check showing no shell, file or code tools.
          </p></details>
        </CardContent>
      </Card>
      {superAdmin && migration && (
        <Card aria-label="Migration inventory and candidate preparation">
          <CardHeader>
            <div>
              <CardTitle>Read-only migration inventory</CardTitle>
              <CardDescription>Tenant-scoped record counts for a staged, reversible migration review.</CardDescription>
            </div>
            <Badge tone={candidatePrepared ? "warning" : "neutral"}>{candidatePrepared ? "Inactive candidate prepared" : "Inventory is read only"}</Badge>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid gap-x-5 gap-y-4 text-[13px] sm:grid-cols-2 xl:grid-cols-3">
              {[
                ["Previous profiles", `${migration.enabledLegacyProfiles} enabled · ${migration.legacyProfiles} total`],
                ["Hermes profile references", `${migration.boundHermesProfiles} profiles`],
                ["Unrevoked credential references", `${migration.unrevokedCredentialReferences} profiles`],
                ["Active configurations", `${migration.profilesWithActiveConfig} profiles`],
                ["Configuration reviews waiting", migration.configReviewsWaiting],
                ["Business Brain sources", `${migration.approvedKnowledgeSections} approved sections · ${migration.knowledgeSectionsWaiting} waiting · ${migration.releasedSharedKnowledgeDocuments} released shared docs · ${migration.heldSharedKnowledgeDocuments} held shared docs · ${migration.retainedKnowledgeDocuments} docs retained`],
                ["Previous profile knowledge", `${migration.approvedLegacyProfileKnowledgeNotes} approved notes · ${migration.waitingLegacyProfileKnowledgeNotes} waiting · ${migration.releasedLegacyProfileDocuments} released docs · ${migration.heldLegacyProfileDocuments} held docs · ${migration.legacyProfileKnowledgeNotes} notes · ${migration.retainedLegacyProfileDocuments} docs retained`],
                ["Previous profile history", `${migration.legacyConversations} conversations · ${migration.legacyMessages} messages`],
                ["Previous profile schedules", `${migration.enabledSchedules} enabled · ${migration.schedules} total`],
                ["Previous profile jobs", `${migration.openWorkJobs} open · ${migration.workJobs} total`],
                ["Approvals to resolve", migration.openApprovals],
                ["Connected integration statuses", migration.connectedIntegrationStatuses],
                ["Workspace access overrides", `${migration.memberPermissionOverrides} member · ${migration.workspaceFeatureOverrides} feature`],
                ["Growth Partner identities", migration.growthPartnerIdentities],
                ["Permanent Partner conversations", migration.permanentGrowthPartnerConversations],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <dt className="text-muted">{label}</dt>
                  <dd className="mt-1 font-medium tabular-nums text-ink">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="rounded-xl border border-line bg-surface-2/60 px-3 py-2.5 text-[12px] leading-relaxed text-muted">
              These are persisted record counts only. Profile reachability, actual credential validity, runtime memory, external provider state, permissions and paid entitlements still need a separate review. Preparing the candidate below only adds an unbound identity in migration-required state; it does not copy Business Brain data, create a runtime or conversation, pause work, change access, or perform a cutover.
            </p>
            {migrationReadiness && migrationReadiness.stage !== "not_applicable" && (
              <section aria-labelledby="migration-readiness-heading" className="space-y-3 rounded-xl border border-line bg-surface p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 id="migration-readiness-heading" className="text-[14px] font-semibold text-ink">Migration readiness</h3>
                  <Badge tone="warning">{migrationReadiness.stage === "checks_open" ? "Checks open" : "Owner approval required"}</Badge>
                </div>
                {migrationReadiness.blockers.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4 text-[13px] leading-relaxed text-ink-2">
                    {migrationReadiness.blockers.map(({ code, message, count }) => (
                      <li key={code}>{message}{count !== undefined && <span className="ml-1 tabular-nums text-muted">({formatNumber(count)})</span>}</li>
                    ))}
                  </ul>
                )}
                <p className="text-[13px] leading-relaxed text-ink-2">{migrationReadiness.approvalMessage}</p>
                <dl className="grid gap-3 text-[12px] sm:grid-cols-3">
                  <div><dt className="text-muted">Approved or released sources</dt><dd className="font-medium tabular-nums text-ink">{formatNumber(migrationReadiness.retainedKnowledge.recordedSources)}</dd></div>
                  <div><dt className="text-muted">Held sources</dt><dd className="font-medium tabular-nums text-ink">{formatNumber(migrationReadiness.retainedKnowledge.heldSources)}</dd></div>
                  <div><dt className="text-muted">Queued snapshot reviews</dt><dd className="font-medium tabular-nums text-ink">{migrationReadiness.retainedKnowledge.pendingSnapshotReviews === null ? "Preview required" : formatNumber(migrationReadiness.retainedKnowledge.pendingSnapshotReviews)}</dd></div>
                </dl>
                {migrationReadiness.schedulePreviewGeneratedAt && (
                  <p className="text-[12px] text-muted">Schedule preview recorded {formatDateTime(migrationReadiness.schedulePreviewGeneratedAt, data.org.timezone ?? undefined)}.</p>
                )}
              </section>
            )}
            {data.access.workforceManage && (
              <div className="space-y-3 border-t border-line pt-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-[14px] font-semibold text-ink">Schedule reconciliation preview</h3>
                    <p className="mt-1 text-[12px] text-muted">Read current schedules and open work before any future cutover. Saved assignment instructions stay private.</p>
                  </div>
                  <Button
                    variant="secondary"
                    disabled={Boolean(pending)}
                    loading={pending === "schedule-migration-preview"}
                    onClick={async () => {
                      setSchedulePreview(null);
                      const result = await run(
                        "schedule-migration-preview",
                        () => previewGrowthPartnerScheduleMigrationAction(data.org.id),
                      );
                      if (result?.data) setSchedulePreview(result.data);
                    }}
                  >
                    Preview schedule mapping
                  </Button>
                </div>
                {schedulePreview && (
                  <section className="space-y-3 rounded-xl border border-line bg-surface p-4" aria-label="Read-only schedule migration preview">
                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-[12px] text-muted">
                      <span>{schedulePreview.summary.enabled} enabled of {schedulePreview.summary.total}</span>
                      <span>{schedulePreview.summary.potentiallySupported} current capability matches</span>
                      <span>{schedulePreview.summary.openWorkItems} open work items</span>
                      <span>{schedulePreview.summary.partnerScheduleMatches} existing partner schedule matches</span>
                      <span>{schedulePreview.summary.dueSchedules} due now</span>
                    </div>
                    {schedulePreview.schedules.length === 0 ? (
                      <p className="text-[13px] text-muted">No previous profile schedules are saved for this workspace.</p>
                    ) : (
                      <div className="space-y-2">
                        {schedulePreview.schedules.map((schedule) => (
                          <article key={schedule.id} className="rounded-lg border border-line bg-surface-2/40 p-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="text-[13px] font-semibold text-ink">{schedule.capabilityLabel}</h4>
                              <Badge tone={schedule.potentiallySupportedByGrowthPartner ? "success" : "warning"}>
                                {schedule.potentiallySupportedByGrowthPartner ? "Capability available to Partner" : "Capability needs review"}
                              </Badge>
                              {schedule.matchingGrowthPartnerSchedule && <Badge tone="warning">Partner schedule already exists</Badge>}
                              {schedule.due && <Badge tone="primary">Due now</Badge>}
                            </div>
                            <p className="mt-1 text-[12px] text-muted">
                              Previous profile: {AGENT_BY_KEY[schedule.legacyRole].shortName} · {schedule.enabled ? "Enabled" : "Paused"} · {schedule.cadence} ({schedule.intervalMinutes} min) · {schedule.timezone}
                            </p>
                            <p className="mt-1 text-[12px] text-muted">
                              Next run {formatDateTime(schedule.nextRunAt, schedule.timezone)} · {schedule.openWorkItemsForCapability} open work items for this profile and capability
                            </p>
                          </article>
                        ))}
                      </div>
                    )}
                    {schedulePreview.openWorkItems.length > 0 ? (
                      <details className="rounded-lg border border-line bg-surface-2/40 p-3">
                        <summary className="cursor-pointer text-[13px] font-medium text-ink">
                          Open Work Board items and idempotency keys ({schedulePreview.openWorkItems.length})
                        </summary>
                        <div className="mt-3 space-y-2">
                          {schedulePreview.openWorkItems.map((job) => (
                            <div key={job.id} className="rounded-md border border-line bg-surface p-2.5 text-[12px]">
                              <p className="font-medium text-ink">
                                {AGENT_BY_KEY[job.legacyRole].shortName} · {job.capability.replaceAll("_", " ")} · {job.status}
                              </p>
                              <p className="mt-1 break-all font-mono text-[12px] text-muted">Job {job.id}</p>
                              <p className="mt-1 break-all font-mono text-[12px] text-muted">Key {job.idempotencyKey}</p>
                              {job.scheduleId && <p className="mt-1 break-all font-mono text-[12px] text-muted">Schedule {job.scheduleId}</p>}
                            </div>
                          ))}
                        </div>
                      </details>
                    ) : (
                      <p className="text-[12px] text-muted">No open Work Board items remain on the previous profiles.</p>
                    )}
                    <p className="text-[12px] leading-relaxed text-muted">
                      A capability match only means the current policy allows the Growth Partner role to use this capability. Runtime readiness, workspace permissions, tool setup, assignment review and owner-approved cutover still need separate checks. This preview changed no schedules or jobs.
                    </p>
                  </section>
                )}
              </div>
            )}
            {superAdmin && data.access.workforceManage && data.org.status === "active" && !data.org.is_demo && data.growthPartner?.status === "migration_required" && (
              <GrowthPartnerMigrationPlanStage orgId={data.org.id} />
            )}
            {candidatePrepared ? (
              <p className="rounded-xl border border-warning/25 bg-warning-soft/30 px-3 py-2.5 text-[13px] text-ink-2">The identity candidate is staged and inactive. Review and import of approved knowledge, owner choices, runtime setup, schedule reconciliation and cutover remain separate steps.</p>
            ) : canPrepareMigration ? (
              <Button variant="secondary" disabled={Boolean(pending)} loading={pending === "migration-candidate"} onClick={() => setPrepareMigrationOpen(true)}>
                Prepare inactive identity candidate
              </Button>
            ) : null}
          </CardContent>
        </Card>
      )}
      <Dialog
        open={prepareMigrationOpen}
        onOpenChange={setPrepareMigrationOpen}
        title="Prepare an inactive Growth Partner identity?"
        description="This is the first reversible migration step for this client workspace."
        footer={
          <>
            <Button variant="secondary" onClick={() => setPrepareMigrationOpen(false)}>Cancel</Button>
            <Button
              loading={pending === "migration-candidate"}
              onClick={async () => {
                const result = await run(
                  "migration-candidate",
                  () => prepareGrowthPartnerMigrationCandidateAction(data.org.id),
                  (candidate) => candidate?.created ? "Inactive identity candidate prepared" : "Inactive identity candidate already prepared",
                );
                if (result) setPrepareMigrationOpen(false);
              }}
            >
              Prepare candidate
            </Button>
          </>
        }
      >
        <p className="text-[14px] leading-relaxed text-ink-2">This adds one <strong>migration-required</strong> identity row and an audit event. It does not create a runtime, Business Brain version or conversation, or change any of the six previous profiles, schedules, jobs, credentials, approvals, customer records, communications or external systems.</p>
      </Dialog>
      <section className="space-y-3" aria-label="Previous role profiles">
        <div><h3 className="text-[15px] font-semibold text-ink">Previous role profiles</h3><p className="mt-1 text-[13px] text-muted">Saved role settings, credentials, run history and profile controls remain available for review. New client work belongs to the AI Growth Partner.</p></div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data.agents.map((a) => {
          const meta = AGENT_BY_KEY[a.role_key];
          return (
            <Card key={a.id} className={cn("relative overflow-hidden transition hover:border-primary/25",!a.enabled && "opacity-70")}>
              <div aria-hidden className="absolute inset-x-0 top-0 h-0.5" style={{background:meta.accent}}/>
              <CardContent className="space-y-3 pt-5">
                <div className="flex items-center gap-3">
                  <AgentAvatar role={meta} size="lg" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-semibold" title={workforceIdentityLabel(a.role_key, a.display_name)}>{workforceIdentityLabel(a.role_key, a.display_name)}</p>
                    <AgentStatusBadge status={a.enabled ? a.status : "disabled"} />
                  </div>
                  {superAdmin && (
                    <Switch
                      checked={a.enabled}
                      aria-label={`${a.enabled ? "Disable" : "Enable"} ${workforceIdentityLabel(a.role_key, a.display_name)}`}
                      onCheckedChange={(v) => setPlanChange({ agent: a, enabled: v })}
                    />
                  )}
                </div>
                <p className="text-[13px] leading-relaxed text-muted">{meta.tagline}</p>
                <dl className="space-y-1.5 text-[13px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Hermes profile</dt>
                    <dd className="truncate font-mono text-[12px]">{a.hermes_profile ?? "—"}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Host</dt>
                    <dd className="truncate font-mono text-[12px]">{a.hermes_host ?? "—"}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Config</dt>
                    <dd>{a.config_version ? `v${a.config_version}` : "Not configured"}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Runs (30d)</dt>
                    <dd className="tabular-nums">
                      {a.runs_30d}
                      {a.failed_30d > 0 && <span className="text-danger-ink"> · {a.failed_30d} failed</span>}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Last check</dt>
                    <dd>{a.last_health_check_at ? relativeTime(a.last_health_check_at) : "Never"}</dd>
                  </div>
                </dl>
                {a.last_health_detail && <p className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-[12px] text-ink-2">{a.last_health_detail}</p>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={async () => {
                      const res = await provisioningBundleAction(a.id);
                      if (res.ok) setBundle(res.data);
                      else toast.error(res.error);
                    }}
                  >
                    <FileCode2 className="size-3.5" /> Runbook
                  </Button>
                  {superAdmin && a.enabled && (
                    <Button size="sm" variant="secondary" onClick={() => setConnectFor(a)}>
                      <KeyRound className="size-3.5" /> {a.has_credential ? "Reconnect" : "Connect"}
                    </Button>
                  )}
                  {a.has_credential && (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={pending === `hc-${a.id}`}
                      onClick={() => run(`hc-${a.id}`, () => healthCheckAction(a.id), (d) => (d && "status" in (d as object) ? `Health check: ${(d as { status: string }).status.replace("_", " ")}` : "Health check complete"))}
                    >
                      <Stethoscope className="size-3.5" /> Health check
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
      </section>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>Provisioning requests</CardTitle>
            <CardDescription>Profile setup uses an isolated host worker only after its client-only gateway passes review. Configuration sync jobs update profiles created by that worker; existing manually connected profiles remain on the agency runbook.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          {data.provisioning.length === 0 ? (
            <p className="py-4 text-[14px] text-muted">No provisioning requests.</p>
          ) : (
            <ul className="divide-y divide-line">
              {data.provisioning.map((j) => (
                <li key={j.id} className="flex flex-wrap items-center gap-3 py-2.5 text-[14px]">
                  <span className="font-medium">{workforceIdentityLabel(j.agent_role)}</span>
                  {j.kind === "sync" && <Badge tone="neutral">Configuration sync{j.config_version ? " v" + j.config_version : ""}</Badge>}
                  <Badge tone={j.status === "succeeded" ? "success" : j.status === "failed" ? "danger" : j.status === "requested" ? "warning" : "primary"}>{sentenceCase(j.status)}</Badge>
                  <span className="min-w-0 flex-1 truncate text-muted">{j.detail ?? ""}{j.attempt_count > 0 ? ` · Attempt ${j.attempt_count}/3` : ""}</span>
                  <span className="text-[12px] text-faint">{relativeTime(j.created_at)}</span>
                  {j.kind !== "sync" && (j.status === "requested" || (j.status === "failed" && j.attempt_count < 3 && (!j.next_retry_at || new Date(j.next_retry_at) <= new Date())) || (j.status === "in_progress" && j.lease_expires_at && new Date(j.lease_expires_at) <= new Date())) && (
                    <Button size="sm" variant="ghost" onClick={() => run(`job-${j.id}`, () => updateProvisioningJobAction(data.org.id, j.id, "in_progress"), "Manual setup attempt recorded")}>
                      <PlayCircle className="size-3.5" /> {j.status === "requested" ? "Begin manual setup" : "Retry manual setup"}
                    </Button>
                  )}
                  {j.status === "failed" && j.attempt_count < 3 && j.next_retry_at && new Date(j.next_retry_at) > new Date() && <span className="text-[12px] text-muted">Retry {relativeTime(j.next_retry_at)}</span>}
                  {j.is_latest && provisioningJobEnded(j) && (
                    <Button size="sm" variant="secondary" onClick={() => setRequeueFor(j)}>
                      <RotateCcw className="size-3.5" /> Requeue with a reason
                    </Button>
                  )}
                  {j.is_latest && provisioningJobCancellable(j) && (
                    <Button size="sm" variant="ghost" loading={pending === `cancel-${j.id}`} onClick={() => run(`cancel-${j.id}`, () => updateProvisioningJobAction(data.org.id, j.id, "cancelled"), "Request cancelled")}>
                      <XCircle className="size-3.5" /> Cancel request
                    </Button>
                  )}
                  {j.history.length > 0 && (
                    <ul className="basis-full space-y-0.5 pl-1 text-[12px] text-muted" aria-label="Recent attempts">
                      {j.history.map((e, i) => (
                        <li key={i}>{provisioningEventLabel(e)} <span className="text-faint">· {relativeTime(e.at)}</span></li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <ConnectDialog key={connectFor?.id ?? "none"} agent={connectFor} onClose={() => setConnectFor(null)} />
      <BundleDialog bundle={bundle} onClose={() => setBundle(null)} />
      <RequeueDialog key={requeueFor?.id ?? "none"} orgId={data.org.id} job={requeueFor} onClose={() => setRequeueFor(null)} />
      <PlanChangeDialog key={planChange ? `${planChange.agent.id}-${planChange.enabled}` : "none"} orgId={data.org.id} change={planChange} onClose={() => setPlanChange(null)} />
    </div>
  );
}

/** What a plan change did, in words that do not claim more than happened: a queued request is not a connected profile. */
function planChangeSummary(d: { configuration: string; provisioning: string; syncQueued: boolean; cancelledJobs: number; runningJobs: number } | null | undefined, enabled: boolean): string {
  if (!d) return enabled ? "Profile enabled" : "Profile disabled";
  if (!enabled) {
    const stopped = d.cancelledJobs ? `${d.cancelledJobs} setup request${d.cancelledJobs === 1 ? "" : "s"} cancelled` : "No setup request was waiting";
    return `Previous profile removed from the plan. ${stopped}${d.runningJobs ? `; ${d.runningJobs} already started and will finish first` : ""}.`;
  }
  const config = d.configuration === "built" ? "Configured from the client's confirmed answers." : d.configuration === "held" ? "Its configuration is waiting for review." : d.configuration === "waiting_for_client" ? "Not configured yet: the client has company changes they have not approved." : d.configuration === "not_needed" ? "The client has not finished the questionnaire, so it is configured when they do." : "";
  const setup = d.provisioning === "requested" ? "Setup requested." : d.provisioning === "already_open" ? "Setup was already requested." : d.provisioning === "waiting_for_payment" ? "Setup waits for the setup payment." : d.syncQueued ? "Profile update queued." : "";
  return ["Previous profile added to the plan.", config, setup].filter(Boolean).join(" ");
}

function PlanChangeDialog({ orgId, change, onClose }: { orgId: string; change: { agent: Detail["agents"][number]; enabled: boolean } | null; onClose: () => void }) {
  const { run, pending } = useAction();
  const [reason, setReason] = React.useState("");
  const name = change ? workforceIdentityLabel(change.agent.role_key, change.agent.display_name) : "";
  return (
    <Dialog
      open={Boolean(change)}
      onOpenChange={(o) => !o && onClose()}
      title={change ? `${change.enabled ? "Add" : "Remove"} ${name} ${change.enabled ? "to" : "from"} the plan?` : "Change the plan"}
      description={change?.enabled
        ? "Once the client has finished the questionnaire, this retained profile is configured from confirmed answers and setup is requested. It still waits for the setup payment; nothing is switched on for customers."
        : "Setup requests that were only requested are cancelled; one the worker already started finishes first. Conversations and knowledge are kept. The client's owners are told."}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            variant={change?.enabled ? "brand" : "danger"}
            disabled={reason.trim().length < 5}
            loading={pending === "plan-change"}
            onClick={async () => {
              if (!change) return;
              const enabled = change.enabled;
              const ok = await run("plan-change", () => setAgentEnabledAction(orgId, change.agent.id, enabled, reason), (d) => planChangeSummary(d, enabled));
              if (ok) onClose();
            }}
          >
            {change?.enabled ? "Add to plan" : "Remove from plan"}
          </Button>
        </>
      }
    >
      <Field label="Reason (kept in the audit log, not shown to the client)" htmlFor="plan-change-reason">
        <Textarea id="plan-change-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
      </Field>
    </Dialog>
  );
}

function ConnectDialog({ agent, onClose }: { agent: Detail["agents"][number] | null; onClose: () => void }) {
  const router = useRouter();
  const [baseUrl, setBaseUrl] = React.useState("");
  // Remounted per agent (keyed by the parent), so the form always starts from that agent's values.
  const [profile, setProfile] = React.useState(agent?.hermes_profile ?? "");
  const [apiKey, setApiKey] = React.useState("");
  const [pending, setPending] = React.useState(false);
  return (
    <Dialog
      open={Boolean(agent)}
      onOpenChange={(o) => !o && onClose()}
      title={`Connect ${agent ? workforceIdentityLabel(agent.role_key, agent.display_name) : ""}`}
      description="The key is encrypted at rest and never shown again. The portal runs an authenticated health check immediately."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="brand"
            loading={pending}
            disabled={!baseUrl || !profile || apiKey.length < 24}
            onClick={async () => {
              if (!agent) return;
              setPending(true);
              const res = await connectHermesAction(agent.id, { baseUrl, profile, apiKey });
              setPending(false);
              setApiKey("");
              if (!res.ok) return toast.error(res.error);
              if (res.data.ok) toast.success("Connected and online");
              else toast.warning(`Connected, but not online: ${res.data.detail}`);
              router.refresh();
              onClose();
            }}
          >
            Connect &amp; check
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Hermes API base URL" htmlFor="h-url" hint="The gateway's API listener, e.g. https://hermes.example.com (HTTPS required).">
          <Input id="h-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://" autoComplete="off" />
        </Field>
        <Field label="Profile name" htmlFor="h-profile" hint="Served under /p/<profile>/ by the multiplexed gateway. Internal iacquire-* profiles are refused.">
          <Input id="h-profile" value={profile} onChange={(e) => setProfile(e.target.value)} autoComplete="off" className="font-mono" />
        </Field>
        <Field label="Profile API_SERVER_KEY" htmlFor="h-key" hint="This profile's own key — never the default profile's key.">
          <Input id="h-key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" className="font-mono" />
        </Field>
      </div>
    </Dialog>
  );
}

function CodeBlock({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-[13px] font-medium text-ink-2">{label}</p>
        <button
          type="button"
          className="flex items-center gap-1 text-[12px] text-primary hover:underline"
          onClick={async () => {
            await navigator.clipboard.writeText(value);
            toast.success(`${label} copied`);
          }}
        >
          <Copy className="size-3" /> Copy
        </button>
      </div>
      <pre className="scrollbar-thin max-h-64 overflow-auto rounded-xl border border-line bg-surface-2 p-3 font-mono text-[12px] leading-relaxed">{value}</pre>
    </div>
  );
}

/** A request that has ended without a result and will not start again by itself: failed for good, cancelled, or its last attempt ran out of time. */
function provisioningJobEnded(j: Detail["provisioning"][number]) {
  if (j.status === "cancelled") return true;
  if (j.status === "failed") return j.attempt_count >= 3 || !j.next_retry_at;
  return j.status === "in_progress" && j.attempt_count >= 3 && Boolean(j.lease_expires_at) && new Date(j.lease_expires_at as Date) <= new Date();
}

/** Open or waiting requests can be stopped; a stopped one can be requeued with a reason. */
function provisioningJobCancellable(j: Detail["provisioning"][number]) {
  return j.status === "requested" || j.status === "awaiting_health_check" || (j.status === "failed" && !provisioningJobEnded(j));
}

function provisioningEventLabel(e: ProvisioningEvent) {
  switch (e.action) {
    case "agent.profile_provisioning_started": return `Attempt ${e.attempt ?? "?"} started`;
    case "agent.profile_provisioning_failed": return `Attempt ${e.attempt ?? "?"} failed${e.code ? `: ${e.code}` : ""}`;
    case "agent.profile_provisioned": return "Host profile created and verified";
    case "agent.profile_configuration_synchronized": return "Configuration synchronized on the host";
    case "agent.provisioning_requeued": return "Requeued by iAcquire";
    default: return sentenceCase(e.action.replace(/^agent\./, "").replace(/_/g, " "));
  }
}

function RequeueDialog({ orgId, job, onClose }: { orgId: string; job: Detail["provisioning"][number] | null; onClose: () => void }) {
  const { run, pending } = useAction();
  const [reason, setReason] = React.useState("");
  return (
    <Dialog
      open={Boolean(job)}
      onOpenChange={(o) => !o && onClose()}
      title={job ? `Requeue ${workforceIdentityLabel(job.agent_role)} setup?` : "Requeue setup"}
      description="This opens one new request for the same previous profile. It is refused while another request is open or the setup payment is not confirmed. The client's owner is told once."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            disabled={reason.trim().length < 5}
            loading={pending === "requeue"}
            onClick={async () => {
              if (!job) return;
              const ok = await run("requeue", () => requeueProvisioningAction(orgId, job.agent_id, reason), "Setup requeued");
              if (ok) onClose();
            }}
          >
            Requeue
          </Button>
        </>
      }
    >
      <Field label="Reason (kept in the audit log, not shown to the client)" htmlFor="requeue-reason">
        <Textarea id="requeue-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
      </Field>
    </Dialog>
  );
}

function BundleDialog({ bundle, onClose }: { bundle: ProvisioningBundle | null; onClose: () => void }) {
  return (
    <Dialog open={Boolean(bundle)} onOpenChange={(o) => !o && onClose()} title={`Provisioning runbook · ${bundle?.profile ?? ""}`} description="Run these steps on the Hermes host. The portal never changes Hermes itself." size="xl">
      {bundle && (
        <div className="space-y-5">
          <ol className="space-y-3">
            {bundle.steps.map((s, i) => (
              <li key={i} className="flex gap-3">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-[12px] font-semibold text-primary-ink">{i + 1}</span>
                <div className="min-w-0 space-y-1.5">
                  <p className="text-[14px] font-medium">{s.title}</p>
                  {s.note && <p className="text-[13px] text-muted">{s.note}</p>}
                  {s.command && <pre className="scrollbar-thin overflow-x-auto rounded-lg border border-line bg-surface-2 px-3 py-2 font-mono text-[12px]">{s.command}</pre>}
                </div>
              </li>
            ))}
          </ol>
          <CodeBlock label="SOUL.md" value={bundle.soul} />
          <CodeBlock label="config.yaml (merge)" value={bundle.configYaml} />
          <CodeBlock label=".env lines" value={bundle.envTemplate} />
          <div className="rounded-xl bg-surface-2 p-3 text-[13px]">
            <p className="font-medium">Online only when:</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
              {bundle.verification.map((v) => (
                <li key={v}>{v}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </Dialog>
  );
}

/**
 * What the review screen says when the stricter staff-access rule (D70) is on and this person has no support session on the client: how many held entries exist, and
 * what to do about it. It is its own component so the development preview can render the exact card a reviewer sees (src/app/dev/billing-preview).
 */
export function HeldContentNotice({ count }: { count: number }) {
  return (
    <Card>
      <CardContent className="flex items-start gap-4 py-5">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-warning-soft text-warning-ink"><Lock className="size-5" aria-hidden /></span>
        <div>
          <p className="text-[15px] font-semibold text-ink">{count === 1 ? "1 held knowledge entry is hidden" : `${count} held knowledge entries are hidden`}</p>
          <p className="mt-1 text-[14px] text-muted">
            This client&apos;s content needs a support session while the stricter staff-access rule is on. Open a session on this client with a reason the client can see,
            then reload this page to read and review the held entries.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function KnowledgeDecision({ orgId, entry, canDecide }: { orgId: string; entry: Detail["heldKnowledge"][number]; canDecide: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [notice, setNotice] = React.useState<string | null>(null);
  const decide = (approve: boolean) => run(approve ? "approve" : "reject", async () => {
    const result = await decideHeldKnowledgeAction(orgId, entry.section, approve, entry.review_version);
    if (!result.ok && (result.code === "conflict" || result.code === "forbidden")) {
      setNotice(result.error);
      if (result.code === "forbidden") router.refresh();
    }
    return result;
  }, approve ? "Approved" : "Rejected");

  if (notice) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px] text-warning-ink">
        {notice}
        <Button size="sm" variant="secondary" onClick={() => router.refresh()}>Refresh reviews</Button>
      </div>
    );
  }
  return (
    <>
      <pre className="scrollbar-thin max-h-48 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-[13px]">{entry.content}</pre>
      <div className="flex gap-2">
        <Button size="sm" disabled={!canDecide || pending !== null} loading={pending === "approve"} onClick={() => decide(true)}>Approve</Button>
        <Button size="sm" variant="secondary" disabled={!canDecide || pending !== null} loading={pending === "reject"} onClick={() => decide(false)}>Reject</Button>
      </div>
    </>
  );
}

export function ReviewsTab({ data, timeZone, canDecide }: { data: Detail; timeZone: string; canDecide: boolean }) {
  const { run } = useAction();
  const held = data.contentAccess.heldKnowledgeHidden;
  if (!data.heldVersions.length && !data.heldKnowledge.length && !data.heldNotes.length && !data.heldDocuments.length) {
    if (held > 0) return <div className="space-y-4"><HeldContentNotice count={held} /></div>;
    return (
      <Card>
        <CardContent className="flex items-center gap-4 py-6"><span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-success-soft text-success-ink"><CheckCircle2 className="size-6"/></span><div><p className="text-[15px] font-semibold text-ink">The review queue is clear.</p><p className="mt-1 text-[14px] text-muted">Held profile configurations and knowledge changes will appear here when agency review is needed.</p></div></CardContent>
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      {held > 0 ? <HeldContentNotice count={held} /> : null}
      {data.heldVersions.map((item) => (
        <ConfigReviewCard key={item.id} item={item} timeZone={timeZone} canDecide={canDecide} />
      ))}
      {data.heldKnowledge.map((k) => (
        <Card key={k.review_version}>
          <CardContent className="space-y-3 pt-5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[14px] font-semibold">Knowledge · {sentenceCase(k.section)}</p>
              <span className="text-[12px] text-muted">The text already approved stays in use until you decide.</span>
              {k.risk_flags.map((f) => (
                <Badge key={f} tone="warning">
                  {f.replace(/_/g, " ")}
                </Badge>
              ))}
            </div>
            <KnowledgeDecision orgId={data.org.id} entry={k} canDecide={canDecide} />
          </CardContent>
        </Card>
      ))}
      {data.heldNotes.map((n) => (
        <Card key={n.id}>
          <CardContent className="space-y-3 pt-5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[14px] font-semibold">Profile note · {workforceIdentityLabel(n.agent_role)} · {n.title}</p>
              {n.risk_flags.map((f) => (
                <Badge key={f} tone="warning">
                  {f.replace(/_/g, " ")}
                </Badge>
              ))}
            </div>
            <pre className="scrollbar-thin max-h-48 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-[13px]">{n.content}</pre>
            <div className="flex gap-2">
              <Button size="sm" disabled={!canDecide} onClick={() => run(`n-${n.id}`, () => decideHeldEmployeeNoteAction(data.org.id, n.id, true), "Approved")}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" disabled={!canDecide} onClick={() => run(`nr-${n.id}`, () => decideHeldEmployeeNoteAction(data.org.id, n.id, false), "Rejected")}>
                Reject
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}
      {data.heldDocuments.map((d) => (
        <Card key={d.id}>
          <CardContent className="space-y-3 pt-5">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[14px] font-semibold">Document · {d.filename}</p>
              <Badge tone="neutral">{d.scope === "shared" ? "Shared across workspace profiles" : `Assigned to ${d.agent_role ? workforceIdentityLabel(d.agent_role) : "one profile"}`}</Badge>
              {d.risk_flags.map((f) => (
                <Badge key={f} tone="warning">
                  {f.replace(/_/g, " ")}
                </Badge>
              ))}
            </div>
            {d.held_text === null ? (
              <p className="rounded-xl bg-surface-2 p-3 text-[13px] text-muted">This document was held before its text was kept for review, so it cannot be approved. Reject it and ask the client to upload it again.</p>
            ) : (
              <pre className="scrollbar-thin max-h-48 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-[13px]">{d.held_text}</pre>
            )}
            <div className="flex gap-2">
              <Button size="sm" disabled={!canDecide || d.held_text === null} onClick={() => run(`d-${d.id}`, () => decideHeldDocumentAction(data.org.id, d.id, true), "Approved")}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" disabled={!canDecide} onClick={() => run(`dr-${d.id}`, () => decideHeldDocumentAction(data.org.id, d.id, false), "Rejected")}>
                Reject
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function IntegrationsTab({ data, superAdmin }: { data: Detail; superAdmin: boolean }) {
  const { run, pending } = useAction();
  const [locationId, setLocationId] = React.useState(data.ghl?.location_id ?? "");
  const [locationName, setLocationName] = React.useState(data.ghl?.location_name ?? "");
  const [pipelineId, setPipelineId] = React.useState(data.ghl?.pipeline_id ?? "");
  const [calendarIds, setCalendarIds] = React.useState((data.ghl?.calendar_ids ?? []).join(", "));
  const [token, setToken] = React.useState("");
  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <Card className="lg:col-span-3">
        <CardHeader>
          <div>
            <CardTitle>GoHighLevel location</CardTitle>
            <CardDescription>Stored server-side only. The Aster Homes location and iAcquire&apos;s internal location are refused.</CardDescription>
          </div>
          {data.ghl && <Badge tone={data.ghl.status === "connected" ? "success" : data.ghl.status === "error" ? "danger" : "neutral"}>{sentenceCase(data.ghl.status)}</Badge>}
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Location ID" htmlFor="g-loc">
              <Input id="g-loc" value={locationId} onChange={(e) => setLocationId(e.target.value)} disabled={!superAdmin} className="font-mono" />
            </Field>
            <Field label="Location name" htmlFor="g-name" optional>
              <Input id="g-name" value={locationName} onChange={(e) => setLocationName(e.target.value)} disabled={!superAdmin} />
            </Field>
            <Field label="Pipeline ID" htmlFor="g-pipe" optional>
              <Input id="g-pipe" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)} disabled={!superAdmin} className="font-mono" />
            </Field>
            <Field label="Calendar IDs" htmlFor="g-cal" optional hint="Comma-separated.">
              <Input id="g-cal" value={calendarIds} onChange={(e) => setCalendarIds(e.target.value)} disabled={!superAdmin} className="font-mono" />
            </Field>
          </div>
          {superAdmin && (
            <Field
              label="Location-scoped private integration token"
              htmlFor="g-token"
              optional={Boolean(data.ghl?.has_credential)}
              hint="Read scopes: locations.readonly (identity), opportunities.readonly, calendars.readonly, calendars/events.readonly. Never an agency-level token."
            >
              <Input id="g-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={data.ghl?.has_credential ? "Stored — leave blank to keep" : ""} autoComplete="new-password" />
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            {superAdmin && (
              <Button
                loading={pending === "map"}
                onClick={async () => {
                  await run("map", () => setGhlMappingAction(data.org.id, { locationId, locationName, pipelineId, calendarIds, token }), "Mapping saved");
                  setToken("");
                }}
              >
                <Link2 className="size-4" /> Save mapping
              </Button>
            )}
            {data.ghl && (
              <>
                <Button variant="secondary" loading={pending === "verify"} onClick={() => run("verify", () => verifyGhlAction(data.org.id), (d) => (d as { detail: string } | undefined)?.detail ?? "Checked")}>
                  <Stethoscope className="size-4" /> Verify
                </Button>
                <Button variant="secondary" loading={pending === "sync"} onClick={() => run("sync", () => syncGhlAction(data.org.id), (d) => (d as { detail: string } | undefined)?.detail ?? "Synced")}>
                  <RefreshCw className="size-4" /> Sync now
                </Button>
              </>
            )}
          </div>
        </CardContent>
      </Card>
      <Card className="lg:col-span-2">
        <CardHeader>
          <div>
            <CardTitle>Integration status</CardTitle>
            <CardDescription>Last recorded checks for this client.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          <ul className="divide-y divide-line">
            {data.integrations.map((i) => (
              <li key={i.provider} className="py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[14px] font-medium">{i.provider === "ghl" ? "GoHighLevel CRM" : i.provider === "ghl_calendar" ? "GHL calendar" : i.provider === "hermes" ? "Hermes" : i.provider}</span>
                  <Badge tone={i.status === "connected" ? "success" : i.status === "error" ? "danger" : i.status === "pending" ? "warning" : "neutral"}>{sentenceCase(i.status)}</Badge>
                </div>
                {i.detail && <p className="mt-0.5 text-[12px] text-muted">{i.detail}</p>}
                {i.last_checked_at && <p className="text-[12px] text-faint">Checked {relativeTime(i.last_checked_at)}</p>}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}

function UsageTab({ data, superAdmin }: { data: Detail; superAdmin: boolean }) {
  const { run, pending } = useAction();
  const u = data.usage;
  const [form, setForm] = React.useState({
    monthlyAgentMessages: String(u.limits.monthly_agent_messages),
    monthlyTokens: u.limits.monthly_tokens === null ? "" : String(u.limits.monthly_tokens),
    dailyLeadResearch: String(u.limits.daily_lead_research),
    monthlyHelpRequests: String(u.limits.monthly_help_requests),
    monthlyCustomerReplies: u.limits.monthly_customer_replies === null ? "" : String(u.limits.monthly_customer_replies),
    warnAtPercent: String(u.limits.warn_at_percent),
    hardStop: u.limits.hard_stop,
    fairUseNote: u.limits.fair_use_note ?? "",
  });
  const pct = u.limits.monthly_agent_messages ? (u.agentMessages / u.limits.monthly_agent_messages) * 100 : 0;
  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <Card className="lg:col-span-2">
        <CardHeader>
          <div>
            <CardTitle>This month</CardTitle>
            <CardDescription>Measured usage. Vendor invoices are not estimated here.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <div className="mb-1 flex justify-between text-[14px]">
              <span>AI messages</span>
              <span className="tabular-nums">
                {formatNumber(u.agentMessages)} / {formatNumber(u.limits.monthly_agent_messages)}
              </span>
            </div>
            <ProgressBar value={pct} tone={pct >= 100 ? "danger" : pct >= u.limits.warn_at_percent ? "warning" : "primary"} label="AI message usage" />
          </div>
          <dl className="grid grid-cols-2 gap-3 text-[14px]">
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">Tokens</dt>
              <dd className="text-[17px] font-semibold tabular-nums">{formatNumber(u.tokens)}</dd>
            </div>
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">Failed runs</dt>
              <dd className="text-[17px] font-semibold tabular-nums">{formatNumber(u.failedRuns)}</dd>
            </div>
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">Research today</dt>
              <dd className="text-[17px] font-semibold tabular-nums">{formatNumber(u.leadResearchToday)}</dd>
            </div>
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">Help requests</dt>
              <dd className="text-[17px] font-semibold tabular-nums">{formatNumber(u.helpRequests)}</dd>
            </div>
            <div className="rounded-xl bg-surface-2 p-3">
              <dt className="text-muted">AI replies to customers</dt>
              <dd className="text-[17px] font-semibold tabular-nums">
                {formatNumber(u.customerReplies)}
                <span className="ml-1 text-[12px] font-normal text-muted">{u.limits.monthly_customer_replies === null ? "No cap set" : `of ${formatNumber(u.limits.monthly_customer_replies)}`}</span>
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>
      <Card className="lg:col-span-3">
        <CardHeader>
          <div>
            <CardTitle>Limits</CardTitle>
            <CardDescription>Hard stops block costly operations before they start.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            {(
              [
                ["monthlyAgentMessages", "AI messages per month"],
                ["monthlyTokens", "Tokens per month (blank = no token cap)"],
                ["dailyLeadResearch", "Lead research per day"],
                ["monthlyHelpRequests", "Help assistant AI answers per month"],
                ["monthlyCustomerReplies", "AI replies to customers per month (blank = no cap)"],
                ["warnAtPercent", "Warn at (%)"],
              ] as const
            ).map(([k, label]) => (
              <Field key={k} label={label} htmlFor={`l-${k}`}>
                <Input id={`l-${k}`} inputMode="numeric" value={form[k]} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))} />
              </Field>
            ))}
            <div className="flex items-center justify-between rounded-xl border border-line px-3.5 py-2.5">
              <span className="text-[14px] font-medium">Hard stop at limit</span>
              <Switch checked={form.hardStop} disabled={!superAdmin} onCheckedChange={(v) => setForm((f) => ({ ...f, hardStop: v }))} aria-label="Hard stop at limit" />
            </div>
          </div>
          <Field label="Fair-use note shown to the client" htmlFor="l-note" optional>
            <Textarea id="l-note" value={form.fairUseNote} disabled={!superAdmin} rows={2} maxLength={1000} onChange={(e) => setForm((f) => ({ ...f, fairUseNote: e.target.value }))} />
          </Field>
          {superAdmin && (
            <Button loading={pending === "limits"} onClick={() => run("limits", () => updateUsageLimitsAction(data.org.id, { ...form, monthlyTokens: form.monthlyTokens }), "Limits saved")}>
              Save limits
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** The billing tab: where the setup fee stands, the controls that change it (Super Admin only), the payments recorded for this client, and the invoice and terms form. */
function BillingTab({ data, superAdmin, timeZone }: { data: Detail; superAdmin: boolean; timeZone: string }) {
  const b = data.billing;
  const copy = setupStatusCopy(b?.setup_payment_status);
  const [recording, setRecording] = React.useState(false);
  const [waiving, setWaiving] = React.useState(false);
  const [refunding, setRefunding] = React.useState<AgencyPaymentView | null>(null);
  const clientOption = [{ orgId: data.org.id, name: data.org.name, setupStatus: b?.setup_payment_status ?? "not_invoiced", setupFeeCents: b?.setup_fee_cents ?? 149900, cleared: b?.cleared === true }];
  const clearingPayment = data.payments.find((p) => p.id === b?.verified_payment_id);
  if (!b) return <Card className="max-w-3xl"><CardContent><p className="text-[14px] text-muted">Your role does not include this client&apos;s billing.</p></CardContent></Card>;
  return (
    <div className="space-y-6">
      <Card className="max-w-3xl">
        <CardHeader>
          <div>
            <CardTitle>Setup payment</CardTitle>
            <CardDescription>New workspace setup is activated only after the setup fee is confirmed. Core features are never held back by payment.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={copy.tone}>{copy.label}</Badge>
            <span className="text-[14px] text-muted">{copy.detail}</span>
          </div>
          {b?.setup_payment_status === "waived" && (
            <p className="rounded-xl border border-line bg-surface-2 px-3.5 py-3 text-[14px] text-ink-2">
              Waived{b.waived_by_name ? ` by ${b.waived_by_name}` : ""}{b.waived_at ? ` on ${formatDate(b.waived_at, timeZone)}` : ""}. Reason: {b.waiver_reason}
              <span className="mt-1 block text-[12px] text-muted">The client is told the fee was waived, not why.</span>
            </p>
          )}
          {b?.setup_payment_status === "paid" && (
            <p className="text-[14px] text-ink-2">
              {clearingPayment ? `Cleared by the ${clearingPayment.provider === "manual" ? "payment recorded" : "payment confirmed"} ${clearingPayment.paidAt ? formatDate(clearingPayment.paidAt, timeZone) : ""}.` : b.verified_payment_id ? "Cleared by a verified payment." : "Marked paid before payments were recorded in the portal. No payment record is attached."}
            </p>
          )}
          {superAdmin && !b?.cleared && (
            <div className="flex flex-wrap gap-2">
              <Button variant="brand" onClick={() => setRecording(true)}><Banknote className="size-4" aria-hidden /> Record a payment</Button>
              <Button variant="secondary" onClick={() => setWaiving(true)}><HandCoins className="size-4" aria-hidden /> Waive the setup fee</Button>
            </div>
          )}
          {!superAdmin && !b?.cleared && <p className="text-[13px] text-muted">Only a Super Admin can record a payment or waive the fee.</p>}
        </CardContent>
      </Card>
      <Card className="max-w-3xl overflow-hidden">
        <CardHeader>
          <div>
            <CardTitle>Payments</CardTitle>
            <CardDescription>iAcquire&apos;s own setup fee and plan payments for this client. Payments recorded by hand are labelled as such.</CardDescription>
          </div>
          {superAdmin && <Button size="sm" variant="secondary" onClick={() => setRecording(true)}><Banknote className="size-3.5" aria-hidden /> Record a payment</Button>}
        </CardHeader>
        {!data.canViewPayments ? (
          <CardContent><p className="text-[14px] text-muted">Your role does not include payment records.</p></CardContent>
        ) : data.payments.length === 0 ? (
          <CardContent><p className="text-[14px] text-muted">No payments recorded yet.</p></CardContent>
        ) : (
          <ul className="divide-y divide-line">
            {data.payments.map((p) => <PaymentRow key={p.id} p={p} canManage={superAdmin} onRefund={setRefunding} timeZone={timeZone} showClient={false} />)}
          </ul>
        )}
      </Card>
      <BillingDetailsForm data={data} superAdmin={superAdmin} timeZone={timeZone} />
      <RecordPaymentDialog open={recording} onOpenChange={setRecording} clients={clientOption} orgId={data.org.id} timeZone={timeZone} />
      <WaiveFeeDialog open={waiving} onOpenChange={setWaiving} orgId={data.org.id} orgName={data.org.name} />
      <RefundDialog payment={refunding} onClose={() => setRefunding(null)} timeZone={timeZone} />
    </div>
  );
}

/** Invoice and receipt links, terms and the activation label. The setup payment itself is changed only by the controls above. */
function BillingDetailsForm({ data, superAdmin, timeZone }: { data: Detail; superAdmin: boolean; timeZone: string }) {
  const { run, pending } = useAction();
  const b = data.billing;
  const [form, setForm] = React.useState({
    setupPaymentStatus: b?.setup_payment_status ?? "not_invoiced",
    activationStatus: b?.activation_status ?? "pending",
    invoiceUrl: b?.invoice_url ?? "",
    receiptUrl: b?.receipt_url ?? "",
    serviceTerms: b?.service_terms ?? "",
  });
  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <div>
          <CardTitle>Setup &amp; activation</CardTitle>
          <CardDescription>One-time setup fee of ${((b?.setup_fee_cents ?? 149900) / 100).toLocaleString()} {b?.currency ?? "USD"}. Maintenance and custom projects are managed separately. Invoice links and terms are kept here; this form does not collect or confirm payment.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {["not_invoiced", "invoiced"].includes(form.setupPaymentStatus) ? (
            <Field label="Setup invoice" htmlFor="b-pay" hint="Marking it invoiced does not confirm any payment.">
              <Select id="b-pay" value={form.setupPaymentStatus} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, setupPaymentStatus: e.target.value }))}>
                <option value="not_invoiced">Not invoiced</option>
                <option value="invoiced">Invoiced</option>
              </Select>
            </Field>
          ) : (
            <Field label="Setup payment" htmlFor="b-pay-ro" hint="Changed only by recording a payment, waiving the fee or recording a refund.">
              <Input id="b-pay-ro" value={setupStatusCopy(form.setupPaymentStatus).label} readOnly />
            </Field>
          )}
          <Field label="Activation" htmlFor="b-act">
            <Select id="b-act" value={form.activationStatus} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, activationStatus: e.target.value }))}>
              {["pending", "active", "suspended"].map((s) => (
                <option key={s} value={s}>
                  {sentenceCase(s)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Invoice link (HTTPS)" htmlFor="b-inv" optional>
            <Input id="b-inv" value={form.invoiceUrl} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, invoiceUrl: e.target.value }))} />
          </Field>
          <Field label="Receipt link (HTTPS)" htmlFor="b-rec" optional>
            <Input id="b-rec" value={form.receiptUrl} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, receiptUrl: e.target.value }))} />
          </Field>
        </div>
        <Field label="Service terms & operating limits shown to the client" htmlFor="b-terms" optional>
          <Textarea id="b-terms" rows={4} maxLength={4000} value={form.serviceTerms} disabled={!superAdmin} onChange={(e) => setForm((f) => ({ ...f, serviceTerms: e.target.value }))} />
        </Field>
        {superAdmin && (
          <Button loading={pending === "billing"} onClick={() => run("billing", () => updateBillingAction(data.org.id, form as never), "Billing updated")}>
            Save billing
          </Button>
        )}
        {b?.paid_at && b.setup_payment_status === "paid" && <p className="text-[13px] text-muted">Confirmed paid {formatDateTime(b.paid_at, timeZone)}</p>}
      </CardContent>
    </Card>
  );
}

/** What actually happened to the invitation email, taken from the outbox rather than assumed. */
function InvitationEmailStatus({ invitation: i }: { invitation: Detail["invitations"][number] }) {
  if (!i.email_status) return <p className="text-[12px] text-faint">No invitation email on record. Use Resend.</p>;
  const s = deliverySummary(i.email_status, i.email_error, i.email);
  const when = i.email_at ? ` ${relativeTime(i.email_at)}` : "";
  const text =
    i.email_status === "sent" ? `Email sent${when}`
    : i.email_status === "captured" ? "Email was not delivered: email delivery is switched off for this environment"
    : i.email_status === "failed" ? `Email failed${i.email_error ? `: ${i.email_error}` : ""}`
    : "Email queued, delivery not confirmed";
  return <p className={cn("text-[12px]", s.tone === "success" ? "text-success-ink" : s.tone === "danger" ? "text-danger-ink" : "text-warning-ink")} suppressHydrationWarning>{text}</p>;
}

function TeamTab({ data, superAdmin }: { data: Detail; superAdmin: boolean }) {
  const { run, pending } = useAction();
  const [email, setEmail] = React.useState("");
  const [role, setRole] = React.useState<"owner" | "admin" | "member">("owner");
  const [link, setLink] = React.useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 [&>*]:min-w-0">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Client users</CardTitle>
            <CardDescription>Members of this workspace.</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="divide-y divide-line">
            {data.members.map((m) => (
              <li key={m.user_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-[14px]">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="truncate font-medium">{m.full_name || m.email}</p>
                  <p className="truncate text-[12px] text-muted">{m.email}</p>
                </div>
                <Badge tone={m.status === "active" ? "primary" : "neutral"}>{sentenceCase(m.role)}</Badge>
                <span className="hidden text-[12px] text-faint sm:block">{m.last_login_at ? `Seen ${relativeTime(m.last_login_at)}` : "Never signed in"}</span>
              </li>
            ))}
            {data.invitations.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-[14px]">
                <div className="min-w-0 flex-1 basis-52">
                  <p className="truncate text-muted">{i.email}</p>
                  <p className="text-[12px] text-faint" suppressHydrationWarning>{i.expired ? `Invitation expired ${relativeTime(i.expires_at)}` : `Invitation pending · expires ${relativeTime(i.expires_at)}`}</p>
                  <InvitationEmailStatus invitation={i} />
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2 sm:ml-auto">
                  <Badge tone={i.expired ? "neutral" : "warning"}>{sentenceCase(i.role ?? "member")}</Badge>
                  {superAdmin && <ResendInvitationButton orgId={data.org.id} invitation={i} variant="secondary" label="Resend" />}
                  {superAdmin && (
                    <Button size="sm" variant="ghost" onClick={() => run(`rv-${i.id}`, () => revokeInvitationAction(i.id, data.org.id), "Invitation revoked")}>
                      Revoke
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {superAdmin && (
            <div className="space-y-3 rounded-xl border border-line p-3">
              <p className="text-[14px] font-medium">Invite someone</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <label htmlFor="inv-email" className="sr-only">
                  Email
                </label>
                <Input id="inv-email" type="email" placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} />
                <label htmlFor="inv-role" className="sr-only">
                  Role
                </label>
                <Select id="inv-role" value={role} onChange={(e) => setRole(e.target.value as typeof role)} className="sm:w-36">
                  <option value="owner">Owner</option>
                  <option value="admin">Admin</option>
                  <option value="member">Member</option>
                </Select>
                <Button
                  loading={pending === "invite"}
                  onClick={async () => {
                    const res = await run("invite", () => inviteClientUserAction(data.org.id, email, role), (d) => (d?.delivery.status === "sent" ? "Invitation emailed" : "Invitation created, but the email was not delivered. Copy the link below."));
                    if (res && "data" in res && res.data) setLink((res.data as { link: string }).link);
                    setEmail("");
                  }}
                >
                  <UserPlus className="size-4" /> Invite
                </Button>
              </div>
              {link && (
                <div className="flex items-center gap-2 rounded-lg bg-surface-2 p-2">
                  <code className="min-w-0 flex-1 truncate text-[12px]">{link}</code>
                  <Button size="sm" variant="ghost" onClick={() => navigator.clipboard.writeText(link).then(() => toast.success("Copied"))}>
                    <Copy className="size-3.5" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <div>
            <CardTitle>Assigned agency staff</CardTitle>
            <CardDescription>Staff only see clients they&apos;re assigned to.</CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          {data.staff.length === 0 ? (
            <p className="py-4 text-[14px] text-muted">No agency staff accounts yet.</p>
          ) : (
            <ul className="divide-y divide-line">
              {data.staff.map((s) => (
                <li key={s.user_id} className="flex items-center justify-between gap-3 py-2.5 text-[14px]">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{s.full_name || s.email}</p>
                    <p className="truncate text-[12px] text-muted">{s.email}</p>
                  </div>
                  <Switch
                    checked={s.assigned}
                    disabled={!superAdmin}
                    aria-label={`Assign ${s.full_name || s.email}`}
                    onCheckedChange={(v) => run(`st-${s.user_id}`, () => assignStaffAction(data.org.id, s.user_id, v), v ? "Staff assigned" : "Staff unassigned")}
                  />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
