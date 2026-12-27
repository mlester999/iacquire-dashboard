import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadOlderGrowthPartnerMessagesAction,
  refreshGrowthPartnerConversationAction,
  searchGrowthPartnerConversationAction,
} from "@/app/actions/ai-growth-partner-conversation";
import ConversationPage from "@/app/(portal)/growth-partner/conversation/page";

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  redirect: vi.fn((path: string) => { throw new Error(path); }),
  getPage: vi.fn(),
  search: vi.fn(),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/server/tenancy/context", () => ({ requireOrgContext: mocks.context }));
vi.mock("@/server/ai-growth-partner/service", () => ({
  getGrowthPartnerConversationPage: mocks.getPage,
  searchGrowthPartnerConversation: mocks.search,
}));
vi.mock("@/components/growth-partner/permanent-conversation", () => ({ PermanentGrowthPartnerConversation: () => null }));

const scope = {
  workspaceId: "20000000-0000-4000-8000-000000000001",
  viewerId: "20000000-0000-4000-8000-000000000002",
  conversationId: "20000000-0000-4000-8000-000000000003",
};
const ctx = {
  org: { kind: "client", orgId: scope.workspaceId, timezone: "UTC" },
  user: { id: scope.viewerId }, can: (permission: string) => permission === "agents.use",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.context.mockResolvedValue(ctx);
});

describe("Growth Partner displayed conversation", () => {
  it("redirects a member who cannot read AI conversations to the access instructions", async () => {
    mocks.context.mockResolvedValue({ ...ctx, can: () => false });
    await expect(ConversationPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("/growth-partner");
    expect(mocks.getPage).not.toHaveBeenCalled();
  });

  it("passes only the permitted quick requests through to the conversation", async () => {
    mocks.getPage.mockResolvedValue(null);
    const page = await ConversationPage({ searchParams: Promise.resolve({ q: "Review my business" }) });
    expect(page.props).toMatchObject({
      initialInput: "Review my business", workspaceId: scope.workspaceId, viewerId: scope.viewerId,
      access: { followUps: false, appointments: false, approvals: false, activity: false },
    });
  });

  it.each([
    { ...scope, viewerId: "20000000-0000-4000-8000-000000000006" },
    { ...scope, workspaceId: "20000000-0000-4000-8000-000000000007" },
    { ...scope, conversationId: "" },
  ])("fails closed across account and workspace changes", async (stale) => {
    const before = { createdAt: new Date().toISOString(), id: scope.conversationId };
    expect(await refreshGrowthPartnerConversationAction(stale)).toMatchObject({ ok: false, code: "conflict" });
    expect(await loadOlderGrowthPartnerMessagesAction(before, stale)).toMatchObject({ ok: false, code: "conflict" });
    expect(await searchGrowthPartnerConversationAction("private history", stale)).toMatchObject({ ok: false, code: "conflict" });
    expect(mocks.getPage).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("pins each read to the displayed permanent thread and active member", async () => {
    mocks.search.mockResolvedValue([]);
    mocks.getPage.mockResolvedValue(null);
    const before = { createdAt: new Date().toISOString(), id: scope.conversationId };
    await refreshGrowthPartnerConversationAction(scope);
    await loadOlderGrowthPartnerMessagesAction(before, scope);
    await searchGrowthPartnerConversationAction("private history", scope);
    expect(mocks.getPage).toHaveBeenCalledWith(ctx, undefined, scope.conversationId);
    expect(mocks.getPage).toHaveBeenCalledWith(ctx, before, scope.conversationId);
    expect(mocks.search).toHaveBeenCalledWith(ctx, "private history", scope.conversationId);
  });
});
