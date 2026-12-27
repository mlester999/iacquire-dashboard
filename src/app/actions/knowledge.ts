"use server";

import { revalidatePath } from "next/cache";
import { requireOrgContextOrThrow } from "@/server/tenancy/context";
import { listKnowledgeRevisions, restoreKnowledgeRevision, saveKnowledgeSection } from "@/server/knowledge/service";
import { actionError, AppError } from "@/server/errors";
import type { KnowledgeVersion } from "@/server/knowledge/write";

export type KnowledgeScope = { workspaceId: string; viewerId: string };
export type KnowledgeEditScope = KnowledgeScope & KnowledgeVersion;

async function displayedContext(permission: "knowledge.edit" | "knowledge.view", scope?: KnowledgeScope) {
  const ctx = await requireOrgContextOrThrow(permission);
  if (scope !== undefined && (scope?.workspaceId !== ctx.org.orgId || scope.viewerId !== ctx.user.id)) {
    throw new AppError("conflict", "Your account or workspace changed. Reopen the Knowledge Center to continue.");
  }
  return ctx;
}

export async function saveKnowledgeAction(section: string, content: string, scope?: KnowledgeEditScope) {
  try {
    const ctx = await displayedContext("knowledge.edit", scope);
    const res = await saveKnowledgeSection(ctx, section, content, scope);
    revalidatePath("/knowledge");
    return { ok: true as const, data: res };
  } catch (err) {
    return actionError(err);
  }
}

export async function loadKnowledgeHistoryAction(section: string, scope?: KnowledgeScope) {
  try {
    const ctx = await displayedContext("knowledge.view", scope);
    return { ok: true as const, data: await listKnowledgeRevisions(ctx, section) };
  } catch (err) {
    return actionError(err);
  }
}

export async function restoreKnowledgeRevisionAction(section: string, revisionId: string, scope?: KnowledgeEditScope) {
  try {
    const ctx = await displayedContext("knowledge.edit", scope);
    const res = await restoreKnowledgeRevision(ctx, section, revisionId, scope);
    revalidatePath("/knowledge");
    return { ok: true as const, data: { held: res.held } };
  } catch (err) {
    return actionError(err);
  }
}
