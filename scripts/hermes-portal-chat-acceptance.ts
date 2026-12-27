import { readGrowthPartnerEvents } from "@/components/growth-partner/conversation-stream";
import { getGrowthPartnerConversationPage } from "@/server/ai-growth-partner/service";
import { sseStream } from "@/server/chat/hub";
import { sendChatMessage } from "@/server/chat/service";
import type { OrgContext } from "@/server/tenancy/context";

// The isolated acceptance model selects the reply from the profile's system
// context. Both owners ask the exact same question, with no business identifiers.
const question = "Can you explain how the AI Growth Partner helps a small service team? Give one practical example.";
const examples = {
  roofing: "I can help your team prepare questions for a roof inspection.",
  plumbing: "I can help your team prepare questions for a drain inspection.",
};

export async function verifySyntheticPortalReply(ctx: OrgContext, business: keyof typeof examples) {
  if (process.env.NODE_ENV !== "test" || process.env.DATABASE_DRIVER !== "pglite-memory" ||
      process.env.SECRET_STORE !== "test-memory" || process.env.DATABASE_URL) {
    throw new Error("isolated_chat_fixture_required");
  }
  const before = await getGrowthPartnerConversationPage(ctx);
  if (!before || before.conversation.sendBlocker) return "unavailable";
  const conversationId = before.conversation.id;
  const turn = await sendChatMessage(ctx, {
    agentRole: "growth_partner", conversationId, content: question, clientMessageId: crypto.randomUUID(),
  });
  if (!turn.runId || !turn.userMessageId || turn.jobId || turn.conversationId !== conversationId) return "no_chat_run";
  const stream = sseStream(turn.runId, ctx);
  if (!stream) return "no_stream";
  let acknowledged = false;
  let provisional = "";
  let complete = false;
  for await (const event of readGrowthPartnerEvents(new Response(stream), AbortSignal.timeout(90_000))) {
    if (complete) return "incomplete";
    if (event.type === "ready") {
      if (acknowledged || event.conversationId !== conversationId || event.runId !== turn.runId ||
          event.assistantMessageId !== turn.assistantMessageId || event.userMessageId !== turn.userMessageId) return "history_mismatch";
      acknowledged = true;
      continue;
    }
    if (!acknowledged) return "incomplete";
    if (event.type === "snapshot") provisional = event.content;
    if (event.type === "delta") provisional += event.text;
    if (!examples[business].startsWith(provisional.trim())) return "unexpected_reply";
    if (event.type === "error" || event.type === "cancelled" || event.type === "approval") return "incomplete";
    if (event.type === "done") {
      if (event.content.trim() !== examples[business]) return "unexpected_reply";
      complete = true;
    }
  }
  if (!complete) return "incomplete";
  const after = await getGrowthPartnerConversationPage(ctx, undefined, conversationId);
  const saved = after?.messages.find((m) => m.id === turn.assistantMessageId);
  const original = after?.messages.find((m) => m.id === turn.userMessageId);
  if (original?.role !== "user" || original.content !== question || original.authorUserId !== ctx.user.id ||
      saved?.role !== "assistant" || saved.status !== "complete" || saved.runId !== turn.runId ||
      saved.content.trim() !== examples[business]) return "history_mismatch";
  return "verified";
}
