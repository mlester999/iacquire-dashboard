// `scripts/` is outside tsconfig.json, so a bad import there once crashed `npm run hermes:audit` at load without any
// check noticing. Importing the script here proves it loads, and exercises the inventory step against the mock gateway.
// (`npm run typecheck:scripts` type-checks the whole directory.)
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditClientPartner, auditInventory, auditPassed, auditScope, hermesRuntimeProfileVerified, safeError } from "../scripts/hermes-live-audit";
import { withSystem } from "@/server/db";
import { connectHermesProfile } from "@/server/workforce/service";
import { createGrowthPartnerOnlyTenant } from "./support/growth-partner-tenant";
import { createUser } from "./support/fixtures";
import { startMockHermes, type MockHermes } from "./support/mock-hermes";

const PROFILE = "c-audit-test";
const KEY = "u".repeat(40);

let mock: MockHermes;
const conn = (apiKey = KEY) => ({ baseUrl: mock.url, profile: PROFILE, apiKey });

beforeAll(async () => {
  mock = await startMockHermes({ [PROFILE]: { key: KEY } });
});
afterAll(() => mock.close());
beforeEach(() => mock.setInventory(PROFILE, null));

describe("hermes live audit inventory step", () => {
  it("verifies a compliant profile through the portal's own verifier, with GET requests only", async () => {
    const start = mock.requests.length;
    const audit = await auditInventory(conn());
    expect(audit).toMatchObject({ verified: true, failureCode: null, failure: null, toolCount: 6 });
    expect(audit.tools).toEqual(["memory", "session_search", "todo_list", "vision_analyze", "web_extract", "web_search"]);
    expect(audit.digestPrefix).toMatch(/^[0-9a-f]{12}$/);
    const sent = mock.requests.slice(start);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((request) => request.method === "GET")).toBe(true);
    expect(sent.some((request) => request.path === "/v1/runs")).toBe(false);
  });

  it("reports the verifier's failure code instead of throwing", async () => {
    mock.setInventory(PROFILE, { explicitConfigPresent: false });
    expect(await auditInventory(conn())).toMatchObject({ verified: false, failureCode: "allowlist_missing", failure: expect.stringMatching(/platform_toolsets\.api_server/) });

    mock.setInventory(PROFILE, { advertised: false });
    expect(await auditInventory(conn())).toMatchObject({ verified: false, failureCode: "contract_unavailable" });

    mock.setInventory(PROFILE, { echoChallenge: false });
    expect(await auditInventory(conn())).toMatchObject({ verified: false, failureCode: "inventory_incomplete" });
  });

  it("reports a rejected credential without printing it", async () => {
    const wrong = "w".repeat(40);
    const audit = await auditInventory(conn(wrong));
    expect(audit).toMatchObject({ verified: false, failureCode: "error" });
    expect(JSON.stringify(audit)).not.toContain(wrong);
    expect(JSON.stringify(audit)).not.toContain(KEY);
    expect(safeError(new Error("x".repeat(500))).length).toBeLessThan(200);
  });
});

describe("Hermes runtime audit gate", () => {
  it("never treats empty, incomplete or skipped profiles as a verified audit", () => {
    const verified = { runtimeProfileVerified: true };
    expect(auditPassed(0, [])).toBe(false);
    expect(auditPassed(1, [])).toBe(false);
    expect(auditPassed(2, [verified])).toBe(false);
    expect(auditPassed(2, [verified, { blocker: "missing credential" }])).toBe(false);
    expect(auditPassed(1, [verified])).toBe(true);
    expect(safeError(new Error("private details"))).not.toContain("private details");
  });

  it("does not silently broaden a malformed or ambiguous live selection", () => {
    const id = crypto.randomUUID();
    const selected = `--client-partner-workspace=${id}`;
    expect(auditScope([selected]).scope).toBe("offline");
    expect(auditScope(["--live", selected])).toEqual({ scope: "client-partner", workspaceId: id });
    expect(auditScope(["--live", "--internal-agency-only"]).scope).toBe("internal-agency");
    for (const flags of [["--live", "--client-partner-workspace="], ["--live", selected, selected],
      ["--live", selected, "--internal-agency-only"], ["--live", "--client-partners"], ["--live", "--live"]]) {
      expect(() => auditScope(flags)).toThrow(/scope/);
    }
  });

  it("checks only the selected client Partner over GET and requires a recorded isolated gateway", async () => {
    const tenant = await createGrowthPartnerOnlyTenant();
    const admin = await createUser({ platformRole: "agency_super_admin" });
    // Start after the database fixture so no idle sockets carry over from inventory tests.
    const isolated = await startMockHermes({ [PROFILE]: { key: KEY } });
    try {
      const gatewayId = crypto.randomUUID();
      await withSystem((db) => db.query(
        `insert into hermes_gateways (id, label, environment, base_url, gateway_type, status, profile_creation_status)
         values ($1, 'Synthetic Partner audit', 'development', $2, 'multiplexed_profiles', 'connected', 'restricted_service_verified')`,
        [gatewayId, isolated.url],
      ));
      await connectHermesProfile({ agentId: tenant.runtimeAgentId, gatewayId, profile: PROFILE, apiKey: KEY, agencyUserId: admin.id });
      const start = isolated.requests.length;
      expect((await auditClientPartner(tenant.org.id)).runtimeProfileVerified).toBe(false);
      await withSystem((db) => db.query("update hermes_gateways set provisioner_isolation_verified_at = now(), profile_creation_status = 'unverified' where id = $1", [gatewayId]));
      expect((await auditClientPartner(tenant.org.id)).runtimeProfileVerified).toBe(false);
      await withSystem((db) => db.query("update hermes_gateways set profile_creation_status = 'restricted_service_verified', gateway_type = 'single_profile' where id = $1", [gatewayId]));
      expect((await auditClientPartner(tenant.org.id)).runtimeProfileVerified).toBe(false);
      await withSystem((db) => db.query("update hermes_gateways set gateway_type = 'multiplexed_profiles' where id = $1", [gatewayId]));
      expect((await auditClientPartner(crypto.randomUUID())).runtimeProfileVerified).toBe(false);
      expect(isolated.requests).toHaveLength(start);
      isolated.setRunToolScopeNoTools(PROFILE, true);
      const result = await auditClientPartner(tenant.org.id);
      expect(result).toMatchObject({ runtimeProfileVerified: true, toolFreeReplies: true, identityVerified: true, inventoryVerified: true });
      const output = JSON.stringify(result);
      for (const value of [KEY, PROFILE, tenant.org.id, isolated.url]) expect(output).not.toContain(value);
      expect(isolated.requests.length).toBeGreaterThan(start);
      expect(isolated.requests.slice(start).every((request) => request.method === "GET")).toBe(true);
      isolated.setRunToolScopeNoTools(PROFILE, false);
      expect((await auditClientPartner(tenant.org.id)).runtimeProfileVerified).toBe(false);
    } finally {
      await isolated.close();
    }
  });

  const compliant = {
    authenticated: true,
    capabilitiesContractVerified: true,
    supportsRuns: true,
    identityVerified: true,
    restrictedCount: 0,
    unauthorizedToolsets: [] as string[],
    inventoryVerified: true,
  };

  it("requires explicit support for isolated replies only on client Growth Partner profiles", () => {
    const partner = { ...compliant, requiresNoToolRuns: true };
    expect(hermesRuntimeProfileVerified(partner)).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...partner, supportsNoToolRuns: false })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...partner, supportsNoToolRuns: true })).toBe(true);
    expect(hermesRuntimeProfileVerified({ ...compliant, supportsNoToolRuns: false })).toBe(true);
  });

  it("reports runtime verification without claiming portal run readiness", () => {
    expect(hermesRuntimeProfileVerified(compliant)).toBe(true);
    expect(hermesRuntimeProfileVerified({ ...compliant, authenticated: false })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, capabilitiesContractVerified: false })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, supportsRuns: false })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, identityVerified: false })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, restrictedCount: null })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, restrictedCount: 1 })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, unauthorizedToolsets: null })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, unauthorizedToolsets: ["browser"] })).toBe(false);
    expect(hermesRuntimeProfileVerified({ ...compliant, inventoryVerified: false })).toBe(false);
  });
});
