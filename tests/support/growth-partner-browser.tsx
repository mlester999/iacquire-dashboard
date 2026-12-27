// Local-only browser fixture. The build alias in scripts/growth-partner-browser-qa.mjs
// replaces server actions. All message traffic uses this in-memory stream.
import * as React from "react";
import { createRoot } from "react-dom/client";
import { PermanentGrowthPartnerConversation } from "@/components/growth-partner/permanent-conversation";

type Page = NonNullable<React.ComponentProps<typeof PermanentGrowthPartnerConversation>["initial"]>;
type Message = Page["messages"][number];
const today = new Date().toISOString();
const viewerId = "local-reviewer";
const conversationId = "local-thread";
const data: Page = {
  conversation: { id: conversationId, title: "AI Growth Partner", lastMessageAt: null, createdAt: today, sendBlocker: "setup" },
  messages: [], hasMore: false, nextCursor: null,
};
const requests: string[] = [];
let active: ReadableStreamDefaultController<Uint8Array> | undefined;
let current: Message | undefined;
let changed = false;
let connectionBlocked = false;
let stops = 0;
let reads = 0;
const bytes = new TextEncoder();

function emit(event: object) {
  if (!active) throw new Error("The test stream has closed");
  const packet = bytes.encode("data: " + JSON.stringify(event) + "\r\n\r\n");
  // Split a UTF-8 codepoint and the SSE boundary, just as a network transport can.
  const split = packet.findIndex((byte) => byte >= 192);
  const first = split < 0 ? 5 : split + 1;
  active.enqueue(packet.slice(0, first));
  active.enqueue(packet.slice(first, -1));
  active.enqueue(packet.slice(-1));
}

const simulator = {
  counts: () => ({ sends: requests.length, stops, reads }),
  refresh: () => {
    reads++;
    if (changed) return { ok: false, code: "conflict" };
    data.conversation.sendBlocker = connectionBlocked ? "connection" : null;
    return { ok: true, data: structuredClone(data) };
  },
  approvePrompt: () => emit({ type: "approval", approvalId: "local-approval", title: "Review follow-up plan" }),
  finish: (dropped: boolean) => {
    if (!active || !current) throw new Error("No active turn");
    const content = dropped
      ? "The saved reply is available again. No second request was made."
      : "Start with **Riverstone Café**. They asked for an estimate yesterday. Review the draft before sending it.";
    Object.assign(current, { status: "complete", content, workJobId: "local-work" });
    if (dropped) active.error(new Error("Synthetic connection loss after save"));
    else {
      emit({ type: "done", content });
      active.close();
    }
    active = undefined;
  },
  setConnectionBlocked: (value: boolean) => { connectionBlocked = value; },
  changeWorkspace: () => { changed = true; },
};
Object.assign(window, { partnerSimulation: simulator });

window.fetch = async (input, init) => {
  const path = String(input);
  if (path === "/api/chat/runs/" + current?.runId + "/stop" && current && active && init?.method === "POST") {
    stops++;
    Object.assign(current, { status: "cancelled", content: "" });
    // A second server can confirm Stop without closing the first stream.
    return Response.json({ ok: true });
  }
  if (path !== "/api/chat/send" || init?.method !== "POST" || typeof init.body !== "string") {
    throw new Error("Unexpected request in the local chat fixture");
  }
  const request = JSON.parse(init.body);
  if (request.role !== "growth_partner" || request.conversationId !== conversationId || request.expectedViewerId !== viewerId
    || !request.clientMessageId || requests.includes(request.clientMessageId) || !request.content) throw new Error("Unexpected turn identity");
  requests.push(request.clientMessageId);
  const index = requests.length;
  const base = {
    createdAt: new Date(Date.now() + index * 5).toISOString(), status: "complete" as const,
    errorCode: null, workJobRunning: false, evidence: null, workJobId: null, authorLabel: null, authorUserId: null,
  };
  const user: Message = {
    ...base, id: "user-" + index, role: "user", authorUserId: viewerId, authorLabel: "You", runId: null, content: request.content,
  };
  const answer: Message = {
    ...base, id: "reply-" + index, createdAt: new Date(Date.parse(base.createdAt) + 1).toISOString(),
    role: "assistant", status: "streaming", runId: "run-" + index, content: "", canControlRun: true,
    evidence: { v: 1, class: "model_response" },
  };
  data.messages.push(user, answer);
  current = answer;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      active = controller;
      emit({ type: "ready", userMessageId: user.id, assistantMessageId: answer.id, runId: answer.runId, conversationId, evidence: answer.evidence });
      if (connectionBlocked) {
        Object.assign(answer, { status: "failed", errorCode: "partner_connection_required", retryable: true });
        emit({ type: "error", code: "partner_connection_required", retryable: true,
          message: "Your question is saved. Check the Partner connection before retrying." });
        controller.close();
        active = undefined;
        return;
      }
      emit({ type: "delta", text: "Reviewing Riverstone Café…" });
      emit({ type: "activity", label: "Checking your open follow-ups" });
    },
    cancel() { if (current === answer) active = undefined; },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
};

createRoot(document.getElementById("root")!).render(
  <main className="mx-auto max-w-6xl p-4 sm:p-8">
    <p className="mb-5 text-[13px] text-muted">Local simulation · Brightside Roofing · Sample contacts</p>
    <PermanentGrowthPartnerConversation
      initial={structuredClone(data)} workspaceId="local-workspace" viewerId={viewerId} timeZone="UTC" nowIso={today}
      access={{ followUps: true, appointments: true, activity: true, approvals: true }}
    />
  </main>,
);
