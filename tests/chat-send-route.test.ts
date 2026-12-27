import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as send } from "@/app/api/chat/send/route";
import { POST as stop } from "@/app/api/chat/runs/[runId]/stop/route";
import { GET as stream } from "@/app/api/chat/runs/[runId]/stream/route";
import { openChannel, publish } from "@/server/chat/hub";
import { SavedQuestionConflict } from "@/server/chat/saved-question-conflict";
import { AppError } from "@/server/errors";

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  send: vi.fn(),
  stop: vi.fn(),
  sameOrigin: vi.fn(),
}));
vi.mock("@/server/auth/session", () => ({ assertSameOrigin: mocks.sameOrigin }));
vi.mock("@/server/workforce/workspace-access", () => ({ requireWorkforceContextOrThrow: mocks.context }));
vi.mock("@/server/chat/service", () => ({ sendChatMessage: mocks.send, stopChatRun: mocks.stop }));

const viewer = { user: { id: crypto.randomUUID() }, org: { orgId: crypto.randomUUID() } };
const turn = { role: "growth_partner", conversationId: crypto.randomUUID(), content: "How should I prioritize my week?" };
const request = (body: object) => new Request("https://chat.example.test/api/chat/send", { method: "POST", body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mockResolvedValue(viewer);
  mocks.send.mockResolvedValue({ conversationId: turn.conversationId, runId: null });
});

describe("chat session and request guards", () => {
  it("acknowledges only verified duplicate questions and never echoes the question itself", async () => {
    const clientMessageId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    mocks.send.mockRejectedValueOnce(new SavedQuestionConflict(turn.conversationId, clientMessageId, userMessageId));
    const duplicate = await send(request({ ...turn, clientMessageId, expectedViewerId: viewer.user.id }));
    expect(duplicate.status).toBe(409);
    const body = await duplicate.json();
    expect(body).toMatchObject({
      code: "conflict", reason: "message_already_saved", conversationId: turn.conversationId, clientMessageId, userMessageId,
    });
    expect(JSON.stringify(body)).not.toContain(turn.content);
    mocks.send.mockRejectedValueOnce(new AppError("conflict", "This message was already sent."));
    const mismatch = await send(request({ ...turn, clientMessageId, content: "Edited question" }));
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ code: "conflict", error: "This message was already sent." });
  });

  it("refuses a stale tab before a turn is attributed to a different account", async () => {
    const response = await send(request({ ...turn, expectedViewerId: crypto.randomUUID() }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "conflict", reason: "viewer_changed" });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("allows the current account and legacy requests while passing only server-resolved identity", async () => {
    for (const body of [turn, { ...turn, expectedViewerId: viewer.user.id }]) {
      expect((await send(request(body))).status).toBe(200);
      expect(mocks.send).toHaveBeenLastCalledWith(viewer, expect.objectContaining({ agentRole: turn.role, conversationId: turn.conversationId }));
      expect(mocks.send.mock.calls.at(-1)?.[1]).not.toHaveProperty("expectedViewerId");
    }
  });

  it("bounds undeclared request bodies and validates identifiers before dispatch", async () => {
    expect((await send(request({ ...turn, ignored: "x".repeat(60 * 1024) }))).status).toBe(400);
    expect((await send(request({ ...turn, conversationId: "-".repeat(36) }))).status).toBe(400);
    expect((await stop(request({}), { params: Promise.resolve({ runId: "-".repeat(36) }) })).status).toBe(404);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("returns the same 404 for a missing response and a response in another workspace", async () => {
    const runId = crypto.randomUUID();
    const params = Promise.resolve({ runId });
    const missing = await stream(request({}), { params });
    openChannel(runId, { ...viewer, org: { orgId: crypto.randomUUID() } }, new AbortController());
    publish(runId, { type: "done", content: "Unrelated reply" });
    const elsewhere = await stream(request({}), { params });
    expect([missing.status, elsewhere.status]).toEqual([404, 404]);
    expect(await missing.json()).toEqual(await elsewhere.json());
  });
});
