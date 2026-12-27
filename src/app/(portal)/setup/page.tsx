import { cookies } from "next/headers";
import { ClipboardCheck } from "lucide-react";
import { requireOrgContext, type OrgContext } from "@/server/tenancy/context";
import { getClientSetupSnapshot } from "@/server/setup/snapshots";
import { SetupCenter } from "@/components/setup/setup-center";
import { OnboardedBanner, type EmployeeProvisioningState } from "@/components/setup/onboarded-banner";
import { SetupPaymentLine } from "@/components/setup/setup-payment-line";
import { GrowthPartnerNextSteps } from "@/components/setup/growth-partner-next-steps";
import { LaunchReadinessPanel } from "@/components/setup/launch-readiness-panel";
import { LAUNCH_PERMISSIONS } from "@/components/setup/launch-access";
import { getLaunchReadiness } from "@/server/setup/launch-readiness";
import { withSystem, withUser } from "@/server/db";
import { listAgents } from "@/server/workforce/service";
import { schedulesOperatorEnabled } from "@/server/workforce/schedules";
import { getGrowthPartnerControlState } from "@/server/ai-growth-partner/service";
import { isSetupPaymentClearedFor } from "@/server/billing/clearance";
import { crmOwners } from "@/server/setup/native-evidence";
import { getOnboardingWorkforceModel, latestOnboardingNotes } from "@/server/onboarding/service";
import { loadAnswerRows, toStored } from "@/server/onboarding/answers";
import { CALENDAR_NOTICE_COOKIE, calendarNoticeFor } from "@/server/calendars/connections";
import { computeProgress, onboardingScope } from "@/lib/onboarding/engine";
import { AGENT_ROLE_KEYS, isAgentRoleKey } from "@/lib/agents";
import { ButtonLink } from "@/components/ui/button";
import { Card, EmptyState } from "@/components/ui/primitives";
import { firstName } from "@/lib/utils";

export const metadata = { title: "Setup" };

/**
 * How far a half-finished questionnaire got, from the answers the person gave themselves (what the workspace already knew is not counted: they have not answered it). Null when
 * they have not answered anything or the read failed, so the page falls back to the plain start.
 */
async function savedAnswerCounts(ctx: OrgContext): Promise<{ answered: number; total: number } | null> {
  const model = await getOnboardingWorkforceModel(ctx);
  return withUser(ctx.user.id, async (db) => {
    const rows = (await loadAnswerRows(db, ctx.org.orgId)).filter((r) => r.source !== "prefill");
    if (!rows.length) return null;
    const roles = model === "growth_partner" ? [] : (await db.query<{ role_key: string }>(
      "select role_key from agent_instances where org_id = $1 and enabled", [ctx.org.orgId],
    )).rows.map((r) => r.role_key).filter(isAgentRoleKey);
    const progress = computeProgress(toStored(rows), onboardingScope(roles, model));
    return progress.done > 0 ? { answered: progress.done, total: progress.total } : null;
  });
}

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ onboarded?: string }> }) {
  const ctx = await requireOrgContext("setup.view");
  const { onboarded } = await searchParams;

  if (ctx.org.kind !== "client") {
    return (
      <Card className="mx-auto max-w-3xl">
        <EmptyState icon={<ClipboardCheck className="size-5" />} title="Setup applies to client workspaces" description="This is the agency workspace. Manage each client's setup from the Admin portal." />
      </Card>
    );
  }

  // The checklist starts once the company information has been submitted.
  if (!ctx.org.onboardingCompletedAt) {
    const canEdit = ctx.can("workspace.manage_profile");
    // Someone who has answered part of the questionnaire is told so, and picks up where they stopped; the read never blocks the page.
    const saved = canEdit ? await savedAnswerCounts(ctx).catch(() => null) : null;
    return (
      <Card className="mx-auto max-w-3xl">
        <EmptyState
          icon={<ClipboardCheck className="size-5" />}
          title={saved ? "Continue where you left off" : "Let's start with your company information"}
          description={!canEdit
            ? "A workspace owner or manager needs to submit the company profile. Your setup checklist will appear here once they do."
            : saved
              ? `${saved.answered} of ${saved.total} questions are saved. Continue where you stopped. Choose Essentials first to leave optional questions for later.`
              : "Describe your business and review your answers. Choose Essentials first to leave optional questions for later. Your checklist appears here after you submit."}
          action={canEdit ? <ButtonLink href="/onboarding" variant="brand">{saved ? "Continue company setup" : "Start company setup"}</ButtonLink> : undefined}
        />
      </Card>
    );
  }

  const snapshot = await getClientSetupSnapshot(ctx);
  if (!snapshot) {
    return (
      <Card className="mx-auto max-w-3xl">
        <EmptyState icon={<ClipboardCheck className="size-5" />} title="Your checklist isn't ready yet" description="The iAcquire team is preparing it. Refresh in a moment, or message the team from the help button." />
      </Card>
    );
  }
  // Who runs the CRM decides what the team does next: a Blueprint for iAcquire's own CRM (native or hybrid), the sub-account for GoHighLevel.
  // A trusted read of this workspace's own provider mode, only when the banner shows.
  const showSubmission = onboarded === "1" && ctx.can("workspace.manage_profile");
  const nativeCrm = showSubmission ? (await withSystem((db) => crmOwners(db, ctx.org.orgId))).mode !== "ghl" : false;
  const [agents, provisioning] = showSubmission ? await Promise.all([
    listAgents(ctx.user.id, ctx.org.orgId),
    withUser(ctx.user.id, async (db) => {
      const { rows } = await db.query<EmployeeProvisioningState>(
        `select distinct on (a.role_key) a.role_key as role, j.status, j.detail
         from agent_instances a left join agent_provisioning_jobs j on j.agent_instance_id = a.id and j.org_id = a.org_id
         where a.org_id = $1 and a.role_key = any($2::text[]) order by a.role_key, j.created_at desc nulls last`,
        [ctx.org.orgId, AGENT_ROLE_KEYS],
      );
      return rows;
    }),
  ]) : [[], []];
  // The database's yes or no (app.setup_payment_cleared), asked as this member. A sample workspace has no setup fee, so it says nothing about one.
  const paymentCleared = ctx.org.isDemo ? undefined : await isSetupPaymentClearedFor(ctx.user.id, ctx.org.orgId);
  // The one honest launch state, from the workspace's own records. If it cannot be read the panel says so and offers to try again; nothing is claimed, and the checklist below still works.
  const [{ launch, launchFailed }, growthPartner] = await Promise.all([
    getLaunchReadiness(ctx).then(
      (readiness) => ({ launch: readiness, launchFailed: false }),
      (error: unknown) => {
        // The kind of failure only: no record, name or answer goes into a log line.
        console.warn(`Launch readiness could not be read for the Setup page (${error instanceof Error ? error.name : "unknown error"}).`);
        return { launch: null, launchFailed: true };
      },
    ),
    ctx.can("agents.use") ? getGrowthPartnerControlState(ctx).catch(() => null) : Promise.resolve(null),
  ]);
  // What the submission just kept, held or skipped, shown once the person lands here after submitting. A failed read shows nothing.
  const outcomeNotes = showSubmission ? await latestOnboardingNotes(ctx).catch(() => []) : [];
  const showPartner = growthPartner && growthPartner.status !== "migration_required";
  const navigation = [
    ...(launch || launchFailed ? [{ href: "#setup-launch", label: "Launch checks" }] : []),
    ...(showPartner ? [{ href: "#setup-partner", label: "Growth Partner" }] : []),
    { href: "#setup-team", label: "Team checklist" },
  ];
  // A Google or Microsoft sign-in that started from this page comes back here with one short message in a cookie that names this page. The panel shows it once and clears the cookie; a message left for a CRM page is not shown here.
  const calendarNotice = calendarNoticeFor((await cookies()).get(CALENDAR_NOTICE_COOKIE)?.value, "setup");
  return (
    <>
      <header className="mx-auto mb-4 flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-[26px] font-semibold tracking-tight text-ink sm:text-[30px]">Setup Center</h1>
        {navigation.length > 1 && (
          <nav aria-label="Setup Center sections" className="flex w-full gap-1 rounded-xl border border-line bg-surface p-1 sm:w-auto">
            {navigation.map(({ href, label }) => (
              <a key={href} href={href} className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg px-1 text-center text-[13px] font-medium leading-snug text-ink-2 hover:bg-primary-soft hover:text-primary-ink focus-visible:outline-2 focus-visible:outline-primary sm:min-h-9 sm:flex-none sm:px-3">
                {label}
              </a>
            ))}
          </nav>
        )}
      </header>
      {showSubmission && <OnboardedBanner nativeCrm={nativeCrm} crmGuide={ctx.can("crm.view")} agents={agents} provisioning={provisioning} paymentCleared={paymentCleared} readiness={launch} growthPartner={growthPartner} />}
      {outcomeNotes.length > 0 && (
        <section aria-label="What your submission changed" data-testid="outcome-notes" className="mx-auto mb-6 max-w-6xl rounded-[26px] border border-line bg-surface p-5 shadow-sm sm:p-7">
          <h2 className="text-[15px] font-semibold text-ink">What your submission changed</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] leading-snug text-muted">
            {outcomeNotes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </section>
      )}
      <SetupPaymentLine cleared={paymentCleared} billingHref={ctx.can("billing.view") ? "/settings/billing" : null} />
      {(launch || launchFailed) && (
        <div id="setup-launch" className="scroll-mt-24" tabIndex={-1}>
          <LaunchReadinessPanel readiness={launch} permissions={LAUNCH_PERMISSIONS.filter((permission) => ctx.can(permission))} calendarNotice={calendarNotice ? { ok: calendarNotice.kind === "success", text: calendarNotice.message } : null} />
        </div>
      )}
      {showPartner && (
        <div id="setup-partner" className="scroll-mt-24" tabIndex={-1}>
          <GrowthPartnerNextSteps partner={growthPartner} readiness={launch} can={(permission) => ctx.can(permission)} scheduledWorkEnabled={schedulesOperatorEnabled()} paymentCleared={paymentCleared} />
        </div>
      )}
      <div id="setup-team" className="scroll-mt-24" tabIndex={-1}>
        <SetupCenter key={ctx.org.orgId} initial={snapshot} firstName={firstName(ctx.user.fullName) ?? "there"} timeZone={ctx.org.timezone} />
      </div>
    </>
  );
}
