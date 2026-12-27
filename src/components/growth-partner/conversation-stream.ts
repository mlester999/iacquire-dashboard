import type { ChatStreamEvent } from "@/server/chat/hub";
import { parseEvidenceMarker } from "@/lib/evidence-class";

// The portal writes a keepalive every 15 seconds. Time out a silent transport,
// never a long-running model turn that is still receiving bytes.
export const CHAT_IDLE_MS = 45_000;
export class ConversationIdleTimeout extends Error {}

export async function waitForConversationData<T>(pending: Promise<T>, timeoutMs = CHAT_IDLE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConversationIdleTimeout()), timeoutMs);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// The hub can send progress and approval events between text chunks. Decode the
// wire format explicitly so a bad frame never replaces a saved message.
function parseFrame(data: string): ChatStreamEvent | null {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(data);
  } catch {
    return null;
  }
  if (!event || typeof event !== "object") return null;
  switch (event.type) {
    case "ready": {
      const { conversationId, userMessageId, assistantMessageId, runId } = event;
      if (!conversationId || typeof conversationId !== "string"
        || (userMessageId !== null && typeof userMessageId !== "string")
        || !assistantMessageId || typeof assistantMessageId !== "string"
        || !runId || typeof runId !== "string") return null;
      return {
        type: "ready", conversationId, userMessageId, assistantMessageId, runId,
        evidence: parseEvidenceMarker(event.evidence) ?? undefined,
      };
    }
    case "activity":
      return typeof event.label === "string" ? { type: "activity", label: event.label } : null;
    case "approval":
      return typeof event.approvalId === "string" && typeof event.title === "string"
        ? { type: "approval", approvalId: event.approvalId, title: event.title }
        : null;
    case "snapshot":
    case "cancelled":
      return typeof event.content === "string" ? { type: event.type, content: event.content } : null;
    case "delta":
      return typeof event.text === "string" ? { type: "delta", text: event.text } : null;
    case "done":
      return typeof event.content === "string"
        ? { type: "done", content: event.content, evidence: parseEvidenceMarker(event.evidence) ?? undefined }
        : null;
    case "error":
      return typeof event.code === "string" && typeof event.message === "string"
        ? { type: "error", code: event.code, message: event.message, retryable: event.retryable === true }
        : null;
    default:
      return null;
  }
}

export async function* readGrowthPartnerEvents(response: Response, signal?: AbortSignal): AsyncGenerator<ChatStreamEvent> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const release = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", release, { once: true });
  let buffer = "";
  try {
    while (true) {
      signal?.throwIfAborted();
      // Count raw bytes here. A keepalive comment does not produce a chat event.
      const { value, done } = await waitForConversationData(reader.read());
      signal?.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const event = parseFrame(data);
        if (event) yield event;
      }
    }
  } finally {
    // Releasing the HTTP stream does not request cancellation of the saved run.
    signal?.removeEventListener("abort", release);
    release();
    reader.releaseLock();
  }
}
