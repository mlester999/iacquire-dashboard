import "server-only";
import type { EvidenceMarker } from "@/lib/evidence-class";

export type ChatStreamEvent =
  // `evidence` is the marker already stored on the reply's row, so the bubble can show what kind of reply it is while it streams.
  | { type: "ready"; conversationId: string; userMessageId: string | null; assistantMessageId: string; runId: string; evidence?: EvidenceMarker }
  | { type: "snapshot"; content: string }
  | { type: "activity"; label: string }
  | { type: "delta"; text: string }
  | { type: "approval"; approvalId: string; title: string }
  // `evidence` is sent only when the finished reply's marker changed (an unbacked action claim), so the bubble shows it without a reload.
  | { type: "done"; content: string; evidence?: EvidenceMarker }
  | { type: "cancelled"; content: string }
  | { type: "error"; code: string; message: string; retryable: boolean };

type Listener = (event: ChatStreamEvent) => void;

// A single account can switch workspaces while a response is still streaming.
interface ChannelOwner {
  user: { id: string };
  org: { orgId: string };
}

interface Channel {
  ready: Extract<ChatStreamEvent, { type: "ready" }> | null;
  content: string;
  activity: string | null;
  terminal: ChatStreamEvent | null;
  listeners: Set<Listener>;
  abort: AbortController | null;
  ownerUserId: string;
  orgId: string;
  finishedAt: number | null;
}

const g = globalThis as unknown as { __iaqChatHub?: Map<string, Channel> };
const channels: Map<string, Channel> = (g.__iaqChatHub ??= new Map());
const RETAIN_MS = 10 * 60 * 1000;

function sweep() {
  const now = Date.now();
  for (const [id, ch] of channels) if (ch.finishedAt !== null && now - ch.finishedAt >= RETAIN_MS) channels.delete(id);
}

function ownedChannel(runId: string, owner: ChannelOwner) {
  const ch = channels.get(runId);
  if (!ch || ch.ownerUserId !== owner.user.id || ch.orgId !== owner.org.orgId) return null;
  if (ch.finishedAt !== null && Date.now() - ch.finishedAt >= RETAIN_MS) {
    channels.delete(runId);
    return null;
  }
  return ch;
}

export function openChannel(runId: string, owner: ChannelOwner, abort: AbortController) {
  sweep();
  channels.set(runId, { ready: null, content: "", activity: null, terminal: null, listeners: new Set(), abort, ownerUserId: owner.user.id, orgId: owner.org.orgId, finishedAt: null });
}

export function publish(runId: string, event: ChatStreamEvent) {
  const ch = channels.get(runId);
  if (!ch || ch.terminal) return;
  if (event.type === "ready") ch.ready = event;
  if (event.type === "delta") ch.content += event.text;
  if (event.type === "activity") ch.activity = event.label;
  if (event.type === "done" || event.type === "cancelled") ch.content = event.content;
  if (event.type === "done" || event.type === "cancelled" || event.type === "error") {
    ch.terminal = event;
    ch.finishedAt = Date.now();
    ch.abort = null;
  }
  for (const l of ch.listeners) {
    try {
      l(event);
    } catch {
      /* listener errors never break the run */
    }
  }
  if (ch.terminal) ch.listeners.clear();
}

/** Subscribes to a run, replaying the current state first. Only its owner in the same workspace may attach. */
export function subscribe(runId: string, owner: ChannelOwner, listener: Listener): (() => void) | null {
  const ch = ownedChannel(runId, owner);
  if (!ch) return null;
  return attach(ch, listener);
}

function attach(ch: Channel, listener: Listener) {
  if (ch.ready) listener(ch.ready);
  if (ch.content) listener({ type: "snapshot", content: ch.content });
  if (ch.activity && !ch.terminal) listener({ type: "activity", label: ch.activity });
  if (ch.terminal) {
    listener(ch.terminal);
    return () => undefined;
  }
  ch.listeners.add(listener);
  return () => ch.listeners.delete(listener);
}

export function abortChannel(runId: string, owner: ChannelOwner): boolean {
  const ch = ownedChannel(runId, owner);
  if (!ch?.abort) return false;
  ch.abort.abort(new Error("stopped_by_user"));
  return true;
}

/** Drop retained replies immediately when the owner removes their private conversation. */
export function forgetConversationChannels(conversationId: string, owner: ChannelOwner) {
  for (const [runId, ch] of channels) {
    if (ch.ready?.conversationId !== conversationId || ch.ownerUserId !== owner.user.id || ch.orgId !== owner.org.orgId) continue;
    ch.abort?.abort(new Error("stopped_by_user"));
    publish(runId, { type: "cancelled", content: "" });
    channels.delete(runId);
  }
}

export function isChannelActive(runId: string) {
  const ch = channels.get(runId);
  return Boolean(ch && !ch.terminal);
}

/** Server-sent events encoding for the browser. */
export function sseStream(runId: string, owner: ChannelOwner): ReadableStream<Uint8Array> | null {
  const ch = ownedChannel(runId, owner);
  if (!ch) return null;
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: ChatStreamEvent) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        if (event.type === "done" || event.type === "cancelled" || event.type === "error") {
          closed = true;
          if (keepAlive) clearInterval(keepAlive);
          queueMicrotask(() => {
            unsubscribe?.();
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          });
        }
      };
      unsubscribe = attach(ch, send);
      // A replay can finish synchronously, before there is a keepalive timer to clear.
      if (closed) return;
      keepAlive = setInterval(() => {
        if (!closed) controller.enqueue(encoder.encode(": keepalive\n\n"));
      }, 15000);
    },
    cancel() {
      // The browser went away. The run keeps going and is persisted server-side.
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      unsubscribe?.();
    },
  });
  return stream;
}
