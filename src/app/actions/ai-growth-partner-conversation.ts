"use server";

import { getGrowthPartnerConversationPage, searchGrowthPartnerConversation } from "@/server/ai-growth-partner/service";
import { actionError, AppError } from "@/server/errors";
import { requireOrgContext } from "@/server/tenancy/context";
import { z } from "zod";

const cursorSchema = z.object({
  createdAt: z.string().datetime({ offset: true }),
  id: z.string().uuid(),
}).strict();
const beforeSchema = z.union([z.string().datetime({ offset: true }), cursorSchema]);

function serializeCursor(cursor: { createdAt: Date | string; id: string } | null) {
  if (!cursor) return null;
  return {
    id: cursor.id,
    createdAt: cursor.createdAt instanceof Date ? cursor.createdAt.toISOString() : new Date(cursor.createdAt).toISOString(),
  };
}

const scopeSchema = z.object({
  workspaceId: z.string().uuid(),
  viewerId: z.string().uuid(),
  conversationId: z.string().uuid(),
}).strict();

export type ConversationReadScope = z.infer<typeof scopeSchema>;

// The active account or workspace can change in another tab. The displayed
// identity is a consistency check only, never a source of authorization.
async function requireDisplayedWorkspace(scope: ConversationReadScope) {
  const ctx = await requireOrgContext();
  if (ctx.org.kind !== "client") throw new AppError("forbidden", "The AI Growth Partner is available in client workspaces.");
  const expected = scopeSchema.safeParse(scope);
  if (!expected.success || ctx.org.orgId !== expected.data.workspaceId || ctx.user.id !== expected.data.viewerId) {
    throw new AppError("conflict", "The workspace or account changed. Reload this page before continuing.");
  }
  return ctx;
}

export async function refreshGrowthPartnerConversationAction(scope: ConversationReadScope) {
  try {
    const ctx = await requireDisplayedWorkspace(scope);
    const data = await getGrowthPartnerConversationPage(ctx, undefined, scope.conversationId);
    if (!data) throw new AppError("not_found", "The permanent AI Growth Partner conversation is not connected.");
    return {
      ok: true as const,
      data: {
        conversation: {
          ...data.conversation,
          lastMessageAt: data.conversation.lastMessageAt?.toISOString() ?? null,
          createdAt: data.conversation.createdAt.toISOString(),
        },
        messages: data.messages.map((message) => ({ ...message, createdAt: message.createdAt.toISOString() })),
        hasMore: data.hasMore,
        nextCursor: serializeCursor(data.nextCursor),
      },
    };
  } catch (err) {
    return actionError(err);
  }
}

export async function loadOlderGrowthPartnerMessagesAction(before: string | { createdAt: string; id: string }, scope: ConversationReadScope) {
  try {
    const ctx = await requireDisplayedWorkspace(scope);
    const parsedBefore = beforeSchema.safeParse(before);
    if (!parsedBefore.success) {
      throw new AppError("invalid_input", "That message page is invalid.");
    }
    const cursor = typeof parsedBefore.data === "string"
      ? new Date(parsedBefore.data)
      : { createdAt: parsedBefore.data.createdAt, id: parsedBefore.data.id };
    const data = await getGrowthPartnerConversationPage(ctx, cursor, scope.conversationId);
    if (!data) throw new AppError("not_found", "The permanent AI Growth Partner conversation is not connected.");
    return {
      ok: true as const,
      data: {
        messages: data.messages.map((message) => ({ ...message, createdAt: message.createdAt.toISOString() })),
        hasMore: data.hasMore,
        nextCursor: serializeCursor(data.nextCursor),
      },
    };
  } catch (err) {
    return actionError(err);
  }
}

export async function searchGrowthPartnerConversationAction(query: string, scope: ConversationReadScope) {
  try {
    const ctx = await requireDisplayedWorkspace(scope);
    if (typeof query !== "string") throw new AppError("invalid_input", "Enter text to search the conversation.");
    const rows = await searchGrowthPartnerConversation(ctx, query, scope.conversationId);
    return {
      ok: true as const,
      data: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    };
  } catch (err) {
    return actionError(err);
  }
}
