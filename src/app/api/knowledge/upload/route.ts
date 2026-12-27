import { NextResponse } from "next/server";
import { assertSameOrigin } from "@/server/auth/session";
import { readBoundedFormData } from "@/server/security/bounded-body";
import { requireOrgContextOrThrow } from "@/server/tenancy/context";
import { uploadKnowledgeDocument } from "@/server/knowledge/service";
import { toPublicError } from "@/server/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX = 10 * 1024 * 1024;

export async function POST(req: Request) {
  try {
    await assertSameOrigin();
    const ctx = await requireOrgContextOrThrow("knowledge.edit");
    // Read with a ceiling as it arrives: the Content-Length check alone is skipped by a chunked request, which would otherwise be held whole in memory first.
    const form = await readBoundedFormData(req, MAX + 64 * 1024);
    if (!form) return NextResponse.json({ error: "Files can be up to 10 MB." }, { status: 413 });
    if ((form.has("workspaceId") || form.has("viewerId")) &&
      (form.get("workspaceId") !== ctx.org.orgId || form.get("viewerId") !== ctx.user.id)) {
      return NextResponse.json({ error: "Your account or workspace changed. Reopen the Knowledge Center before uploading." }, { status: 409 });
    }
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "Choose a file to upload." }, { status: 400 });
    if (file.size > MAX) return NextResponse.json({ error: "Files can be up to 10 MB." }, { status: 413 });
    const rawAgentId = form.get("agentId");
    const agentId = typeof rawAgentId === "string" && /^[0-9a-f-]{36}$/i.test(rawAgentId) ? rawAgentId : null;
    const bytes = Buffer.from(await file.arrayBuffer());
    const res = await uploadKnowledgeDocument(ctx, { name: file.name, bytes }, { agentInstanceId: agentId });
    return NextResponse.json(res);
  } catch (err) {
    const e = toPublicError(err);
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
}
