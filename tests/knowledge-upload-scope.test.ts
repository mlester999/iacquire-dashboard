import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/knowledge/upload/route";

const ctx = { org: { orgId: "active" }, user: { id: "owner" } };
const api = vi.hoisted(() => ({ requireOrg: vi.fn(), upload: vi.fn() }));
vi.mock("@/server/auth/session", () => ({ assertSameOrigin: vi.fn() }));
vi.mock("@/server/tenancy/context", () => ({ requireOrgContextOrThrow: api.requireOrg }));
vi.mock("@/server/knowledge/service", () => ({ uploadKnowledgeDocument: api.upload }));

function request(scope: Record<string, string>) {
  const body = new FormData();
  body.set("file", new File(["Sample"], "example.txt"));
  for (const [key, value] of Object.entries(scope)) body.set(key, value);
  return new Request("https://example.invalid/api/knowledge/upload", { method: "POST", body });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.requireOrg.mockResolvedValue(ctx);
  api.upload.mockResolvedValue({ id: "example", filename: "example.txt" });
});

describe("Knowledge Center upload scope", () => {
  it("rejects stale or incomplete display context before sending file contents to storage", async () => {
    for (const scope of [
      { workspaceId: "other", viewerId: "owner" },
      { workspaceId: "active", viewerId: "other" },
      { workspaceId: "active" },
    ] as Record<string, string>[]) {
      expect((await POST(request(scope))).status).toBe(409);
    }
    expect(api.requireOrg).toHaveBeenCalledWith("knowledge.edit");
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("accepts both the matching scope and existing unscoped uploads", async () => {
    expect((await POST(request({ workspaceId: "active", viewerId: "owner" }))).status).toBe(200);
    expect((await POST(request({}))).status).toBe(200);
    expect(api.upload).toHaveBeenCalledTimes(2);
    expect(api.upload).toHaveBeenCalledWith(ctx, { name: "example.txt", bytes: Buffer.from("Sample") }, { agentInstanceId: null });
  });
});
