import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as database from "@/server/db";
import * as hub from "@/server/chat/hub";
import * as workspace from "@/server/workforce/workspace-access";
import { POST as postChat } from "@/app/api/chat/send/route";
import { GET as getStream } from "@/app/api/chat/runs/[runId]/stream/route";
import { readGrowthPartnerEvents } from "@/components/growth-partner/conversation-stream";
import { sendChatMessage, stopChatRun } from "@/server/chat/service";
import { getGrowthPartnerConversationPage, searchGrowthPartnerConversation } from "@/server/ai-growth-partner/service";
import { connectHermesProfile, runHealthCheck } from "@/server/workforce/service";
import { recordUsage, usageSummary } from "@/server/usage";
import { RATE_LIMITS } from "@/server/security/rate-limit";
import { createUser } from "./support/fixtures";
import { createGrowthPartnerOnlyTenant, type GrowthPartnerOnlyTenant } from "./support/growth-partner-tenant";
import { verifySyntheticPortalReply } from "../scripts/hermes-portal-chat-acceptance";
import { startMockHermes, type MockHermes, type MockScript } from "./support/mock-hermes";

// Exercise the real message, run, identity, profile and usage tables in memory. The only network
// destination is the local gateway double. Specific GET responses simulate a disconnect or slow turn.
const lifecycle = vi.hoisted(() => ({ after: vi.fn<(wait: () => Promise<void>) => void>() }));
vi.mock("next/server", async (original) => ({ ...await original<typeof import("next/server")>(), after: lifecycle.after }));
vi.mock("next/headers", async (original) => ({
  ...await original<typeof import("next/headers")>(),
  headers: async () => new Headers({ host: "portal.example.test", origin: "https://portal.example.test" }),
}));

const PROFILE = "c-recovery-growth-partner";
const KEY = "x".repeat(40);
let tenant: GrowthPartnerOnlyTenant;
let teammateId: string;
let teammate: GrowthPartnerOnlyTenant["ownerCtx"];
let mock: MockHermes;
let script: MockScript;

beforeAll(async () => {
  mock = await startMockHermes({ [PROFILE]: { key: KEY, runToolScopeNoTools: true, respond: () => script } });
  tenant = await createGrowthPartnerOnlyTenant();
  teammate = (await tenant.member("member")).ctx;
  teammateId = teammate.user.id;
  const admin = await createUser({ platformRole: "agency_super_admin" });
  await connectHermesProfile({ agentId: tenant.runtimeAgentId, baseUrl: mock.url, profile: PROFILE, apiKey: KEY, agencyUserId: admin.id });
  expect(await runHealthCheck(tenant.runtimeAgentId, { userId: admin.id, kind: "agency" })).toMatchObject({ ok: true });
});

let submissionsBefore: number;
const submissions = () => mock.requests.filter((r) => r.method === "POST" && r.path === "/v1/runs").length;
const countsForPartner = () => database.readSystem((db) => usageSummary(db, tenant.org.id));

beforeEach(async () => {
  // Each scenario represents a separate session. Keep the real limiter active
  // within a scenario without sharing its budget across unrelated scenarios.
  await database.withSystem((db) => db.query("delete from rate_limit_buckets where bucket_key = any($1::text[])",
    [[tenant.ownerCtx.user.id, teammateId].map((id) => `${RATE_LIMITS.agentMessageByUser.name}:${id}`)]));
  lifecycle.after.mockClear();
  submissionsBefore = submissions();
  script = { steps: [{ delta: "Synthetic answer" }] };
});
afterEach(() => {
  vi.restoreAllMocks();
  mock.setInventory(PROFILE, null);
});
afterAll(async () => mock?.close());

async function ask(content = "Can you explain how the AI Growth Partner helps a team?") {
  const turn = await sendChatMessage(tenant.ownerCtx, {
    agentRole: "growth_partner",
    conversationId: tenant.conversationId,
    content,
    clientMessageId: crypto.randomUUID(),
  });
  if (!turn.runId) throw new Error("The fixture must use the model path.");
  return turn.runId;
}

function stored(runId: string) {
  return database.withSystem(async (db) => (await db.query<{
    id: string; status: string; content: string; error_code: string | null; run_status: string; input_tokens: number | null;
  }>(
    `select m.id, m.status, m.content, m.error_code, r.status as run_status, r.input_tokens
     from chat_messages m join agent_runs r on r.id = m.run_id and r.org_id = m.org_id
     where r.id = $1 and m.org_id = $2 and r.assistant_message_id = m.id`,
    [runId, tenant.org.id],
  )).rows[0]);
}

async function read(runId: string) {
  const response = hub.sseStream(runId, tenant.ownerCtx);
  if (!response) throw new Error("The sender must receive a stream.");
  return new Response(response).text();
}

type Reply = (id: string) => Response | Promise<Response>;
function simulateReads(events: Reply, status?: Reply) {
  const original = globalThis.fetch;
  const readIds: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.match(/\/v1\/runs\/([^/]+)(\/events)?$/);
    if (url.origin === mock.url && path && init?.method === "GET") {
      if (path[2]) return events(path[1]);
      readIds.push(path[1]);
      if (status) return status(path[1]);
      throw new Error("Unexpected status request.");
    }
    return original(input, init);
  });
  return readIds;
}

const completed = (output: string, runId: string) => new Response(
  `event: run.completed\ndata: ${JSON.stringify({ output, run_id: runId, usage: { input_tokens: 7, output_tokens: 5 } })}\n\n`,
);

const holds = [
  { status: "paused", mode: "approval_required", reason: "partner_paused" },
  { status: "configured", mode: "paused", reason: "partner_paused" },
  { status: "migration_required", mode: "paused", reason: "partner_migration" },
] as const;

function setHold(status = "configured", mode = "approval_required") {
  return database.withSystem(async (db) => {
    await db.query("update ai_growth_partners set status = $1 where org_id = $2", [status, tenant.org.id]);
    await db.query("update agent_instances set mode = $1 where id = $2 and org_id = $3", [mode, tenant.runtimeAgentId, tenant.org.id]);
  });
}

describe("First Partner connection", () => {
  it.each(["feature_lost", "run_tool_scope_unavailable", "run_tool_scope_route_unsupported"])(
    "pauses an incompatible Partner without charging a rejected question, then recovers (%s)", async (reason) => {
      const admin = await createUser({ platformRole: "agency_super_admin" });
      const health = () => runHealthCheck(tenant.runtimeAgentId, { userId: admin.id, kind: "agency" }, { skipSetupSync: true });
      expect(await health()).toMatchObject({ ok: true });
      const before = await countsForPartner();
      const original = globalThis.fetch;
      let refused = 0;
      if (reason === "feature_lost") mock.setRunToolScopeNoTools(PROFILE, false);
      else vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input) === `${mock.url}/p/${PROFILE}/v1/runs` && init?.method === "POST") {
          refused++;
          return Response.json({ error: { code: reason, message: "gateway internals" } }, { status: 409 });
        }
        return original(input, init);
      });
      try {
        const runId = await ask();
        const stream = await read(runId);
        expect(stream).toContain("partner_connection_required");
        expect(stream).not.toMatch(/gateway internals|Hermes|idempotency|no-tools/i);
        expect(await stored(runId)).toMatchObject({ status: "failed", error_code: "partner_connection_required" });
        expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBe("connection");
        await expect(ask()).rejects.toMatchObject({ code: "agent_unavailable" });
        expect(submissions()).toBe(submissionsBefore);
        expect(refused).toBe(reason === "feature_lost" ? 0 : 1);
        expect(await countsForPartner()).toMatchObject({ agentMessages: before.agentMessages, failedRuns: before.failedRuns + 1 });
      } finally {
        vi.restoreAllMocks();
        mock.setRunToolScopeNoTools(PROFILE, true);
        expect(await health()).toMatchObject({ ok: true });
      }
      expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBeNull();
    },
  );

  it("leaves a healthy Partner available after a transient capability read and counts only the next successful reply", async () => {
    const before = await countsForPartner();
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `${mock.url}/p/${PROFILE}/v1/capabilities`) return new Response("", { status: 503 });
      return original(input, init);
    });
    const refused = await ask();
    expect(await read(refused)).toContain("partner_connection_unverified");
    expect(submissions()).toBe(submissionsBefore);
    expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBeNull();
    vi.restoreAllMocks();
    expect(await read(await ask())).toContain("event: done");
    expect(await countsForPartner()).toMatchObject({ agentMessages: before.agentMessages + 1, failedRuns: before.failedRuns + 1 });
  });

  it.each(["local", "remote"])("keeps a %s Stop and restores the final reserved message on an explicit refusal", async (origin) => {
    const before = await countsForPartner();
    const admin = await createUser({ platformRole: "agency_super_admin" });
    const original = globalThis.fetch;
    if (origin === "remote") vi.spyOn(hub, "abortChannel").mockReturnValueOnce(false);
    const pending = Promise.withResolvers<Response>();
    let submitted = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `${mock.url}/p/${PROFILE}/v1/runs` && init?.method === "POST") {
        submitted = true;
        return pending.promise;
      }
      return original(input, init);
    });
    const runId = await ask();
    try {
      await vi.waitFor(() => expect(submitted).toBe(true), { timeout: 6000 });
      expect((await countsForPartner()).agentMessages).toBe(before.agentMessages + 1);
      await stopChatRun(tenant.ownerCtx, runId);
    } finally {
      pending.resolve(Response.json({ error: { code: "run_tool_scope_unavailable" } }, { status: 409 }));
    }
    try {
      expect(await read(runId)).toContain("event: cancelled");
      expect(await stored(runId)).toMatchObject({ status: "cancelled", run_status: "cancelled" });
      expect(await countsForPartner()).toMatchObject({ agentMessages: before.agentMessages, failedRuns: before.failedRuns + 1 });
      expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBe("connection");
    } finally {
      vi.restoreAllMocks();
      mock.setRunToolScopeNoTools(PROFILE, true);
      expect(await runHealthCheck(tenant.runtimeAgentId, { userId: admin.id, kind: "agency" }, { skipSetupSync: true })).toMatchObject({ ok: true });
    }
  });

  it("does not override a newer healthy connection check with a stale replica refusal", async () => {
    const admin = await createUser({ platformRole: "agency_super_admin" });
    const original = globalThis.fetch;
    let verified = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `${mock.url}/p/${PROFILE}/v1/runs` && init?.method === "POST") {
        verified = (await runHealthCheck(tenant.runtimeAgentId, { userId: admin.id, kind: "agency" }, { skipSetupSync: true })).ok;
        return Response.json({ error: { code: "run_tool_scope_unavailable" } }, { status: 409 });
      }
      return original(input, init);
    });
    expect(await read(await ask())).toContain("partner_connection_required");
    expect(verified).toBe(true);
    expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBeNull();
  });

  it("enforces the last available message across two simultaneous turns", async () => {
    const before = await countsForPartner();
    const changeCap = (value: number) => database.withSystem((db) => db.query(
      "update usage_limits set monthly_agent_messages = $2 where org_id = $1", [tenant.org.id, value],
    ));
    await changeCap(before.agentMessages + 1);
    try {
      mock.setInventory(PROFILE, { delayMs: 550 });
      const ids = await Promise.all([ask(), ask()]);
      const replies = await Promise.all(ids.map(read));
      expect(replies.filter((s) => s.includes("event: done"))).toHaveLength(1);
      expect(replies.filter((s) => s.includes("usage_limit"))).toHaveLength(1);
      expect((await countsForPartner()).agentMessages).toBe(before.agentMessages + 1);
      expect(submissions()).toBe(submissionsBefore + 1);
    } finally {
      await changeCap(before.limits.monthly_agent_messages);
    }
  });

  it("checks the first-reply acceptance path and rejects a reply for a different business", async () => {
    try {
      vi.stubEnv("DATABASE_URL", "disallowed");
      await expect(verifySyntheticPortalReply(tenant.ownerCtx, "roofing")).rejects.toThrow("isolated_chat_fixture_required");
      expect(submissions()).toBe(submissionsBefore);
      vi.stubEnv("DATABASE_URL", "");
      script = { steps: [{ delta: "I can help your team prepare questions for a roof inspection." }] };
      await expect(verifySyntheticPortalReply(tenant.ownerCtx, "roofing")).resolves.toBe("verified");
      await expect(verifySyntheticPortalReply(tenant.ownerCtx, "plumbing")).resolves.toBe("unexpected_reply");
      expect(submissions() - submissionsBefore).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["missing", "false"] as const)("keeps chat unavailable when per-reply tool isolation is %s, then recovers without sending a test prompt", async (feature) => {
    const fresh = await createGrowthPartnerOnlyTenant({ conversation: "none" });
    const admin = await createUser({ platformRole: "agency_super_admin" });
    const profile = `c-scope-${feature}-growth-partner`;
    const gateway = await startMockHermes({ [profile]: { key: KEY, ...(feature === "false" ? { runToolScopeNoTools: false } : {}) } });
    try {
      await connectHermesProfile({ agentId: fresh.runtimeAgentId, baseUrl: gateway.url, profile, apiKey: KEY, agencyUserId: admin.id });
      const check = () => runHealthCheck(fresh.runtimeAgentId, { userId: admin.id, kind: "agency" }, { skipSetupSync: true });
      const rejected = await check();
      expect(rejected).toMatchObject({ ok: false, status: "error", detail: expect.stringMatching(/Growth Partner chat requires.*disable all tools/i) });
      expect(await getGrowthPartnerConversationPage(fresh.ownerCtx)).toBeNull();
      const recorded = await database.withSystem((db) => db.query(
        "select last_health_ok, last_health_detail, tool_inventory_digest from agent_instances where id = $1 and org_id = $2", [fresh.runtimeAgentId, fresh.org.id],
      ));
      expect(recorded.rows[0]).toMatchObject({ last_health_ok: false, last_health_detail: rejected.detail, tool_inventory_digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      gateway.setRunToolScopeNoTools(profile, true);
      expect(await check()).toMatchObject({ ok: true, status: "online", detail: expect.stringContaining("tool-free Partner replies supported") });
      expect((await getGrowthPartnerConversationPage(fresh.ownerCtx))?.conversation.sendBlocker).toBeNull();
      expect(gateway.requests.every((request) => request.method === "GET")).toBe(true);
      expect(gateway.runs.size).toBe(0);
    } finally {
      await gateway.close();
    }
  });
});

describe("Partner holds and saved history", () => {
  afterEach(async () => { await setHold(); });

  it.each(holds)("preserves $status / $mode after a scheduled connection check succeeds", async ({ status, mode, reason }) => {
    await setHold(status, mode);
    const result = await runHealthCheck(tenant.runtimeAgentId, { userId: null, kind: "system" }, { scheduled: true, skipSetupSync: true });
    expect(result.ok).toBe(true);
    expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBe(reason);
    await expect(ask()).rejects.toMatchObject({ code: "agent_unavailable", reason });
    expect(submissions()).toBe(submissionsBefore);
  });

  it.each(holds)("keeps history and refuses new turns for $status / $mode", async ({ status, mode, reason }) => {
    const saved = await database.withSystem((db) => db.query<{ id: string }>(
      `insert into chat_messages (conversation_id, org_id, role, content)
       values ($1, $2, 'assistant', 'Previously saved answer') returning id`,
      [tenant.conversationId, tenant.org.id],
    ));
    const counts = () => database.withSystem(async (db) => (await db.query(
      `select (select count(*) from chat_messages where org_id = $1) as messages,
              (select count(*) from agent_runs where org_id = $1) as runs,
              (select count(*) from usage_events where org_id = $1) as usage`,
      [tenant.org.id],
    )).rows[0]);
    const before = await counts();
    const requests = mock.requests.length;
    await setHold(status, mode);
    const page = await getGrowthPartnerConversationPage(tenant.ownerCtx);
    expect(page?.conversation.sendBlocker).toBe(reason);
    expect(page?.messages.some((m) => m.id === saved.rows[0].id)).toBe(true);
    const matches = await searchGrowthPartnerConversation(tenant.ownerCtx, "Previously saved answer");
    expect(matches.some((m) => m.id === saved.rows[0].id)).toBe(true);
    await expect(ask()).rejects.toMatchObject({ code: "agent_unavailable", reason });
    expect(await counts()).toEqual(before);
    expect(mock.requests.length).toBe(requests);
  });

  it.each(holds)("rechecks $status / $mode after accepting a turn but before submitting to Hermes", async ({ status, mode, reason }) => {
    const start = mock.requests.length;
    const before = await countsForPartner();
    mock.setInventory(PROFILE, { delayMs: 300 });
    const runId = await ask();
    await vi.waitFor(() => expect(mock.requests.slice(start).some((r) => r.path === "/v1/tools")).toBe(true));
    await setHold(status, mode);
    const stream = await read(runId);
    expect(stream).toContain("event: error");
    expect(stream).toContain(reason);
    expect(await stored(runId)).toMatchObject({ status: "failed", run_status: "failed", error_code: reason, input_tokens: null });
    expect((await countsForPartner()).agentMessages).toBe(before.agentMessages);
    expect(submissions()).toBe(submissionsBefore);
  });

  it("keeps a workspace automation pause separate from a Partner hold", async () => {
    await database.withSystem((db) => db.query(
      "insert into automation_pauses (org_id, scope, active) values ($1, 'agency', true)", [tenant.org.id],
    ));
    try {
      expect((await getGrowthPartnerConversationPage(tenant.ownerCtx))?.conversation.sendBlocker).toBeNull();
      expect(await read(await ask())).toContain("event: done");
      expect(submissions() - submissionsBefore).toBe(1);
    } finally {
      await database.withSystem((db) => db.query("delete from automation_pauses where org_id = $1 and scope = 'agency'", [tenant.org.id]));
    }
  });
});

describe("Growth Partner chat recovery", () => {
  it("delivers one saved answer through the API and browser decoder after disconnecting on acceptance", async () => {
    const context = vi.spyOn(workspace, "requireWorkforceContextOrThrow").mockResolvedValue(tenant.ownerCtx);
    const content = "Can you explain how the AI Growth Partner helps a team?";
    const answer = "Review Café Sol’s estimate before following up.";
    script = { steps: [{ wait: 35 }, { delta: answer }], output: answer };
    const body = {
      role: "growth_partner", conversationId: tenant.conversationId, expectedViewerId: tenant.ownerCtx.user.id,
      clientMessageId: crypto.randomUUID(), content,
    };
    const post = () => postChat(new Request("https://portal.example.test/api/chat/send", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const response = await post();
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const stream = readGrowthPartnerEvents(response);
    const first = await stream.next();
    if (first.done || first.value.type !== "ready") throw new Error("Missing accepted turn");
    const { runId, assistantMessageId, userMessageId } = first.value;
    await stream.return(undefined);
    const resume = () => getStream(new Request(`https://portal.example.test/api/chat/runs/${runId}/stream`), {
      params: Promise.resolve({ runId }),
    });
    context.mockResolvedValueOnce(teammate);
    expect((await resume()).status).toBe(404);
    const events = [];
    for await (const event of readGrowthPartnerEvents(await resume())) events.push(event);
    expect(events.at(0)).toMatchObject({ type: "ready", runId, assistantMessageId, userMessageId });
    expect(events.at(-1)).toMatchObject({ type: "done", content: answer });
    expect(await stored(runId)).toMatchObject({ id: assistantMessageId, content: answer, run_status: "completed" });
    const replay = await post();
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ reason: "message_already_saved", userMessageId });
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it.each(["disconnect", "premature EOF", "gateway outage"])("recovers the accepted answer after %s without submitting twice", async (failure) => {
    let accepted = "";
    let attempts = 0;
    const reads = simulateReads((runId) => {
      accepted = runId;
      if (failure === "disconnect") throw new TypeError("fixture connection reset");
      if (failure === "gateway outage") return new Response(null, { status: 503 });
      return new Response('event: message.delta\ndata: {"delta":"Preview only"}\n\n');
    }, (runId) => {
      if (failure === "disconnect" && ++attempts === 1) return new Response(null, { status: 502 });
      return Response.json({ run_id: runId, status: "completed", output: "Recovered answer", usage: { input_tokens: 3, output_tokens: 5 } });
    });
    const runId = await ask();
    expect(await read(runId)).toContain("event: done");
    expect(await stored(runId)).toMatchObject({ content: "Recovered answer", status: "complete", run_status: "completed", input_tokens: 3 });
    expect(reads).toEqual(failure === "disconnect" ? [accepted, accepted] : [accepted]);
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it("keeps the original execution alive after the browser disconnects", async () => {
    script = { steps: [{ wait: 30 }, { delta: "Saved in background" }] };
    const runId = await ask();
    await hub.sseStream(runId, tenant.ownerCtx)!.cancel();
    expect(lifecycle.after).toHaveBeenCalledOnce();
    await lifecycle.after.mock.calls[0][0]();
    expect(await stored(runId)).toMatchObject({ status: "complete", content: "Saved in background" });
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it("does not recover a different run's event or expose its content", async () => {
    const reads = simulateReads(() => completed("Wrong workspace", "other"));
    const runId = await ask();
    const stream = await read(runId);
    expect(stream).toContain("event: error");
    expect(stream).not.toContain("Wrong workspace");
    expect(await stored(runId)).toMatchObject({ content: "", status: "failed" });
    expect(reads).toEqual([]);
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it("does not turn a partial draft into a completed answer when no final text was saved", async () => {
    simulateReads(() => new Response('event: message.delta\ndata: {"delta":"Preview"}\n\n'), () => Response.json({ status: "completed" }));
    const runId = await ask();
    expect(await read(runId)).toContain("empty_response");
    expect(await stored(runId)).toMatchObject({ content: "", status: "failed", error_code: "empty_response" });
  });

  it("stops during inventory verification without submitting a run", async () => {
    const start = mock.requests.length;
    mock.setInventory(PROFILE, { delayMs: 300 });
    const runId = await ask();
    await vi.waitFor(() => expect(mock.requests.slice(start).some((r) => r.path === "/v1/tools")).toBe(true));
    await stopChatRun(tenant.ownerCtx, runId);
    expect(await read(runId)).toContain("event: cancelled");
    expect(await stored(runId)).toMatchObject({ status: "cancelled", run_status: "cancelled" });
    expect(submissions()).toBe(submissionsBefore);
  });

  it("preserves a cancellation processed on a different server when a completion arrives late", async () => {
    let runId = "";
    vi.spyOn(hub, "abortChannel").mockReturnValueOnce(false);
    simulateReads(async (providerId) => {
      await stopChatRun(tenant.ownerCtx, runId);
      return completed("Late answer", providerId);
    });
    runId = await ask();
    const stream = await read(runId);
    expect(stream).toContain("event: cancelled");
    expect(stream).not.toContain("Late answer");
    expect(await stored(runId)).toMatchObject({ status: "cancelled", run_status: "cancelled", content: "" });
  });

  it("attaches token usage to this turn even when a teammate starts a newer turn", async () => {
    let newer = "";
    simulateReads(async (providerId) => {
      newer = await database.withSystem((db) => recordUsage(db, {
        orgId: tenant.org.id, userId: teammateId, agentId: tenant.runtimeAgentId, kind: "agent_message",
      }));
      return completed("Counted answer", providerId);
    });
    const runId = await ask();
    expect(await read(runId)).toContain("event: done");
    const usage = await database.withSystem((db) => db.query(
      "select id, user_id, input_tokens, output_tokens from usage_events where org_id = $1 and (id = $2 or input_tokens = 7)",
      [tenant.org.id, newer],
    ));
    expect(usage.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ user_id: tenant.owner.id, input_tokens: 7, output_tokens: 5 }),
      expect.objectContaining({ id: newer, input_tokens: null, output_tokens: null }),
    ]));
  });

  it("retries the exact question once when the same sender has overlapping turns and two tabs", async () => {
    const original = "Can you explain how the AI Growth Partner helps a small team?";
    const newer = "Can you explain how the AI Growth Partner helps a larger team?";
    const [a, b] = await Promise.all([ask(original), ask(newer)]);
    await Promise.all([read(a), read(b)]);
    const message = await stored(a);
    const page = await getGrowthPartnerConversationPage(tenant.ownerCtx);
    const other = await getGrowthPartnerConversationPage(teammate);
    expect(page?.messages.find((item) => item.id === message.id)?.canControlRun).toBe(true);
    expect(other?.messages.find((item) => item.id === message.id)?.canControlRun).toBe(false);
    expect(page?.messages.filter((item) => item.role === "user").every((item) => item.runId === null)).toBe(true);

    const retry = (ctx = tenant.ownerCtx) => sendChatMessage(ctx, {
      agentRole: "growth_partner", conversationId: tenant.conversationId, regenerateMessageId: message.id,
    });
    await expect(retry(teammate)).rejects.toMatchObject({ code: "not_found" });
    const attempts = await Promise.allSettled([retry(), retry()]);
    const accepted = attempts.filter((result) => result.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    expect(attempts.find((result) => result.status === "rejected")?.reason.code).toMatch(/conflict|not_found/);
    expect(await read(accepted[0].value.runId!)).toContain("event: done");
    expect([...mock.runs.values()].at(-1)?.body.input).toBe(original);
    expect(submissions() - submissionsBefore).toBe(3);
    expect((await stored(a)).status).toBe("superseded");
    expect((await stored(b)).status).toBe("complete");
    await expect(retry()).rejects.toMatchObject({ code: "not_found" });
  });

  it("preserves an older answer when no original question can be verified", async () => {
    const runId = await ask();
    await read(runId);
    const message = await stored(runId);
    await database.withSystem((db) => db.query("update chat_messages set run_id = null where run_id = $1 and role = 'user'", [runId]));
    await expect(sendChatMessage(tenant.ownerCtx, {
      agentRole: "growth_partner", conversationId: tenant.conversationId, regenerateMessageId: message.id,
    })).rejects.toThrow(/Send your question as a new message/);
    expect(await stored(runId)).toEqual(message);
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it("acknowledges a replay only for the exact saved question and sender, with one dispatch", async () => {
    const body = { agentRole: "growth_partner" as const, conversationId: tenant.conversationId,
      content: "Can you explain how the AI Growth Partner helps a team?", clientMessageId: crypto.randomUUID() };
    const send = () => sendChatMessage(tenant.ownerCtx, body);
    const attempts = await Promise.allSettled([send(), send()]);
    const accepted = attempts.filter((result) => result.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    expect(attempts.find((result) => result.status === "rejected")?.reason).toMatchObject({
      code: "conflict", reason: "message_already_saved", conversationId: tenant.conversationId,
      clientMessageId: body.clientMessageId, userMessageId: accepted[0].value.userMessageId,
    });
    await read(accepted[0].value.runId!);
    const mismatches = await Promise.allSettled([
      sendChatMessage(tenant.ownerCtx, { ...body, content: "This is a later edit." }),
      sendChatMessage(teammate, body),
    ]);
    for (const attempt of mismatches) {
      expect(attempt.status).toBe("rejected");
      if (attempt.status !== "rejected") continue;
      expect(attempt.reason.code).toBe("conflict");
      expect(attempt.reason).not.toHaveProperty("reason");
      expect(attempt.reason).not.toHaveProperty("userMessageId");
    }
    expect(submissions() - submissionsBefore).toBe(1);
  });

  it("never announces success if the terminal transaction failed", async () => {
    simulateReads((providerId) => {
      vi.spyOn(database, "withSystem").mockRejectedValueOnce(new Error("simulated database interruption"));
      return completed("Unconfirmed answer", providerId);
    });
    const runId = await ask();
    const stream = await read(runId);
    expect(stream).toContain("persistence_unconfirmed");
    expect(stream).not.toMatch(/event: done|simulated database interruption|Unconfirmed answer/);
    expect(submissions() - submissionsBefore).toBe(1);
    // A serverless instance can disappear before the transaction is saved. Opening the
    // verified thread after the recovery deadline must settle both rows together.
    await database.withSystem((db) => db.query("update agent_runs set started_at = now() - interval '60 minutes' where id = $1", [runId]));
    await getGrowthPartnerConversationPage(tenant.ownerCtx);
    expect(await stored(runId)).toMatchObject({ status: "failed", run_status: "interrupted", error_code: "interrupted" });
  });

  it("stops an unexpected approval on a no-tools run without creating an actionable request", async () => {
    script = { steps: [{ approval: "unavailable_action" }, { delta: "Untrusted result" }] };
    const runId = await ask();
    const stream = await read(runId);
    expect(stream).toContain("tool_scope_violation");
    expect(stream).not.toMatch(/event: approval|unavailable_action|Untrusted result/);
    expect(await stored(runId)).toMatchObject({ status: "failed", error_code: "tool_scope_violation" });
    const requests = await database.withSystem((db) => db.query("select id from approval_requests where org_id = $1", [tenant.org.id]));
    expect(requests.rows).toEqual([]);
  });
});
