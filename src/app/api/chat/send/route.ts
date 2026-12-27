import { NextResponse } from "next/server";
import { z } from "zod";
import { assertSameOrigin } from "@/server/auth/session";
import { requireWorkforceContextOrThrow } from "@/server/workforce/workspace-access";
import { sendChatMessage } from "@/server/chat/service";
import { SavedQuestionConflict } from "@/server/chat/saved-question-conflict";
import { sseStream } from "@/server/chat/hub";
import { toPublicError } from "@/server/errors";
import { readBoundedJson } from "@/server/security/bounded-body";
import { AGENT_ROLE_KEYS, AI_GROWTH_PARTNER_ROLE_KEY } from "@/lib/agents";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Allow all 8,000 UTF-16 code units to be JSON-escaped, plus IDs and envelope.
const MAX_BODY_BYTES = 52 * 1024;
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const bodySchema = z.object({
  role: z.enum([...AGENT_ROLE_KEYS, AI_GROWTH_PARTNER_ROLE_KEY]),
  expectedViewerId: uuid.optional(),
  expectedPreviewId: uuid.nullish(),
  conversationId: uuid.nullish(),
  content: z.string().max(8000).optional(),
  clientMessageId: z.string().max(64).optional(),
  regenerateMessageId: uuid.optional(),
});

export async function POST(req: Request) {
  try {
    await assertSameOrigin();
    const ctx = await requireWorkforceContextOrThrow("agents.use");
    const parsed = bodySchema.safeParse(await readBoundedJson(req, MAX_BODY_BYTES));
    if (!parsed.success) return NextResponse.json({ error: "Invalid request.", code: "invalid_input" }, { status: 400 });
    if (parsed.data.expectedViewerId && parsed.data.expectedViewerId !== ctx.user.id) {
      return NextResponse.json({ error: "Your account changed. Refresh this conversation before sending.", code: "conflict", reason: "viewer_changed" }, { status: 409 });
    }
    const result = await sendChatMessage(ctx, {
      agentRole: parsed.data.role,
      conversationId: parsed.data.conversationId ?? null,
      content: parsed.data.content,
      clientMessageId: parsed.data.clientMessageId,
      expectedPreviewId: parsed.data.expectedPreviewId,
      regenerateMessageId: parsed.data.regenerateMessageId,
    });
    if (!result.runId) return NextResponse.json(result);
    const stream = sseStream(result.runId, ctx);
    if (!stream) return NextResponse.json(result);
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (err) {
    if (err instanceof SavedQuestionConflict) {
      return NextResponse.json({
        code: err.code, reason: err.reason, error: err.message,
        conversationId: err.conversationId, clientMessageId: err.clientMessageId, userMessageId: err.userMessageId,
      }, { status: err.status });
    }
    const e = toPublicError(err);
    return NextResponse.json({ error: e.message, code: e.code, retryAfterSeconds: e.retryAfterSeconds }, { status: e.status });
  }
}
