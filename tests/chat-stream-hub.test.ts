import { afterEach, describe, expect, it, vi } from "vitest";
import { abortChannel, forgetConversationChannels, openChannel, publish, sseStream, subscribe } from "@/server/chat/hub";

const owner = { user: { id: "sender" }, org: { orgId: "first" } };

function start() {
  const runId = crypto.randomUUID();
  const abort = new AbortController();
  openChannel(runId, owner, abort);
  publish(runId, { type: "ready", runId, conversationId: "conversation", userMessageId: "question", assistantMessageId: "reply" });
  return { runId, abort };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("chat stream ownership and replay", () => {
  it("requires the same user and active workspace for reattachment and cancellation", () => {
    const { runId, abort } = start();
    for (const other of [
      { ...owner, user: { id: "teammate" } },
      { ...owner, org: { orgId: "second" } },
    ]) {
      const listener = vi.fn();
      expect(subscribe(runId, other, listener)).toBeNull();
      expect(listener).not.toHaveBeenCalled();
      expect(sseStream(runId, other)).toBeNull();
      expect(abortChannel(runId, other)).toBe(false);
    }
    expect(sseStream("unknown", owner)).toBeNull();
    expect(abort.signal.aborted).toBe(false);
    expect(abortChannel(runId, owner)).toBe(true);
    expect(abort.signal.aborted).toBe(true);
    publish(runId, { type: "cancelled", content: "" });
  });

  it("releases disconnected browsers while allowing the accepted run to complete and replay", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { runId, abort } = start();
    const original = sseStream(runId, owner)!;
    expect(vi.getTimerCount()).toBe(1);
    await original.cancel();
    expect(abort.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    publish(runId, { type: "delta", text: "First draft" });
    const live = new Response(sseStream(runId, owner)).text();
    publish(runId, { type: "done", content: "Final answer" });
    expect(await live).toContain("First draft");
    expect(vi.getTimerCount()).toBe(0);

    publish(runId, { type: "delta", text: "Stale" });
    const replay = await new Response(sseStream(runId, owner)).text();
    expect(replay).toContain("event: done");
    expect(replay).toContain("Final answer");
    expect(replay).not.toMatch(/First draft|Stale/);
    expect(vi.getTimerCount()).toBe(0);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
    expect(sseStream(runId, owner)).toBeNull();
  });

  it("drops retained replies and closes a live connection when the owner deletes a private thread", async () => {
    const finished = start();
    publish(finished.runId, { type: "done", content: "Old text" });
    const live = start();
    const body = new Response(sseStream(live.runId, owner)).text();
    forgetConversationChannels("conversation", { ...owner, org: { orgId: "second" } });
    expect(live.abort.signal.aborted).toBe(false);
    forgetConversationChannels("conversation", owner);
    expect(live.abort.signal.aborted).toBe(true);
    expect(await body).toContain("event: cancelled");
    expect(sseStream(finished.runId, owner)).toBeNull();
    expect(sseStream(live.runId, owner)).toBeNull();
  });
});
