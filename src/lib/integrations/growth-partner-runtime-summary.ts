export function growthPartnerRuntimeSummary(online: number, saved: number, paused = false) {
  if (paused) {
    return {
      value: "Paused",
      status: "paused" as const,
      detail: "New work is paused for this workspace.",
      body: "Your AI Growth Partner is paused. A workspace manager can review the settings before resuming work.",
    };
  }
  if (online > 0) {
    return {
      value: "Ready",
      status: "connected" as const,
      detail: "One dedicated runtime passed its latest readiness check.",
      body: "Your AI Growth Partner uses one dedicated runtime profile in this private workspace.",
    };
  }
  if (saved > 0) {
    return {
      value: "Needs attention",
      status: "degraded" as const,
      detail: "A saved runtime profile needs its latest readiness checks to pass.",
      body: "Your AI Growth Partner has one saved runtime profile, but its latest readiness checks need attention.",
    };
  }
  return {
    value: "Not set up",
    status: "not_configured" as const,
    detail: "Setup creates one private runtime for your AI Growth Partner.",
    body: "A dedicated AI Growth Partner runtime will appear here after setup.",
  };
}
