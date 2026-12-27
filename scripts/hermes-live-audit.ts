/**
 * Hermes gateway GET audit for controlled acceptance. Resolving credentials records audit entries.
 *
 *   node --env-file=.env --conditions=react-server --import tsx scripts/hermes-live-audit.ts --live
 *   Append --client-partner-workspace=<approved-workspace-UUID> to select just one linked client Partner.
 *
 * It reads the gateway/profile mapping from the configured database, resolves each mapped profile's stored
 * credential, and issues only GET requests: /v1/capabilities, /v1/models, /v1/toolsets and /v1/tools (twice, through
 * the same verifier a health check and a run use). It never starts a run and does not change gateway, profile,
 * employee, configuration or inventory state. It is not strictly zero-write: resolving a credential appends a
 * `credential.resolved` audit-log row (one per mapped profile), and that audit row is the only write it makes. It
 * never prints a credential, API key, base URL path, profile identifier or organization name.
 *
 * This audit verifies Hermes runtime identity and tool safety only; it does not claim portal run readiness.
 * A controlled run also requires an applied portal configuration, successful/current health and inventory,
 * valid credentials, and (for internal employees) a current Super Admin acknowledgement. Those gates are
 * evaluated by the application's preflight and immediately before submission.
 *
 * A Hermes runtime profile passes this audit only when:
 *   - the gateway authenticates and returns the Hermes capabilities contract;
 *   - a client Growth Partner can run with all tools disabled per reply;
 *   - the intended profile identity is present in GET /v1/models;
 *   - no restricted or unreviewed tool is enabled;
 *   - verifyToolInventory accepts the live catalog: challenge echoed, explicit allowlist, exactly the five reviewed
 *     toolsets, the required reviewed tools, no MCP/plugin/Tool Search tool, and two stable reads.
 * The report shows whether the portal has an applied configuration and a recorded inventory digest, but does
 * not combine those values with runtime verification into a single readiness badge.
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { AGENT_ROLE_KEYS, AI_GROWTH_PARTNER_ROLE_KEY } from "../src/lib/agents";
import { withSystem } from "../src/server/db/index";
import { loadConnection } from "../src/server/workforce/service";
import { PORTAL_SAFE_TOOLSETS, unauthorizedToolsets } from "../src/server/workforce/tool-policies";
import {
  getCapabilities,
  HermesError,
  getProfileModels,
  getToolsets,
  restrictedToolsIn,
  supportsNoToolRuns,
  type HermesConnection,
} from "../src/server/integrations/hermes/client";
import { ToolInventoryError, verifyToolInventory } from "../src/server/integrations/hermes/inventory";

export function safeError(err: unknown) {
  // Connection and driver exceptions can include credentials, raw SQL or full URLs.
  if (err instanceof ToolInventoryError) return `Inventory verification failed (${err.detail.code}).`;
  if (err instanceof HermesError) return `Gateway check failed (${err.kind}).`;
  return "The audit check failed.";
}

export interface InventoryAudit {
  verified: boolean;
  /** `ToolInventoryFailureCode` when the verifier refused the catalog, "error" for anything else. */
  failureCode: string | null;
  failure: string | null;
  toolCount?: number;
  tools?: string[];
  digestPrefix?: string;
}

export interface HermesRuntimeAuditChecks {
  authenticated: boolean;
  capabilitiesContractVerified: boolean;
  supportsRuns: boolean;
  requiresNoToolRuns?: boolean;
  supportsNoToolRuns?: boolean;
  identityVerified: boolean;
  restrictedCount: number | null;
  unauthorizedToolsets: string[] | null;
  inventoryVerified: boolean;
}

/** Only describes live Hermes runtime verification; portal configuration and approval are separate gates. */
export function hermesRuntimeProfileVerified(checks: HermesRuntimeAuditChecks): boolean {
  return checks.authenticated
    && checks.capabilitiesContractVerified
    && checks.supportsRuns
    && (!checks.requiresNoToolRuns || checks.supportsNoToolRuns === true)
    && checks.identityVerified
    && checks.restrictedCount === 0
    && checks.unauthorizedToolsets !== null
    && checks.unauthorizedToolsets.length === 0
    && checks.inventoryVerified;
}

/** Runs the portal's own two-read inventory verification (GET only) and reports the failure code instead of throwing. */
export async function auditInventory(conn: HermesConnection): Promise<InventoryAudit> {
  try {
    const snapshot = await verifyToolInventory(conn, { stabilityReads: 2, purpose: "audit" });
    return {
      verified: true,
      failureCode: null,
      failure: null,
      toolCount: snapshot.toolCount,
      tools: snapshot.tools.map((tool) => tool.name),
      digestPrefix: snapshot.digest.slice(0, 12),
    };
  } catch (err) {
    if (err instanceof ToolInventoryError) return { verified: false, failureCode: err.detail.code, failure: err.message.slice(0, 400) };
    return { verified: false, failureCode: "error", failure: safeError(err) };
  }
}

async function auditProfile(conn: HermesConnection, label: Record<string, unknown>) {
  const requiresNoToolRuns = conn.orgKind === "client" && conn.roleKey === AI_GROWTH_PARTNER_ROLE_KEY;
  const result: Record<string, unknown> = {
    ...label,
    hasCloudflareAccess: Boolean(conn.accessClientId && conn.accessClientSecret),
    profileConfigured: Boolean(conn.profile),
  };
  try {
    const caps = await getCapabilities(conn);
    result.capabilities = {
      contract: caps.contract,
      authenticated: caps.authenticated,
      supportsRuns: caps.supportsRuns,
      supportsNoToolRuns: supportsNoToolRuns(caps),
      supportsEvents: caps.supportsEvents,
      supportsStatus: caps.supportsStatus,
      supportsStop: caps.supportsStop,
      supportsApproval: caps.supportsApproval,
      memoryWriteApi: caps.features.memory_write_api === true,
      adminConfigRw: caps.features.admin_config_rw === true,
    };
  } catch (err) {
    result.capabilitiesError = safeError(err);
    result.blocker = "Gateway authentication or capabilities discovery failed.";
    return result;
  }
  try {
    const models = await getProfileModels(conn);
    result.identityVerified = models.includes(conn.profile ?? "");
  } catch (err) {
    result.identityError = safeError(err);
  }
  try {
    const toolsets = await getToolsets(conn);
    const restricted = restrictedToolsIn(toolsets);
    const enabledToolsets = toolsets.filter((t) => t.enabled).map((t) => t.name).sort();
    const unauthorized = unauthorizedToolsets(enabledToolsets);
    result.toolsets = {
      count: toolsets.length,
      enabledCount: toolsets.filter((t) => t.enabled).length,
      enabledToolCount: toolsets.filter((t) => t.enabled).reduce((n, t) => n + t.tools.length, 0),
      enabledToolsets,
      portalSafeToolsets: PORTAL_SAFE_TOOLSETS,
      unauthorizedToolsets: unauthorized,
      restrictedCount: restricted.length,
      restricted,
    };
  } catch (err) {
    result.toolsetsError = safeError(err);
  }
  const inventory = await auditInventory(conn);
  result.completeInventoryVerified = inventory.verified;
  result.inventory = inventory;
  const caps = result.capabilities as Record<string, unknown>;
  const tools = result.toolsets as Record<string, unknown> | undefined;
  const restrictedCount = typeof tools?.restrictedCount === "number" ? tools.restrictedCount : null;
  const unauthorized = Array.isArray(tools?.unauthorizedToolsets)
    ? tools.unauthorizedToolsets as string[]
    : null;
  result.runtimeProfileVerified = hermesRuntimeProfileVerified({
    authenticated: caps.authenticated === true,
    capabilitiesContractVerified: caps.contract === "hermes.api_server.capabilities",
    supportsRuns: caps.supportsRuns === true,
    requiresNoToolRuns,
    supportsNoToolRuns: caps.supportsNoToolRuns === true,
    identityVerified: result.identityVerified === true,
    restrictedCount,
    unauthorizedToolsets: unauthorized,
    inventoryVerified: result.completeInventoryVerified === true,
  });
  result.blocker =
    caps.contract !== "hermes.api_server.capabilities" ? "Gateway did not verify the Hermes API capabilities contract."
      : caps.authenticated !== true ? "Gateway did not authenticate."
      : caps.supportsRuns !== true ? "Gateway does not advertise run submission."
      : requiresNoToolRuns && caps.supportsNoToolRuns !== true ? "Growth Partner chat requires run_tool_scope_no_tools to be true on the authenticated gateway."
      : result.identityVerified !== true ? "The intended profile identity was not verified."
        : restrictedCount === null ? "GET /v1/toolsets failed, so tool exposure is unknown."
          : unauthorized === null ? "GET /v1/toolsets failed, so tool exposure is unknown."
          : unauthorized.length > 0 ? `Enabled toolsets outside the portal allowlist: ${unauthorized.join(", ")}. Disable them in the Hermes profile.`
            : restrictedCount > 0 ? `${restrictedCount} restricted or unreviewed tools are enabled; disable them in the Hermes profile.`
              : result.completeInventoryVerified !== true ? `The complete tool inventory was not verified (${inventory.failureCode}): ${inventory.failure}`
                : null;
  return result;
}

export function auditScope(args: string[]) {
  if (!args.includes("--live")) return { scope: "offline" as const };
  const options = args.filter((arg) => arg !== "--live");
  if (options.length === 0 && args.length === 1) return { scope: "all-mapped-profiles" as const };
  if (options.length === 1 && args.length === 2) {
    if (options[0] === "--internal-agency-only") return { scope: "internal-agency" as const };
    const workspace = /^--client-partner-workspace=(.+)$/.exec(options[0]);
    if (workspace && z.string().uuid().safeParse(workspace[1]).success) {
      return { scope: "client-partner" as const, workspaceId: workspace[1] };
    }
  }
  throw new Error("Invalid or ambiguous audit scope. No profiles checked.");
}

export function auditPassed(mappedCount: number, results: readonly unknown[]) {
  return mappedCount > 0 && mappedCount === results.length &&
    results.every((profile) => (profile as { runtimeProfileVerified?: boolean } | null)?.runtimeProfileVerified === true);
}

/** Reject incomplete, unbound or shared agency mappings before resolving any credential. */
export async function auditClientPartner(workspaceId: string) {
  const id = z.string().uuid().parse(workspaceId);
  const conn = await withSystem(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `select a.id from agent_instances a
       join ai_growth_partners p on p.org_id = a.org_id and p.runtime_agent_instance_id = a.id
       join organizations o on o.id = p.org_id
       join hermes_gateways g on g.id = a.hermes_gateway_id
       where a.org_id = $1 and o.kind = 'client' and a.role_key = $2
         and a.hermes_profile like 'c-%' and a.credential_id is not null
         and g.status = 'connected' and g.gateway_type = 'multiplexed_profiles'
         and g.profile_creation_status = 'restricted_service_verified' and g.provisioner_isolation_verified_at is not null
         and rtrim(g.base_url,'/') = rtrim(a.hermes_base_url,'/')
         and not exists (
           select 1 from agent_instances other join organizations org on org.id = other.org_id
           where org.kind = 'agency' and (other.hermes_gateway_id = g.id
             or rtrim(other.hermes_base_url,'/') = rtrim(g.base_url,'/'))
         ) for share of a, p, g`,
      [id, AI_GROWTH_PARTNER_ROLE_KEY],
    );
    if (rows.length !== 1) return null;
    return loadConnection(db, rows[0].id);
  });
  if (!conn || conn.orgKind !== "client" || conn.roleKey !== AI_GROWTH_PARTNER_ROLE_KEY) {
    return { runtimeProfileVerified: false, blocker: "No single linked Partner with a verified client gateway and usable credential was available." };
  }
  const result = await auditProfile(conn, {});
  const capabilities = result.capabilities as Record<string, unknown> | undefined;
  return {
    runtimeProfileVerified: result.runtimeProfileVerified === true,
    ...(result.capabilitiesError ? { blocker: result.capabilitiesError } : {}),
    toolFreeReplies: capabilities?.supportsNoToolRuns === true,
    identityVerified: result.identityVerified === true,
    inventoryVerified: result.completeInventoryVerified === true,
  };
}

async function main() {
  const target = auditScope(process.argv.slice(2));
  if (target.scope === "offline") {
    console.log("No live checks requested. Gateway checks use GET only. Credential resolution writes audit entries.");
    console.log("To limit an approved audit to one client Partner, use --live --client-partner-workspace=<workspace-UUID>.");
    return;
  }
  if (target.scope === "client-partner") {
    const result = await auditClientPartner(target.workspaceId);
    console.log(JSON.stringify({ checkedAt: new Date().toISOString(), scope: target.scope, ...result, runStarted: false }, null, 2));
    if (!result.runtimeProfileVerified) process.exitCode = 1;
    return;
  }
  const internalAgencyOnly = target.scope === "internal-agency";
  const rows = await withSystem(async (db) => {
    const gateways = await db.query<{ id: string; base_url: string; gateway_type: string; status: string; profile_creation_status: string }>(
      "select id, base_url, gateway_type, status, profile_creation_status from hermes_gateways order by created_at",
    );
    const agents = await db.query<{
      id: string; role_key: string; status: string; has_profile: boolean; has_credential: boolean; kind: string;
      has_applied_config: boolean; has_inventory_digest: boolean;
    }>(
      `select a.id, a.role_key, a.status, (a.hermes_profile is not null) as has_profile,
              (a.credential_id is not null) as has_credential, o.kind,
              (a.active_config_version_id is not null) as has_applied_config,
              (a.tool_inventory_digest is not null) as has_inventory_digest
       from agent_instances a join organizations o on o.id = a.org_id
       where (a.hermes_profile is not null or a.credential_id is not null)
         and ($1::boolean = false or (o.kind = 'agency' and a.role_key = any($2::text[])))
       order by o.kind, a.role_key`,
      [internalAgencyOnly, AGENT_ROLE_KEYS],
    );
    return { gateways: gateways.rows, agents: agents.rows };
  });

  const report: Record<string, unknown> = {
    checkedAt: new Date().toISOString(),
    scope: internalAgencyOnly ? "internal-agency" : "all-mapped-profiles",
    gatewayCount: rows.gateways.length,
    mappedEmployeeCount: rows.agents.length,
    gateways: rows.gateways.map((g) => ({
      host: (() => { try { return new URL(g.base_url).host; } catch { return "invalid-url"; } })(),
      gatewayType: g.gateway_type,
      status: g.status,
      profileCreation: g.profile_creation_status,
    })),
    profiles: [] as unknown[],
  };
  const profiles: unknown[] = [];
  for (const agent of rows.agents) {
    if (!agent.has_profile || !agent.has_credential) {
      profiles.push({ kind: agent.kind, role: agent.role_key, blocker: "Incomplete profile or credential mapping." });
      continue;
    }
    let conn: HermesConnection | null = null;
    try {
      conn = await withSystem((db) => loadConnection(db, agent.id));
    } catch (err) {
      profiles.push({ kind: agent.kind, role: agent.role_key, blocker: `Credential resolution failed: ${safeError(err)}` });
      continue;
    }
    if (!conn) {
      profiles.push({ kind: agent.kind, role: agent.role_key, blocker: "No usable credential was resolved." });
      continue;
    }
    profiles.push(await auditProfile(conn, {
      kind: agent.kind,
      role: agent.role_key,
      status: agent.status,
      hasAppliedConfig: agent.has_applied_config,
      hasRecordedInventoryDigest: agent.has_inventory_digest,
    }));
  }
  report.profiles = profiles;
  report.runtimeVerifiedProfiles = profiles.filter((p) => (p as Record<string, unknown>).runtimeProfileVerified === true).length;
  report.liveRunGate = "This audit never starts a run and does not claim application readiness. It verifies Hermes authentication, identity, tool policy and the live catalog only. The portal separately requires an applied configuration, current health/inventory, current internal identity and Super Admin acknowledgement before a run.";
  console.log(JSON.stringify(report, null, 2));
  const blocked = profiles.filter((p) => (p as Record<string, unknown>).runtimeProfileVerified !== true);
  if (!auditPassed(rows.agents.length, profiles)) {
    process.exitCode = 1;
    console.log(blocked.length ? `\n${blocked.length} mapped profile(s) did not pass Hermes runtime verification. No run was started.`
      : "\nNo complete set of mapped profiles was verified. No run was started.");
  } else {
    console.log("\nAll mapped profiles passed Hermes runtime verification. Portal readiness and controlled-run approval are separate; no run was started.");
  }
}

// Only run when executed directly, so tests can import the helpers above without contacting a database.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.log("Hermes live audit failed:", safeError(err));
    process.exit(1);
  });
}
