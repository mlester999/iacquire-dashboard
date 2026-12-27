import { afterEach, describe, expect, it, vi } from "vitest";
import { getRunStatus, normalizeEvent, readSse, streamRunEvents } from "@/server/integrations/hermes/client";

const conn = { baseUrl: "http://127.0.0.1:9999", profile: "synthetic", apiKey: "fixture" };
const encoder = new TextEncoder();

afterEach(() => vi.restoreAllMocks());

describe("Hermes chat wire format", () => {
  it("recovers event names, multiline payloads and Unicode even when each byte arrives separately", async () => {
    const bytes = encoder.encode([
      ": comment", "event: message.delta", 'data: {"delta":', 'data: "café ☕"}', "",
      "event: run.completed", 'data: {"output":"answer"}', "", "",
    ].join("\r\n"));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const events = [];
    for await (const raw of readSse(body)) events.push(normalizeEvent(raw));
    expect(events).toEqual([{ type: "delta", text: "café ☕" }, { type: "completed", output: "answer", usage: null }]);
  });

  it("releases the upstream response when the consumer finishes before the socket closes", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: run.completed\ndata: {"output":"answer"}\n\n'));
      },
      cancel,
    });
    for await (const event of readSse(body)) {
      expect(normalizeEvent(event)?.type).toBe("completed");
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("rejects a different run's content on both event and status paths", async () => {
    const payload = { run_id: "different", status: "completed", output: "unrelated answer" };
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(`event: run.completed\ndata: ${JSON.stringify(payload)}\n\n`))
      .mockResolvedValueOnce(Response.json(payload));
    const events = streamRunEvents(conn, "expected", new AbortController().signal);
    await expect(events.next()).rejects.toMatchObject({ kind: "bad_response" });
    await expect(getRunStatus(conn, "expected")).rejects.toMatchObject({ kind: "bad_response" });
  });
});
