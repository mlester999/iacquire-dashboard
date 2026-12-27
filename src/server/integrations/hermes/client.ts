import "server-only";
import { validateIntegrationEndpoint } from "@/server/integrations/safety";
import { readSystem, withSystem, type Queryable } from "@/server/db";
import { AGENCY_HERMES_PROFILE_IDS, canChat, type AgentStatus } from "@/lib/agents";
import { internalAcknowledgementIsCurrent, internalIdentityIsCurrent } from "@/lib/workforce-readiness";
import { toolInventoryReady } from "@/lib/hermes-tool-inventory";
import { loadHermesAccessCredentials } from "@/server/integrations/hermes/gateways";
import { secretFingerprint } from "@/server/security/crypto";
import type { WorkforceRoleKey } from "@/lib/agents";

/**
 * Typed adapter for the Hermes Agent API server (gateway `api_server` platform).
 *
 * Only endpoints present in the Hermes source (gateway/platforms/api_server.py, api_server_runs.py)
 * are used:
 *   GET  /v1/capabilities            authenticated feature discovery
 *   GET  /v1/toolsets                toolsets enabled for the api_server platform
 *   POST /v1/runs                    start a run (Idempotency-Key supported)
 *   GET  /v1/runs/{id}               run status
 *   GET  /v1/runs/{id}/events        SSE lifecycle stream
 *   POST /v1/runs/{id}/stop          interrupt a run
 *   POST /v1/runs/{id}/approval      resolve a pending approval: { choice, request_id? }
 * With a multiplexed gateway every profile is served under /p/<profile>/ and must be called with
 * that profile's own API_SERVER_KEY. Keys never leave the server.
 */

export interface HermesConnection {
  baseUrl: string;
  profile: string | null;
  apiKey: string;
  /** Local row identity used to reject stale Partner runs. Never transmitted to Hermes. */
  credentialId?: string;
  /** Optional Cloudflare Access service token. Profile API keys remain separate. */
  accessClientId?: string;
  accessClientSecret?: string;
  /**
   * Digest of the last inventory attestation persisted for this employee. A run is refused when it is
   * missing, or when the gateway's effective inventory no longer matches it, so an unexpected profile,
   * plugin or MCP change can never be used silently and a never-health-checked employee cannot run.
   */
  expectedToolInventoryDigest?: string | null;
  /**
   * The employee's role and the kind of workspace it belongs to, read from the database row (never from the request). Present for portal-held connections; when the role tool policy
   * is enforced (WORKFORCE_ROLE_TOOL_ENFORCEMENT=enforce) a CLIENT employee's profile must expose exactly the tools its role may use, not the shared set.
   */
  roleKey?: WorkforceRoleKey | null;
  orgKind?: "agency" | "client" | null;
  /**
   * Whether this CLIENT employee's profile carries the reviewed business tools (the MCP tool list of its role), read by loadConnection in the same transaction as the workspace switch.
   * Absent or null means the tier is off for this workspace (the deployment flag or the workspace switch), and then any MCP tool in the profile stays unsafe, exactly as before the tier existed.
   * `proposals` says the role's change-proposal tools are part of the reviewed list too (the deployment's proposals flag and the workspace's proposals switch are both on).
   */
  clientBusinessTools?: { proposals: boolean } | null;
}

export type HermesErrorKind = "unreachable" | "auth_failed" | "not_found" | "rate_limited" | "bad_response" | "timeout" | "upstream";

export class HermesError extends Error {
  constructor(
    readonly kind: HermesErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface HermesCapabilityEndpoint {
  method: string;
  path: string;
}

export interface HermesCapabilities {
  contract: string | null;
  authenticated: boolean;
  model: string | null;
  features: Record<string, unknown>;
  /** Capability name -> documented method/path pairs. Unknown shapes are ignored. */
  endpoints: Record<string, HermesCapabilityEndpoint>;
  supportsRuns: boolean;
  supportsEvents: boolean;
  supportsStatus: boolean;
  supportsStop: boolean;
  supportsApproval: boolean;
}

function parseCapabilityEndpoint(raw: unknown): HermesCapabilityEndpoint | null {
  let method: unknown;
  let path: unknown;

  if (Array.isArray(raw)) {
    if (raw.length !== 2) return null;
    [method, path] = raw;
  } else if (raw && typeof raw === "object") {
    const endpoint = raw as Record<string, unknown>;
    if (Object.keys(endpoint).length !== 2 || !Object.hasOwn(endpoint, "method") || !Object.hasOwn(endpoint, "path")) return null;
    method = endpoint.method;
    path = endpoint.path;
  } else {
    return null;
  }

  if (typeof method !== "string" || typeof path !== "string" || !/^[A-Z]+$/.test(method) || !path.startsWith("/")) return null;
  return { method, path };
}

export interface StartRunInput {
  input: string;
  instructions?: string;
  sessionId?: string;
  conversationHistory?: Array<{ role: "user" | "assistant"; content: string }>;
  idempotencyKey: string;
  /** Stable long-term memory scope (X-Hermes-Session-Key). */
  memoryScope?: string;
}

export type HermesEvent =
  | { type: "delta"; text: string }
  | { type: "interim"; text: string }
  | { type: "tool_started"; tool: string; callId?: string }
  | { type: "tool_completed"; tool: string; callId?: string; durationMs?: number; error: boolean }
  | { type: "approval_request"; approvalId?: string; tool?: string; summary?: string }
  | { type: "completed"; output: string | null; usage: TokenUsage | null }
  | { type: "failed"; error: string; partialOutput?: string | null; usage: TokenUsage | null }
  | { type: "cancelled" }
  | { type: "interrupted"; error: string }
  | { type: "other"; name: string };

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

function endpoint(conn: HermesConnection, path: string): string {
  // Apply the same deployment-owned host policy to every legacy/chat adapter call too.
  const base = validateIntegrationEndpoint(conn.baseUrl, ["hermes-api.iacquire.online"]);
  const prefix = conn.profile ? `/p/${encodeURIComponent(conn.profile)}` : "";
  return `${base}${prefix}${path}`;
}

function headers(conn: HermesConnection, extra?: Record<string, string>): Record<string, string> {
  if (Boolean(conn.accessClientId) !== Boolean(conn.accessClientSecret)) {
    throw new HermesError("bad_response", "Cloudflare Access credentials are incomplete.");
  }
  return {
    Authorization: `Bearer ${conn.apiKey}`,
    Accept: "application/json",
    ...(conn.accessClientId && conn.accessClientSecret
      ? { "CF-Access-Client-Id": conn.accessClientId, "CF-Access-Client-Secret": conn.accessClientSecret }
      : {}),
    ...extra,
  };
}

async function request(conn: HermesConnection, path: string, init: RequestInit & { timeoutMs?: number }): Promise<Response> {
  const { timeoutMs = 15000, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(endpoint(conn, path), {
      ...rest,
      redirect: "error",
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") throw new HermesError("timeout", "Hermes did not respond in time.");
    throw new HermesError("unreachable", "Hermes could not be reached.");
  }
  if (res.status === 401 || res.status === 403) throw new HermesError("auth_failed", "Hermes rejected the credential.", res.status);
  if (res.status === 404) throw new HermesError("not_found", "Hermes profile route was not found.", res.status);
  if (res.status === 429) throw new HermesError("rate_limited", "Hermes is at its concurrent-run limit.", res.status);
  if (res.status >= 500) throw new HermesError("upstream", `Hermes returned ${res.status}.`, res.status);
  return res;
}

export async function getCapabilities(conn: HermesConnection, timeoutMs = 8000): Promise<HermesCapabilities> {
  const res = await request(conn, "/v1/capabilities", { method: "GET", headers: headers(conn), timeoutMs });
  if (!res.ok) throw new HermesError("bad_response", `Unexpected capabilities status ${res.status}.`, res.status);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new HermesError("bad_response", "Capabilities response was not JSON.");
  }
  const obj = (body ?? {}) as { object?:unknown; auth?:{required?:unknown;type?:unknown}; model?: unknown; features?: Record<string, unknown>; endpoints?: unknown };
  const features = obj.features && typeof obj.features === "object" ? obj.features : {};
  const endpoints: Record<string, HermesCapabilityEndpoint> = {};
  if (obj.endpoints && typeof obj.endpoints === "object") {
    for (const [name, raw] of Object.entries(obj.endpoints as Record<string, unknown>)) {
      const endpoint = parseCapabilityEndpoint(raw);
      if (endpoint) endpoints[name] = endpoint;
    }
  }
  return {
    contract: typeof obj.object === "string" ? obj.object : null,
    authenticated: obj.auth?.required === true && obj.auth?.type === "bearer",
    model: typeof obj.model === "string" ? obj.model : null,
    features,
    endpoints,
    supportsRuns: features.run_submission === true,
    supportsEvents: features.run_events_sse === true,
    supportsStatus: features.run_status === true,
    supportsStop: features.run_stop === true,
    supportsApproval: features.run_approval_response === true,
  };
}

/** Official profile discovery surface; custom aliases cannot prove profile identity. */
export async function getProfileModels(conn:HermesConnection):Promise<string[]> {
  const res=await request(conn,"/v1/models",{method:"GET",headers:headers(conn),timeoutMs:8000});
  if(!res.ok) throw new HermesError("bad_response","The gateway could not verify its profile identity.");
  const json:unknown=await res.json().catch(()=>null);
  if(!json || typeof json!=="object" || !Array.isArray((json as {data?:unknown}).data)) throw new HermesError("bad_response","The gateway profile identity response is unsupported.");
  // Aliases are advertised alongside the primary model. An alias equal to the expected profile
  // cannot prove which profile actually served this route, so only primary Hermes identities count.
  return ((json as {data:unknown[]}).data).flatMap(row=>{
    if(!row || typeof row!=="object")return [];
    const model=row as Record<string,unknown>;
    return typeof model.id==="string" && model.owned_by==="hermes" && model.parent===null && model.root===model.id ? [model.id] : [];
  });
}

export interface HermesToolset {
  name: string;
  enabled: boolean;
  tools: string[];
}

/** GET /v1/toolsets — toolsets resolved for the api_server platform (read-only). */
export async function getToolsets(conn: HermesConnection, timeoutMs = 8000): Promise<HermesToolset[]> {
  const res = await request(conn, "/v1/toolsets", { method: "GET", headers: headers(conn), timeoutMs });
  if (!res.ok) throw new HermesError("bad_response", `Unexpected toolsets status ${res.status}.`, res.status);
  const body = (await res.json().catch(() => null)) as unknown;
  const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : null;
  if (!list?.length) throw new HermesError("bad_response", "Toolsets response did not contain a verifiable inventory.");
  return list.map((entry) => {
    if(!entry || typeof entry!=="object")throw new HermesError("bad_response","Toolset permissions could not be verified.");
    const t=entry as Record<string,unknown>;
    if(typeof t.name!=="string" || !t.name.trim() || typeof t.enabled!=="boolean" || !Array.isArray(t.tools) || t.tools.some(x=>typeof x!=="string" || !x.trim()))throw new HermesError("bad_response","Toolset permissions could not be verified.");
    if(t.enabled && !t.tools.length)throw new HermesError("bad_response","An enabled toolset did not report its concrete permissions.");
    return {name:t.name,enabled:t.enabled,tools:t.tools as string[]};
  });
}

/**
 * Tools a client-facing employee must never expose: host shell/file/code access, desktop and
 * browser automation, scheduling, delegation, self-installation and skill rewriting.
 */
const RESTRICTED_TOOL = /^(terminal|process|process_manage|execute_code|write_file|patch|read_file|search_files|computer_use|cronjob_manage|cronjob|manage_connections|manage_catalog|delegate_task|skill_manage|start_chat|setup_choose)$|^(browser_|kanban_|discord|feishu_)/;
export const REVIEWED_CLIENT_TOOLS = new Set(["web_search","web_extract","memory","session_search","todo_list","clarify","vision_analyze","video_analyze","x_search","text_to_speech"]);

export function restrictedToolsIn(toolsets: HermesToolset[]): string[] {
  const found = new Set<string>();
  for (const ts of toolsets) {
    if (!ts.enabled) continue;
    for (const tool of ts.tools) if (RESTRICTED_TOOL.test(tool) || !REVIEWED_CLIENT_TOOLS.has(tool)) found.add(tool);
  }
  return [...found].sort();
}

/**
 * A complete runtime tool catalog entry from `GET /v1/tools?platform=api_server`
 * (Hermes upstream PR #92729 / issue #92711). Provenance is what lets the portal distinguish
 * an explicitly allowlisted tool from one injected by a plugin, a release backfill, a default
 * MCP server or a runtime provider.
 */
export interface HermesToolCatalogEntry {
  name: string;
  provenance: {
    source: "configurable" | "recently_shipped" | "default_injected" | "mcp" | "unresolved";
    toolset: string | null;
    requestedToolsets: string[];
    sourceServer: string | null;
    addedBelowExplicitConfig: boolean;
  };
  available: boolean | null;
}

export interface HermesToolCatalog {
  platform: string;
  /** The catalog contract the gateway says it implements. */
  contract: string | null;
  /** The gateway certified that every enabled runtime tool was enumerated. */
  complete: boolean;
  incompleteReason: string | null;
  explicitConfigPresent: boolean;
  enabledToolsets: string[];
  tools: HermesToolCatalogEntry[];
  /** The request challenge echoed by the native contract. */
  challenge: string | null;
  /** Freshness is accepted only when the gateway echoes this request's challenge. */
  responseBinding: "challenge_bound_authenticated_catalog";
  generatedAt: string | null;
  expiresAt: string | null;
  attestation: { algorithm: string; signature: string; keyId: string | null } | null;
}

const TOOL_CATALOG_SOURCES = new Set(["configurable", "recently_shipped", "default_injected", "mcp", "unresolved"]);
const TOOL_NAME = /^[a-z][a-z0-9_]{0,79}$/;

/**
 * GET /v1/tools?platform=api_server — the complete model-callable catalog, including MCP and
 * plugin tools, before Tool Search replaces them with its bridge. The endpoint is not present in
 * older unpatched gateways return 404, so absence is reported as a concrete contract problem
 * rather than being mistaken for an empty inventory. No run is started by this call.
 */
export async function getToolCatalog(
  conn: HermesConnection,
  challenge?: string,
  timeoutMs = 12000,
): Promise<HermesToolCatalog> {
  // Bind each read to a unique nonce and tell intermediaries not to cache the profile snapshot.
  const catalogPath = "/v1/tools?platform=api_server" + (challenge ? `&inventory_challenge=${encodeURIComponent(challenge)}` : "");
  const res = await request(conn, catalogPath, {
    method: "GET",
    headers: headers(conn, challenge ? {
      "X-Hermes-Inventory-Challenge": challenge,
      "Cache-Control": "no-cache, no-store, max-age=0",
      Pragma: "no-cache",
    } : { "Cache-Control": "no-cache, no-store, max-age=0", Pragma: "no-cache" }),
    timeoutMs,
  });
  if (res.status === 404 || res.status === 405) {
    throw new HermesError("not_found", "The gateway does not expose GET /v1/tools, so its complete runtime tool catalog cannot be read.", res.status);
  }
  if (!res.ok) throw new HermesError("bad_response", `Unexpected tool catalog status ${res.status}.`, res.status);
  const body = (await res.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HermesError("bad_response", "The tool catalog response was not an object.");
  }
  const raw = body as Record<string, unknown>;
  if (raw.object !== "list" || raw.platform !== "api_server" || typeof raw.explicit_config_present !== "boolean" || !Array.isArray(raw.enabled_toolsets) || !Array.isArray(raw.data)) {
    throw new HermesError("bad_response", "The tool catalog response did not match the supported contract.");
  }
  const enabledToolsets = raw.enabled_toolsets.map((name) => {
    if (typeof name !== "string" || !name.trim() || name.length > 80) throw new HermesError("bad_response", "The tool catalog contained an invalid enabled toolset.");
    return name;
  });
  if (new Set(enabledToolsets).size !== enabledToolsets.length) throw new HermesError("bad_response", "The tool catalog repeated an enabled toolset.");
  const seen = new Set<string>();
  const tools = raw.data.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new HermesError("bad_response", "The tool catalog contained an invalid entry.");
    const row = entry as Record<string, unknown>;
    const fn = row.function && typeof row.function === "object" && !Array.isArray(row.function) ? (row.function as Record<string, unknown>) : row;
    const name = typeof fn.name === "string" ? fn.name : null;
    if (!name || !TOOL_NAME.test(name) || seen.has(name)) throw new HermesError("bad_response", "The tool catalog contained an invalid or duplicate tool name.");
    seen.add(name);
    // Every real gateway row carries its tool schema; a row without one was not produced by the catalog resolver.
    if (!fn.parameters || typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) {
      throw new HermesError("bad_response", "A tool catalog entry did not include its parameters schema.");
    }
    const p = row.provenance && typeof row.provenance === "object" && !Array.isArray(row.provenance) ? (row.provenance as Record<string, unknown>) : null;
    if (!p || typeof p.source !== "string" || !TOOL_CATALOG_SOURCES.has(p.source) || !(p.toolset === null || typeof p.toolset === "string") || !Array.isArray(p.requested_toolsets) || p.requested_toolsets.some((t) => typeof t !== "string") || !(p.source_server === null || typeof p.source_server === "string") || typeof p.added_below_explicit_config !== "boolean") {
      throw new HermesError("bad_response", "A tool catalog entry did not include complete provenance.");
    }
    return {
      name,
      provenance: {
        source: p.source as HermesToolCatalogEntry["provenance"]["source"],
        toolset: p.toolset as string | null,
        requestedToolsets: p.requested_toolsets as string[],
        sourceServer: p.source_server as string | null,
        addedBelowExplicitConfig: p.added_below_explicit_config,
      },
      available: typeof row.available === "boolean" ? row.available : null,
    };
  });
  const attestation = raw.attestation && typeof raw.attestation === "object" && !Array.isArray(raw.attestation) ? (raw.attestation as Record<string, unknown>) : null;
  if (attestation && (typeof attestation.algorithm !== "string" || typeof attestation.signature !== "string")) {
    throw new HermesError("bad_response", "The tool catalog attestation was malformed.");
  }
  return {
    platform: raw.platform,
    contract: typeof raw.contract === "string" ? raw.contract : null,
    // Fail closed if the gateway does not explicitly certify completeness.
    complete: raw.complete === true,
    incompleteReason: typeof raw.incomplete_reason === "string" ? raw.incomplete_reason : null,
    explicitConfigPresent: raw.explicit_config_present,
    enabledToolsets,
    tools,
    challenge: typeof raw.challenge === "string" ? raw.challenge : null,
    responseBinding: "challenge_bound_authenticated_catalog",
    generatedAt: typeof raw.generated_at === "string" ? raw.generated_at : null,
    expiresAt: typeof raw.expires_at === "string" ? raw.expires_at : null,
    attestation: attestation
      ? { algorithm: String(attestation.algorithm), signature: String(attestation.signature), keyId: typeof attestation.key_id === "string" ? attestation.key_id : null }
      : null,
  };
}

/**
 * Low-level adapter call. Application code must not call it directly: `startAgentRun` is the one entry point
 * that checks the employee's readiness (and the agency gate) before the live inventory check below.
 */
export async function startRun(
  conn: HermesConnection,
  input: StartRunInput,
  options: { beforeSubmit?: () => Promise<void>; toolScope?: "no_tools" } = {},
): Promise<{ runId: string }> {
  if (options.toolScope !== undefined && options.toolScope !== "no_tools") {
    throw new AgentRunNotReadyError("tool_scope_unavailable", "This run has an unsupported tool scope and cannot start.");
  }
  if (options.toolScope === "no_tools") {
    if (input.sessionId || input.memoryScope) {
      throw new AgentRunNotReadyError("tool_scope_unavailable", "An isolated run cannot attach to a Hermes conversation or persistent runtime memory.");
    }
    await assertNoToolRunScopeAvailable(conn);
  }
  // This gate is intentionally inside the adapter, not only in the caller: no code path can create
  // a live run without a fresh, complete and stable runtime inventory that matches the reviewed
  // allowlist and a digest recorded by a previous health check (`purpose: "run"` refuses a connection
  // that has none). The import is lazy so this module and the inventory verifier do not form an
  // evaluation cycle.
  const { verifyToolInventory } = await import("./inventory");
  await verifyToolInventory(conn, { stabilityReads: 2, expectedDigest: conn.expectedToolInventoryDigest, purpose: "run" });
  // Re-read application-side gates after live inventory verification and immediately before
  // Hermes submission. Configuration, identity or inventory state can change during that check.
  await options.beforeSubmit?.();
  const body: Record<string, unknown> = { input: input.input };
  if (input.instructions) body.instructions = input.instructions;
  if (input.sessionId) body.session_id = input.sessionId;
  if (input.conversationHistory?.length) body.conversation_history = input.conversationHistory;
  if (options.toolScope === "no_tools") body.iacquire_tool_scope = "no_tools";
  const extra: Record<string, string> = { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey };
  if (input.memoryScope) extra["X-Hermes-Session-Key"] = input.memoryScope.slice(0, 256);
  if (options.toolScope === "no_tools") extra["X-IAcquire-Tool-Scope"] = "no_tools";
  const res = await request(conn, "/v1/runs", { method: "POST", headers: headers(conn, extra), body: JSON.stringify(body), timeoutMs: 20000 });
  if (res.status === 409) {
    if (options.toolScope === "no_tools") {
      // A rolling upgrade may route this POST to a different executor than the capability probe.
      const refusal = await res.json().catch(() => null) as { error?: { code?: unknown } } | null;
      const code = refusal?.error?.code;
      if (code === "run_tool_scope_unavailable" || code === "run_tool_scope_route_unsupported") {
        throw new AgentRunNotReadyError("tool_scope_unavailable", "The gateway declined the isolated run.", "unsupported");
      }
    }
    throw new HermesError("bad_response", "Hermes reported an idempotency conflict.", 409);
  }
  if (!res.ok) throw new HermesError("bad_response", `Unexpected run status ${res.status}.`, res.status);
  const json = (await res.json().catch(() => null)) as { run_id?: unknown } | null;
  if (!json || typeof json.run_id !== "string" || !json.run_id) throw new HermesError("bad_response", "Hermes did not return a run id.");
  return { runId: json.run_id };
}

/**
 * The internal profile identity and acknowledgement gate, followed by the complete-inventory gate: an existing internal profile whose exact
 * identity and authenticated API contract were verified, and which its Super Admin explicitly
 * acknowledged. Client profiles can never use this path.
 */
async function startAcknowledgedInternalAgencyRun(
  agentId: string,
  conn: HermesConnection,
  input: StartRunInput,
  beforeSubmit: () => Promise<void>,
  options: { toolScope?: "no_tools" } = {},
): Promise<{ runId: string }> {
  const { profile, currentAccess } = await withSystem(async (db) => {
    const { rows } = await db.query<{
      org_kind: string; role_key: keyof typeof AGENCY_HERMES_PROFILE_IDS; enabled: boolean;
      active_config_version_id: string | null; config_applied_at: Date | null; tool_inventory_digest: string | null;
      hermes_profile: string | null; hermes_base_url: string | null; hermes_gateway_id: string | null; gateway_base_url: string | null;
      gateway_access_credential_id: string | null;
      checked_profile: string | null; check_status: string | null; identity_verified: boolean | null; api_contract_verified: boolean | null;
      tool_permissions_status: string | null; check_gateway_id: string | null; checked_at: Date | null;
      acknowledged_profile: string | null; acknowledged_policy_id: string | null; expected_policy_id: string | null; acknowledged_at: Date | null;
      acknowledged_config_version_id: string | null; acknowledged_inventory_digest: string | null;
      agent_policy_override_id: string | null;
      credential_fingerprint: string | null; credential_revoked_at: Date | null;
      credential_reference_id: string | null; credential_reference_revoked_at: Date | null;
    }>(
      `select o.kind as org_kind,a.role_key,a.enabled,a.active_config_version_id,v.applied_at as config_applied_at,a.tool_inventory_digest,
         a.hermes_profile,a.hermes_gateway_id,
         a.hermes_base_url,g.base_url as gateway_base_url,g.access_credential_id as gateway_access_credential_id,
         c.profile_id as checked_profile,c.status as check_status,c.identity_verified,c.api_contract_verified,c.tool_permissions_status,
         c.gateway_id as check_gateway_id,c.checked_at,
         ack.verified_profile as acknowledged_profile,ack.policy_id as acknowledged_policy_id,p.id as expected_policy_id,ack.acknowledged_at,
         ack_history.policy_snapshot->>'activeConfigVersionId' as acknowledged_config_version_id,
         ack_history.policy_snapshot->>'inventoryDigest' as acknowledged_inventory_digest,
         agent_policy.id as agent_policy_override_id,cred.fingerprint as credential_fingerprint,cred.revoked_at as credential_revoked_at,
         cred.credential_reference_id,cred_ref.revoked_at as credential_reference_revoked_at
       from agent_instances a join organizations o on o.id=a.org_id
       left join agent_config_versions v on v.id=a.active_config_version_id
       left join hermes_gateways g on g.id=a.hermes_gateway_id
       left join agency_hermes_profile_checks c on c.agent_instance_id=a.id and c.org_id=a.org_id
       left join hermes_tool_policy_acknowledgements ack on ack.agent_id=a.id
       left join hermes_tool_policies p on p.id=ack.policy_id and p.scope_kind='internal_agency' and p.name='Full Hermes Capabilities'
       left join hermes_tool_policies agent_policy on agent_policy.scope_kind='agent' and agent_policy.agent_id=a.id
       left join lateral (
         select h.policy_snapshot from hermes_tool_policy_history h
         where h.agent_id=a.id and h.action='full_capabilities_acknowledged'
         order by h.occurred_at desc,h.id desc limit 1
       ) ack_history on true
       left join integration_credentials cred on cred.id=a.credential_id and cred.org_id=a.org_id and cred.provider='hermes'
       left join credential_references cred_ref on cred_ref.id=cred.credential_reference_id
       where a.id=$1 and (ack.policy_id is null or p.id is not null)`,
      [agentId],
    );
    const profile = rows[0] ?? null;
    const currentAccess = profile ? await loadHermesAccessCredentials(db, profile.hermes_gateway_id) : null;
    return { profile, currentAccess };
  });
  const expected = profile ? AGENCY_HERMES_PROFILE_IDS[profile.role_key] : null;
  const credentialIsCurrent = Boolean(profile
    && profile.credential_fingerprint
    && profile.credential_revoked_at === null
    && profile.credential_reference_id
    && profile.credential_reference_revoked_at === null
    && profile.credential_fingerprint === secretFingerprint(conn.apiKey));
  const accessIsCurrent = profile?.gateway_access_credential_id
    ? Boolean(currentAccess && conn.accessClientId === currentAccess.accessClientId && conn.accessClientSecret === currentAccess.accessClientSecret)
    : !currentAccess && !conn.accessClientId && !conn.accessClientSecret;
  const identityEvidence = profile ? {
    expectedProfile: expected,
    savedProfile: profile.hermes_profile,
    savedGatewayId: profile.hermes_gateway_id,
    checkedProfile: profile.checked_profile,
    checkedGatewayId: profile.check_gateway_id,
    checkStatus: profile.check_status,
    identityVerified: profile.identity_verified,
    apiContractVerified: profile.api_contract_verified,
    toolPermissionsStatus: profile.tool_permissions_status,
    checkedAt: profile.checked_at,
    configAppliedAt: profile.config_applied_at,
  } : null;
  const identityCurrent = Boolean(identityEvidence && internalIdentityIsCurrent(identityEvidence));
  const acknowledgementCurrent = Boolean(profile && identityEvidence && internalAcknowledgementIsCurrent({
    ...identityEvidence,
    acknowledgedAt: profile.acknowledged_at,
    acknowledgedProfile: profile.acknowledged_profile,
    acknowledgedPolicyId: profile.acknowledged_policy_id,
    expectedPolicyId: profile.expected_policy_id,
    activeConfigVersionId: profile.active_config_version_id,
    acknowledgedConfigVersionId: profile.acknowledged_config_version_id,
    inventoryDigest: profile.tool_inventory_digest,
    acknowledgedInventoryDigest: profile.acknowledged_inventory_digest,
    credentialReady: credentialIsCurrent,
    hasAgentPolicyOverride: Boolean(profile.agent_policy_override_id),
  }));
  if (!profile || profile.org_kind !== "agency" || !profile.enabled || !expected
      || profile.hermes_profile !== expected || conn.profile !== expected
      || !identityCurrent || !acknowledgementCurrent
      || profile.hermes_base_url !== profile.gateway_base_url || conn.baseUrl !== profile.gateway_base_url
      || !credentialIsCurrent || !accessIsCurrent || profile.agent_policy_override_id) {
    throw new HermesError("bad_response", "This internal profile needs a current identity check and Super Admin full-capabilities acknowledgement before it can run.");
  }

  const capabilities = await getCapabilities(conn);
  const identities = await getProfileModels(conn);
  if (capabilities.contract !== "hermes.api_server.capabilities" || !capabilities.authenticated
      || !capabilities.supportsRuns || !capabilities.supportsEvents || !identities.includes(expected)) {
    throw new HermesError("bad_response", "The authenticated Hermes API no longer verifies this internal profile.");
  }
  return startRun(conn, input, { beforeSubmit, ...options });
}

export type AgentRunBlockReason =
  | "disabled"
  | "not_ready"
  | "not_configured"
  | "inventory_not_recorded"
  | "inventory_expired"
  | "identity_unverified"
  | "acknowledgement_required"
  | "credential_unavailable"
  | "configuration_sync_required"
  | "permission_mismatch"
  | "tool_scope_unavailable"
  | "readiness_unknown";

/** The employee has not passed the checks that unlock live runs. The message is safe to show to workspace users. */
export class AgentRunNotReadyError extends HermesError {
  constructor(readonly reason: AgentRunBlockReason, message: string, readonly scopeCheck?: "unverified" | "unsupported") {
    super("bad_response", message);
    this.name = "AgentRunNotReadyError";
  }
}

/** Health checks and dispatch must require the same explicit guarantee. */
export function supportsNoToolRuns(capabilities: HermesCapabilities): boolean {
  return capabilities.authenticated && capabilities.supportsRuns && capabilities.features.run_tool_scope_no_tools === true;
}

/** Research checks before collecting sources. Every isolated run checks again at dispatch. */
export async function assertNoToolRunScopeAvailable(conn: HermesConnection): Promise<void> {
  let capabilities: HermesCapabilities;
  try {
    capabilities = await getCapabilities(conn);
  } catch {
    throw new AgentRunNotReadyError(
      "tool_scope_unavailable",
      "Research is blocked because this Hermes gateway's no-tools capability could not be verified. No discovery request was started.",
      "unverified",
    );
  }
  if (!supportsNoToolRuns(capabilities)) {
    throw new AgentRunNotReadyError(
      "tool_scope_unavailable",
      "Research is blocked because this Hermes gateway cannot guarantee a no-tools run. No discovery request was started.",
      "unsupported",
    );
  }
}

function connectionNotReadyMessage(status: string, roleKey?: string): string {
  if (roleKey === "growth_partner") {
    if (status === "setup_required" || status === "provisioning") {
      return "Your AI Growth Partner is still being set up and hasn't passed its connection check yet.";
    }
    if (status === "offline" || status === "error") {
      return "Your AI Growth Partner is offline right now; it hasn't passed its connection check. Please try again shortly.";
    }
    return "Your AI Growth Partner hasn't passed its connection check yet, so it can't run.";
  }
  if (status === "setup_required" || status === "provisioning") {
    return "This AI profile is still being set up and hasn't passed its connection and tool-inventory check yet.";
  }
  if (status === "offline" || status === "error") {
    return "This AI profile is offline right now; it hasn't passed its connection and tool-inventory check. Please try again shortly.";
  }
  return "This AI profile hasn't passed its connection and tool-inventory check yet, so it can't run.";
}

interface AgentRunGateRow {
  kind: string;
  role_key?: string;
  enabled: boolean;
  status: string;
  credential_ready: boolean;
  active_config_version_id: string | null;
  hermes_profile_config_version_id?: string | null;
  tool_inventory_digest: string | null;
  last_health_ok: boolean | null;
  tool_inventory_contract: string | null;
  tool_inventory_verified_at: Date | null;
  tool_inventory_expires_at: Date | null;
  tool_inventory_tool_count: number | null;
}

/**
 * Readiness every employee needs before any run, whichever feature starts it: enabled, online (the state a passing
 * health check sets), configured with an applied version and holding a tool-inventory digest recorded by that health
 * check. The explicit configuration check keeps a run from being started directly against an employee whose applied
 * settings were removed after it went online, even if a future caller forgot to build its instructions first. Without
 * a recorded digest the live catalog would have nothing to be compared against, so a never-health-checked employee
 * could run on a catalog that merely looks safe today.
 */
export function assertAgentRunnable(row: Pick<AgentRunGateRow, "enabled" | "status" | "active_config_version_id" | "hermes_profile_config_version_id" | "tool_inventory_digest" | "credential_ready"> & Pick<AgentRunGateRow, "role_key">): string {
  const partner = row.role_key === "growth_partner";
  if (!row.enabled) throw new AgentRunNotReadyError("disabled", partner ? "Your AI Growth Partner isn't enabled, so it can't run." : "This AI profile isn't enabled, so it can't run.");
  if (!canChat(row.status as AgentStatus)) {
    throw new AgentRunNotReadyError("not_ready", connectionNotReadyMessage(row.status, row.role_key));
  }
  if (!row.active_config_version_id) {
    throw new AgentRunNotReadyError("not_configured", partner ? "Your AI Growth Partner has no applied configuration, so it can't run. Apply its settings first." : "This AI profile has no applied configuration, so it can't run. Apply its settings first.");
  }
  if (row.hermes_profile_config_version_id && row.hermes_profile_config_version_id !== row.active_config_version_id) {
    throw new AgentRunNotReadyError("configuration_sync_required", partner ? "Your AI Growth Partner's approved configuration is still synchronizing to its runtime." : "This AI profile's approved configuration is still synchronizing to its dedicated Hermes profile.");
  }
  if (!row.credential_ready) {
    throw new AgentRunNotReadyError("credential_unavailable", partner ? "Your AI Growth Partner's saved connection is missing or revoked, so it can't run." : "This AI profile's saved Hermes credential is missing or revoked, so it can't run.");
  }
  if (!row.tool_inventory_digest || !/^[0-9a-f]{64}$/.test(row.tool_inventory_digest)) {
    throw new AgentRunNotReadyError("inventory_not_recorded", partner ? "Your AI Growth Partner has no verified tool inventory on record yet, so it can't run. Run its connection check first." : "This AI profile has no verified tool inventory on record yet, so it can't run. Run its health check first.");
  }
  return row.tool_inventory_digest;
}

export interface AgentRunPreflightOptions {
  /** Chat uses this before refreshing an expired inventory, after the non-refreshable identity gates pass. */
  allowMissingInventory?: boolean;
  /** Chat queues only while a fresh saved attestation is present; actual run submission still re-reads Hermes live. */
  requireFreshInventory?: boolean;
  /** Final submission checks also ensure the connection still uses current internal Hermes credentials. */
  connection?: HermesConnection;
}

function assertRunGateState(row: AgentRunGateRow, options: AgentRunPreflightOptions = {}) {
  const partner = row.role_key === "growth_partner";
  if (!row.enabled) throw new AgentRunNotReadyError("disabled", partner ? "Your AI Growth Partner isn't enabled, so it can't run." : "This AI profile isn't enabled, so it can't run.");
  if (!canChat(row.status as AgentStatus)) {
    throw new AgentRunNotReadyError("not_ready", connectionNotReadyMessage(row.status, row.role_key));
  }
  if (!row.active_config_version_id) {
    throw new AgentRunNotReadyError("not_configured", partner ? "Your AI Growth Partner has no applied configuration, so it can't run. Apply its settings first." : "This AI profile has no applied configuration, so it can't run. Apply its settings first.");
  }
  if (row.last_health_ok === false) {
    throw new AgentRunNotReadyError("not_ready", partner ? "Your AI Growth Partner's latest connection and permission check did not pass." : "This AI profile's latest connection and permission check did not pass.");
  }
  if (!options.allowMissingInventory) {
    assertAgentRunnable(row);
  }
  if (options.requireFreshInventory && !toolInventoryReady(row)) {
    throw new AgentRunNotReadyError("inventory_expired", partner ? "Your AI Growth Partner's verified tool inventory has expired or is incomplete. Refresh its connection check before starting a new conversation." : "This AI profile's verified tool inventory has expired or is incomplete. Refresh the connection and inventory check before starting a new conversation.");
  }
}

async function assertInternalProfileRunAuthorization(db: Queryable, agentId: string, orgId: string, connection?: HermesConnection): Promise<void> {
  const { rows } = await db.query<{
    kind: string; role_key: keyof typeof AGENCY_HERMES_PROFILE_IDS; active_config_version_id: string | null; config_applied_at: Date | null;
    hermes_profile: string | null; hermes_gateway_id: string | null; hermes_base_url: string | null; gateway_base_url: string | null;
    gateway_access_credential_id: string | null; credential_fingerprint: string | null;
    checked_profile: string | null; check_status: string | null; identity_verified: boolean | null; api_contract_verified: boolean | null;
    tool_permissions_status: string | null; check_gateway_id: string | null; checked_at: Date | null;
    acknowledged_profile: string | null; acknowledged_policy_id: string | null; expected_policy_id: string | null; acknowledged_at: Date | null;
    acknowledged_config_version_id: string | null; acknowledged_inventory_digest: string | null;
    tool_inventory_digest: string | null; agent_policy_override_id: string | null;
    credential_ready: boolean;
  }>(
    `select o.kind as kind,a.role_key,a.active_config_version_id,v.applied_at as config_applied_at,
       a.hermes_profile,a.hermes_gateway_id,a.hermes_base_url,g.base_url as gateway_base_url,
       g.access_credential_id as gateway_access_credential_id,cred.fingerprint as credential_fingerprint,
       c.profile_id as checked_profile,c.status as check_status,
       c.identity_verified,c.api_contract_verified,c.tool_permissions_status,c.gateway_id as check_gateway_id,c.checked_at,
       ack.verified_profile as acknowledged_profile,ack.policy_id as acknowledged_policy_id,ack_policy.id as expected_policy_id,
       ack.acknowledged_at,ack_history.policy_snapshot->>'activeConfigVersionId' as acknowledged_config_version_id,
       ack_history.policy_snapshot->>'inventoryDigest' as acknowledged_inventory_digest,
       a.tool_inventory_digest,agent_policy.id as agent_policy_override_id,
       (cred.id is not null and cred.revoked_at is null and cred.credential_reference_id is not null and cred_ref.revoked_at is null) as credential_ready
     from agent_instances a join organizations o on o.id=a.org_id
     left join agent_config_versions v on v.id=a.active_config_version_id
     left join hermes_gateways g on g.id=a.hermes_gateway_id
     left join agency_hermes_profile_checks c on c.agent_instance_id=a.id and c.org_id=a.org_id
     left join hermes_tool_policy_acknowledgements ack on ack.agent_id=a.id
     left join hermes_tool_policies ack_policy on ack_policy.id=ack.policy_id and ack_policy.scope_kind='internal_agency' and ack_policy.name='Full Hermes Capabilities'
     left join hermes_tool_policies agent_policy on agent_policy.scope_kind='agent' and agent_policy.agent_id=a.id
     left join lateral (
       select h.policy_snapshot from hermes_tool_policy_history h
       where h.agent_id=a.id and h.action='full_capabilities_acknowledged'
       order by h.occurred_at desc,h.id desc limit 1
     ) ack_history on true
     left join integration_credentials cred on cred.id=a.credential_id and cred.org_id=a.org_id and cred.provider='hermes'
     left join credential_references cred_ref on cred_ref.id=cred.credential_reference_id
     where a.id=$1 and a.org_id=$2`,
    [agentId, orgId],
  );
  const row = rows[0];
  if (!row || row.kind !== "agency") throw new AgentRunNotReadyError("readiness_unknown", "This AI profile's internal authorization could not be verified.");
  const identityEvidence = {
    expectedProfile: AGENCY_HERMES_PROFILE_IDS[row.role_key],
    savedProfile: row.hermes_profile,
    savedGatewayId: row.hermes_gateway_id,
    checkedProfile: row.checked_profile,
    checkedGatewayId: row.check_gateway_id,
    checkStatus: row.check_status,
    identityVerified: row.identity_verified,
    apiContractVerified: row.api_contract_verified,
    toolPermissionsStatus: row.tool_permissions_status,
    checkedAt: row.checked_at,
    configAppliedAt: row.config_applied_at,
  };
  if (!internalIdentityIsCurrent(identityEvidence)) {
    throw new AgentRunNotReadyError("identity_unverified", "This internal profile needs a current Hermes identity, API contract and permission verification for its applied configuration.");
  }
  if (!row.credential_ready) {
    throw new AgentRunNotReadyError("identity_unverified", "This internal profile's saved Hermes credential is unavailable or revoked.");
  }
  if (connection) {
    const currentAccess = await loadHermesAccessCredentials(db, row.hermes_gateway_id);
    const accessIsCurrent = row.gateway_access_credential_id
      ? Boolean(currentAccess && connection.accessClientId === currentAccess.accessClientId && connection.accessClientSecret === currentAccess.accessClientSecret)
      : !currentAccess && !connection.accessClientId && !connection.accessClientSecret;
    if (row.hermes_profile !== connection.profile
        || !row.gateway_base_url
        || row.hermes_base_url !== row.gateway_base_url
        || connection.baseUrl !== row.gateway_base_url
        || !row.credential_fingerprint
        || row.credential_fingerprint !== secretFingerprint(connection.apiKey)
        || !accessIsCurrent) {
      throw new AgentRunNotReadyError("identity_unverified", "This internal profile's identity or saved Hermes credential changed during run preparation.");
    }
  }
  if (row.agent_policy_override_id) {
    throw new AgentRunNotReadyError("permission_mismatch", "This internal profile has an employee-specific tool policy that has not been applied and verified.");
  }
  const acknowledged = internalAcknowledgementIsCurrent({
    ...identityEvidence,
    acknowledgedAt: row.acknowledged_at,
    acknowledgedProfile: row.acknowledged_profile,
    acknowledgedPolicyId: row.acknowledged_policy_id,
    expectedPolicyId: row.expected_policy_id,
    activeConfigVersionId: row.active_config_version_id,
    acknowledgedConfigVersionId: row.acknowledged_config_version_id,
    inventoryDigest: row.tool_inventory_digest,
    acknowledgedInventoryDigest: row.acknowledged_inventory_digest,
    credentialReady: row.credential_ready,
    hasAgentPolicyOverride: false,
  });
  if (!acknowledged) {
    throw new AgentRunNotReadyError("acknowledgement_required", "This internal profile needs a Super Admin acknowledgement for its current identity, applied configuration and tool inventory.");
  }
}

export async function assertAgentRunPreflight(agentId: string, orgId: string, options: AgentRunPreflightOptions = {}): Promise<void> {
  try {
    await withSystem(async (db) => {
      const { rows } = await db.query<AgentRunGateRow>(
        `select o.kind,a.role_key,a.enabled,a.status,a.active_config_version_id,a.hermes_profile_config_version_id,a.last_health_ok,
                (cred.id is not null and cred.revoked_at is null and
                 (cred.credential_reference_id is null or (cred_ref.id is not null and cred_ref.revoked_at is null))) as credential_ready,
                a.tool_inventory_contract,a.tool_inventory_digest,a.tool_inventory_verified_at,a.tool_inventory_expires_at,a.tool_inventory_tool_count
           from agent_instances a join organizations o on o.id=a.org_id
           left join integration_credentials cred on cred.id=a.credential_id and cred.org_id=a.org_id and cred.provider='hermes'
           left join credential_references cred_ref on cred_ref.id=cred.credential_reference_id and cred_ref.org_id=a.org_id and cred_ref.provider='hermes'
          where a.id=$1 and a.org_id=$2`,
        [agentId, orgId],
      );
      const row = rows[0];
      if (!row) throw new HermesError("not_found", "The AI profile is unavailable in this workspace.");
      assertRunGateState(row, options);
      if (row.kind === "agency") await assertInternalProfileRunAuthorization(db, agentId, orgId, options.connection);
    });
  } catch (error) {
    if (error instanceof AgentRunNotReadyError || error instanceof HermesError) throw error;
    // The inventory columns come from migration 0059; without them no digest can have been recorded.
    throw new AgentRunNotReadyError("readiness_unknown", "This AI profile's readiness could not be verified, so it can't run.");
  }
}

async function loadAgentRunGate(agentId: string, orgId: string): Promise<AgentRunGateRow | null> {
  try {
    const { rows } = await readSystem((db) => db.query<AgentRunGateRow>(
      `select o.kind,a.role_key,a.enabled,a.status,a.active_config_version_id,a.hermes_profile_config_version_id,a.last_health_ok,
              (cred.id is not null and cred.revoked_at is null and
               (cred.credential_reference_id is null or (cred_ref.id is not null and cred_ref.revoked_at is null))) as credential_ready,
              a.tool_inventory_contract,a.tool_inventory_digest,a.tool_inventory_verified_at,a.tool_inventory_expires_at,a.tool_inventory_tool_count
         from agent_instances a join organizations o on o.id=a.org_id
         left join integration_credentials cred on cred.id=a.credential_id and cred.org_id=a.org_id and cred.provider='hermes'
         left join credential_references cred_ref on cred_ref.id=cred.credential_reference_id and cred_ref.org_id=a.org_id and cred_ref.provider='hermes'
        where a.id=$1 and a.org_id=$2`,
      [agentId, orgId],
    ));
    return rows[0] ?? null;
  } catch {
    throw new AgentRunNotReadyError("readiness_unknown", "This AI profile's readiness could not be verified, so it can't run.");
  }
}

/**
 * The single entry point for starting a run: chat, lead research, customer replies and configuration previews all
 * go through it. It matches the agent to its workspace, requires the readiness above for every employee, applies the
 * internal-agency identity and acknowledgement gate for agency employees, and always compares the live inventory
 * with the digest persisted by the last health check rather than with whatever the caller put on the connection.
 */
export async function startAgentRun(
  agentId: string,
  orgId: string,
  conn: HermesConnection,
  input: StartRunInput,
  requirements: { expectedConfigVersionId?: string | null; toolScope?: "no_tools"; assertStillQueued?: () => Promise<void> } = {},
): Promise<{ runId: string }> {
  await assertAgentRunPreflight(agentId, orgId);
  const gate = await loadAgentRunGate(agentId, orgId);
  if (!gate) throw new HermesError("not_found", "The AI profile is unavailable in this workspace.");
  const expectedConfigProvided = Object.prototype.hasOwnProperty.call(requirements, "expectedConfigVersionId");
  if (expectedConfigProvided && gate.active_config_version_id !== requirements.expectedConfigVersionId) {
    throw new AgentRunNotReadyError("not_ready", "The employee configuration changed while this chat was being prepared. Start a new chat after readiness is verified.");
  }
  const digest = assertAgentRunnable(gate);
  const bound: HermesConnection = { ...conn, expectedToolInventoryDigest: digest };
  const beforeSubmit = async () => {
    await assertAgentRunPreflight(agentId, orgId, { connection: bound });
    const current = await loadAgentRunGate(agentId, orgId);
    if (!current) throw new HermesError("not_found", "The AI profile is unavailable in this workspace.");
    const currentDigest = assertAgentRunnable(current);
    if (current.active_config_version_id !== gate.active_config_version_id
        || (expectedConfigProvided && current.active_config_version_id !== requirements.expectedConfigVersionId)) {
      throw new AgentRunNotReadyError("not_ready", "The employee configuration changed while the run was being prepared. Verify readiness before trying again.");
    }
    if (currentDigest !== digest) {
      throw new AgentRunNotReadyError("not_ready", "The employee's verified tool inventory changed while the run was being prepared. Review the current inventory before trying again.");
    }
    // The user can press Stop while the live inventory is being verified.
    await requirements.assertStillQueued?.();
  };
  if (gate.kind === "agency") return startAcknowledgedInternalAgencyRun(agentId, bound, input, beforeSubmit, { toolScope: requirements.toolScope });
  return startRun(bound, input, { beforeSubmit, toolScope: requirements.toolScope });
}


export async function stopRun(conn: HermesConnection, runId: string): Promise<void> {
  await request(conn, `/v1/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", headers: headers(conn), timeoutMs: 8000 });
}

export interface HermesRunStatus {
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
  output: string | null;
  error: string | null;
  usage: TokenUsage | null;
}

/**
 * GET /v1/runs/{id} — poll a non-streaming provider or recover a dropped stream without resubmitting the run.
 */
export async function getRunStatus(conn: HermesConnection, runId: string, signal?: AbortSignal): Promise<HermesRunStatus> {
  const res = await request(conn, `/v1/runs/${encodeURIComponent(runId)}`, {
    method: "GET", headers: headers(conn), timeoutMs: 8000,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : undefined,
  });
  if (!res.ok) throw new HermesError("bad_response", `Unexpected run status ${res.status}.`, res.status);
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") throw new HermesError("bad_response", "The run status response was not JSON.");
  if (body.run_id !== undefined && body.run_id !== runId) throw new HermesError("bad_response", "The response identifies a different run.");
  const raw = typeof body.status === "string" ? body.status.toLowerCase() : "";
  const status: HermesRunStatus["status"] =
    raw === "completed" || raw === "succeeded" || raw === "success" ? "completed"
      : raw === "failed" || raw === "error" ? "failed"
        : raw === "cancelled" || raw === "canceled" ? "cancelled"
          : raw === "interrupted" ? "interrupted"
            : raw === "queued" ? "queued"
              : raw === "running" || raw === "started" || raw === "in_progress" ? "running"
                : "unknown";
  const output = str(body.output) ?? str(body.result) ?? str(body.content) ?? null;
  const error = str(body.error) ?? (body.error && typeof body.error === "object" ? str((body.error as Record<string, unknown>).message) : undefined) ?? null;
  return { status, output, error, usage: parseUsage(body.usage) };
}

/** Resolves one pending approval. Only "once" and "deny" are used: clients never grant standing approvals. */
export async function resolveRunApproval(conn: HermesConnection, runId: string, choice: "once" | "deny", requestId?: string): Promise<void> {
  const res = await request(conn, `/v1/runs/${encodeURIComponent(runId)}/approval`, {
    method: "POST",
    headers: headers(conn, { "Content-Type": "application/json" }),
    body: JSON.stringify(requestId ? { choice, request_id: requestId } : { choice }),
    timeoutMs: 8000,
  });
  if (!res.ok) throw new HermesError("bad_response", `Approval was not accepted (${res.status}).`, res.status);
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

interface RawSseEvent {
  event: string | null;
  data: string;
}

/** Minimal spec-compliant SSE reader: handles comments, multi-line data and CRLF. */
export async function* readSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<RawSseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  let skipLF = false;
  let ended = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      // A CR and LF may arrive in separate network chunks. Treat the pair as one line,
      // otherwise the extra empty line disconnects the event name from its payload.
      buffer += skipLF && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
      skipLF = false;
      let idx: number;
      while ((idx = buffer.search(/\r\n|\n|\r/)) >= 0) {
        const line = buffer.slice(0, idx);
        skipLF = idx === buffer.length - 1 && buffer[idx] === "\r";
        buffer = buffer.slice(idx + (buffer.startsWith("\r\n", idx) ? 2 : 1));
        if (line === "") {
          if (data.length) yield { event, data: data.join("\n") };
          event = null;
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value2 = colon === -1 ? "" : line.slice(colon + 1);
        if (value2.startsWith(" ")) value2 = value2.slice(1);
        if (field === "event") event = value2;
        else if (field === "data") data.push(value2);
      }
    }
    if (data.length) yield { event, data: data.join("\n") };
  } finally {
    // Most callers finish at the terminal event, before the gateway closes its HTTP connection.
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  return {
    inputTokens: num(u.input_tokens) ?? num(u.prompt_tokens),
    outputTokens: num(u.output_tokens) ?? num(u.completion_tokens),
    totalTokens: num(u.total_tokens),
  };
}

export function normalizeEvent(raw: RawSseEvent, expectedRunId?: string): HermesEvent | null {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.data);
    if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (expectedRunId && payload.run_id !== undefined && payload.run_id !== expectedRunId) {
    throw new HermesError("bad_response", "The event identifies a different run.");
  }
  const name = raw.event ?? str(payload.event) ?? str(payload.type) ?? "";
  switch (name) {
    case "message.delta":
    case "assistant.delta": {
      const text = str(payload.delta) ?? str(payload.text) ?? str(payload.content) ?? "";
      return text ? { type: "delta", text } : null;
    }
    case "message.interim":
    case "assistant.commentary":
      if (payload.already_streamed === true) return null;
      return { type: "interim", text: str(payload.text) ?? "" };
    case "tool.started":
    case "tool.start":
      return { type: "tool_started", tool: str(payload.tool) ?? str(payload.name) ?? "tool", callId: str(payload.tool_call_id) ?? str(payload.call_id) };
    case "tool.completed":
    case "tool.complete":
    case "tool.failed": {
      const duration = num(payload.duration);
      return {
        type: "tool_completed",
        tool: str(payload.tool) ?? str(payload.name) ?? "tool",
        callId: str(payload.tool_call_id) ?? str(payload.call_id),
        durationMs: duration === null ? undefined : Math.round(duration * 1000),
        error: name === "tool.failed" || payload.error === true,
      };
    }
    case "approval.request":
      // The raw command is redacted by Hermes and deliberately not surfaced here.
      return {
        type: "approval_request",
        approvalId: str(payload.request_id) ?? str(payload.id),
        tool: str(payload.tool) ?? str(payload.pattern_key),
        summary: str(payload.description) ?? str(payload.summary),
      };
    case "run.completed":
      return { type: "completed", output: str(payload.output) ?? null, usage: parseUsage(payload.usage) };
    case "run.failed":
      return { type: "failed", error: str(payload.error) ?? "The run failed.", partialOutput: str(payload.output) ?? null, usage: parseUsage(payload.usage) };
    case "run.cancelled":
      return { type: "cancelled" };
    case "run.interrupted":
      return { type: "interrupted", error: str(payload.error) ?? "The run was interrupted." };
    default:
      return name ? { type: "other", name } : null;
  }
}

export async function* streamRunEvents(conn: HermesConnection, runId: string, signal: AbortSignal): AsyncGenerator<HermesEvent> {
  let res: Response;
  try {
    res = await fetch(endpoint(conn, `/v1/runs/${encodeURIComponent(runId)}/events`), {
      method: "GET",
      headers: headers(conn, { Accept: "text/event-stream" }),
      signal,
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    throw new HermesError("unreachable", "Lost connection to Hermes while starting the event stream.");
  }
  if (res.status === 401 || res.status === 403) throw new HermesError("auth_failed", "Hermes rejected the credential.", res.status);
  if (res.status === 404) throw new HermesError("not_found", "The run is no longer available.", 404);
  if (res.status >= 500) throw new HermesError("upstream", "The event stream is temporarily unavailable.", res.status);
  if (!res.ok || !res.body) throw new HermesError("bad_response", `Unexpected event stream status ${res.status}.`, res.status);
  try {
    for await (const raw of readSse(res.body)) {
      const ev = normalizeEvent(raw, runId);
      if (ev) yield ev;
    }
  } catch (error) {
    if (signal.aborted || error instanceof HermesError) throw error;
    throw new HermesError("unreachable", "Lost connection to Hermes while reading the event stream.");
  }
}

/** Maps real tool events to short, safe status text. Unknown tools get a neutral label. */
export function toolActivityLabel(tool: string): string {
  const t = tool.toLowerCase();
  if (/calendar|appointment|availability|slot|booking/.test(t)) return "Checking your calendar…";
  if (/lead|prospect/.test(t)) return "Reviewing your leads…";
  if (/crm|contact|opportunit|pipeline|highlevel|ghl/.test(t)) return "Looking up CRM information…";
  if (/search|browse|web|fetch|crawl/.test(t)) return "Searching approved sources…";
  if (/memory|recall/.test(t)) return "Checking what I know about your business…";
  if (/analy|report|metric|chart/.test(t)) return "Crunching your numbers…";
  if (/file|document|knowledge|read/.test(t)) return "Reading your knowledge base…";
  if (/delegate|subagent/.test(t)) return "Coordinating with a teammate…";
  return "Working on a step…";
}
