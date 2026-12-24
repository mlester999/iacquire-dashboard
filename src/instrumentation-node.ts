export async function registerNode() {
  // Fail fast, before any connection or startup job, when development is pointed at a remote database without an explicit opt-in.
  const { assertSafeDevelopmentDatabase } = await import("@/server/env");
  assertSafeDevelopmentDatabase();

  // Serverless functions on Vercel freeze as soon as a request finishes. Opening database
  // transactions on cold boot — especially fire-and-forget maintenance walks — leaks pooler
  // connections and cancels mid-flight queries (SQLSTATE 57014 / EMAXCONNSESSION) on public
  // routes like `/login`. Setup maintenance runs on-demand and through the leased `setupEvidence`
  // job; only long-lived Node servers run boot-time reconciliation here.
  if (process.env.VERCEL === "1") return;

  // Runs that were streaming when the previous server process stopped can never finish; mark them
  // interrupted so the UI never shows a stale "in progress" state. This is one bounded statement
  // pair (~4 round trips), so it stays on the boot path where its guarantee is strongest.
  const { logSafeServerDiagnostic } = await import("@/server/diagnostics");
  try {
    const { reconcileOrphanedRuns } = await import("@/server/chat/service");
    await reconcileOrphanedRuns();
  } catch (error) {
    logSafeServerDiagnostic("run reconciliation skipped", error, "startup.reconcile_runs");
  }

  void reconcileSetupEvidence(logSafeServerDiagnostic);
}

async function reconcileSetupEvidence(logSafeServerDiagnostic: (message: string, error: unknown, stage: string) => void) {
  try {
    const { runSetupMaintenance } = await import("@/server/setup/startup");
    const result = await runSetupMaintenance();
    if (result.created || result.updated) {
      console.info(`[iacquire] setup checklists: ${result.created} created, ${result.updated} updated from recorded evidence`);
    }
  } catch (error) {
    logSafeServerDiagnostic("setup checklist startup skipped", error, "startup.setup_checklist");
  }
}
