// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PermanentGrowthPartnerConversation } from "@/components/growth-partner/permanent-conversation";
import { CHAT_IDLE_MS } from "@/components/growth-partner/conversation-stream";
import { loadOlderGrowthPartnerMessagesAction, refreshGrowthPartnerConversationAction, searchGrowthPartnerConversationAction } from "@/app/actions/ai-growth-partner-conversation";

vi.mock("@/app/actions/ai-growth-partner-conversation", () => ({
  loadOlderGrowthPartnerMessagesAction: vi.fn(),
  refreshGrowthPartnerConversationAction: vi.fn(),
  searchGrowthPartnerConversationAction: vi.fn(),
}));

const viewer = {
  workspaceId: "20000000-0000-4000-8000-000000000001",
  viewerId: "20000000-0000-4000-8000-000000000002",
  access: { followUps: true, appointments: true, approvals: true, activity: true },
};
const scope = { workspaceId: viewer.workspaceId, viewerId: viewer.viewerId, conversationId: "shared-thread-id" };

afterEach(() => {
  cleanup();
  if (vi.isFakeTimers()) vi.useRealTimers();
  vi.mocked(refreshGrowthPartnerConversationAction).mockReset();
  vi.mocked(loadOlderGrowthPartnerMessagesAction).mockReset();
  vi.mocked(searchGrowthPartnerConversationAction).mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("permanent Growth Partner conversation UI", () => {
  it.each(["setup", "sync"] as const)("permits a draft and rechecks the connection during %s without submitting anything", async (sendBlocker) => {
    const conversation = { id: scope.conversationId, title: "AI Growth Partner", createdAt: "2026-11-07T00:00:00.000Z", lastMessageAt: null };
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValueOnce({
      ok: true, data: { conversation: { ...conversation, sendBlocker: null }, messages: [], hasMore: false, nextCursor: null },
    });
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { ...conversation, sendBlocker }, messages: [], hasMore: false,
    }} timeZone="UTC" nowIso="2026-11-07T01:00:00.000Z" />);
    const input = screen.getByLabelText("Message the AI Growth Partner") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Prepare a follow-up" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.submit(input.form!);
    expect(screen.getByText("Draft only.")).toBeTruthy();
    if (sendBlocker === "sync") expect(screen.getByText(/needs the latest approved settings/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByText("Draft only.")).toBeNull());
    expect(input.value).toBe("Prepare a follow-up");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers no create-conversation control and always sends into the shared thread", async () => {
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: {
        conversation: {
          id: "shared-thread-id",
          title: "AI Growth Partner",
          lastMessageAt: null,
          createdAt: "2026-11-07T00:00:00.000Z",
        },
        messages: [],
        hasMore: false,
        nextCursor: null,
      },
    });
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("10000000-0000-4000-8000-000000000001");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ conversationId: "shared-thread-id", runId: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-11-07T00:00:00.000Z" },
      messages: [],
      hasMore: false,
    }} initialInput="Review the latest qualified leads." timeZone="America/New_York" nowIso="2026-11-07T01:00:00.000Z" />);

    expect(screen.getByRole("heading", { level: 1, name: "AI Growth Partner" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /new chat|new conversation|create conversation/i })).toBeNull();
    expect(screen.queryByText(/new chat|new conversation|create conversation/i)).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("value", "Review the latest qualified leads.");

    const composer = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.change(composer, { target: { value: "Keep using the shared thread." } });
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Enter" });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      role: "growth_partner",
      conversationId: "shared-thread-id",
      content: "Keep using the shared thread.",
      expectedViewerId: viewer.viewerId,
    });
    expect(refreshGrowthPartnerConversationAction).toHaveBeenCalledOnce();
    expect(refreshGrowthPartnerConversationAction).toHaveBeenCalledWith(scope);
  });

  it("unlocks the composer when the save succeeds but refreshing history fails", async () => {
    const conversation = { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-11-07T00:00:00.000Z" };
    vi.mocked(refreshGrowthPartnerConversationAction)
      .mockRejectedValueOnce(new Error("The saved history is temporarily unreachable."))
      .mockResolvedValueOnce({
        ok: true,
        data: {
          conversation,
          messages: [{
            id: "saved-message",
            role: "user",
            authorUserId: null,
            authorLabel: "Workspace member",
            content: "My saved question",
            status: "complete",
            runId: null,
            workJobId: null,
            workJobRunning: false,
            errorCode: null,
            evidence: null,
            createdAt: "2026-11-07T00:01:00.000Z",
          }],
          hasMore: false,
          nextCursor: null,
        },
      });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ conversationId: conversation.id }), {
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{ conversation, messages: [], hasMore: false }}
      initialInput="My saved question" timeZone="UTC" nowIso="2026-11-07T01:00:00.000Z" />);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(refreshGrowthPartnerConversationAction).toHaveBeenCalledTimes(1));
    const refresh = screen.getByRole("button", { name: "Refresh conversation" });
    await waitFor(() => expect(refresh).toHaveProperty("disabled", false));
    fireEvent.click(refresh);
    expect(await screen.findByText("My saved question")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("explains setup status without exposing runtime terminology", () => {
    render(<PermanentGrowthPartnerConversation {...viewer} initial={null} timeZone="America/New_York" nowIso="2026-11-07T01:00:00.000Z" />);

    expect(screen.getByRole("heading", { level: 1, name: "AI Growth Partner" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Your AI Growth Partner is still being set up" })).toBeTruthy();
    expect(screen.getByText("Your shared conversation will be ready when setup is complete. Previous role profile histories remain saved.")).toBeTruthy();
    expect(screen.queryByText(/runtime|thread is not connected/i)).toBeNull();
    expect(screen.getByRole("link", { name: "Review setup" }).getAttribute("href")).toBe("/growth-partner");
  });

  it("labels a member's saved previous-profile history within the permanent conversation search", async () => {
    vi.mocked(searchGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: [{
        id: "previous-message-id",
        role: "assistant",
        authorLabel: null,
        source: "previous_profile",
        profileLabel: "Previous profile · AI Sales Assistant",
        excerpt: "The prior profile discussed a roofing campaign.",
        createdAt: "2025-04-02T10:00:00.000Z",
      }],
    });

    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-11-07T00:00:00.000Z" },
      messages: [],
      hasMore: false,
    }} timeZone="America/New_York" nowIso="2026-11-07T01:00:00.000Z" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search permanent conversation" }), { target: { value: "roofing campaign" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    expect(await screen.findByText("Previous profile · AI Sales Assistant")).toBeTruthy();
    expect(screen.getByText("Previous profile history")).toBeTruthy();
    expect(searchGrowthPartnerConversationAction).toHaveBeenCalledWith("roofing campaign", scope);
    expect(screen.getByText(/Only you can see that earlier history/)).toBeTruthy();
  });

  it("loads an older keyset page while retaining the messages already shown", async () => {
    const newest = {
      id: "20000000-0000-4000-8000-000000000002",
      role: "user" as const,
      authorUserId: null,
      authorLabel: "Workspace member",
      content: "Newest saved message",
      status: "complete" as const,
      runId: null,
      workJobId: null,
      workJobRunning: false,
      errorCode: null,
      evidence: null,
      createdAt: "2026-06-02T10:00:00.000Z",
    };
    const older = { ...newest, id: "10000000-0000-4000-8000-000000000001", content: "Older saved message", createdAt: "2026-06-01T10:00:00.000Z" };
    vi.mocked(loadOlderGrowthPartnerMessagesAction).mockResolvedValue({
      ok: true,
      data: { messages: [older], hasMore: false, nextCursor: null },
    });
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
      messages: [newest],
      hasMore: true,
    }} timeZone="UTC" nowIso="2026-06-02T11:00:00.000Z" />);

    fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));

    expect(await screen.findByText("Older saved message")).toBeTruthy();
    expect(screen.getByText("Newest saved message")).toBeTruthy();
    expect(loadOlderGrowthPartnerMessagesAction).toHaveBeenCalledWith({ createdAt: newest.createdAt, id: newest.id }, scope);
  });

  it("links running work and ledger evidence to their review pages", async () => {
    const message = {
      id: "10000000-0000-4000-8000-000000000001",
      role: "assistant" as const,
      authorUserId: null,
      authorLabel: "AI Growth Partner",
      content: "I started the requested work.",
      status: "complete" as const,
      runId: null,
      workJobId: "20000000-0000-4000-8000-000000000002",
      workJobRunning: true,
      errorCode: null,
      evidence: { v: 1 as const, class: "completed_action" as const, ledger: { kind: "work_job" as const, id: "job_123" } },
      createdAt: "2026-06-02T10:00:00.000Z",
    };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: {
        conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
        messages: [{ ...message, workJobRunning: false }],
        hasMore: false,
        nextCursor: null,
      },
    });
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
      messages: [message],
      hasMore: false,
    }} timeZone="UTC" nowIso="2026-06-02T11:00:00.000Z" />);

    expect(screen.getByRole("link", { name: /View work/ }).getAttribute("href")).toBe(`/work?job=${message.workJobId}`);
    expect(screen.getByRole("link", { name: "Open ledger evidence" }).getAttribute("href")).toBe("/approvals");
    await waitFor(() => expect(refreshGrowthPartnerConversationAction).toHaveBeenCalled());
  });

  it("keeps the same client message id after a network rollback", async () => {
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("10000000-0000-4000-8000-000000000001");
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: {
        conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
        messages: [],
        hasMore: false,
        nextCursor: null,
      },
    });
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("network disconnected"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ conversationId: "shared-thread-id", assistantMessageId: "assistant-id", runId: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
      messages: [],
      hasMore: false,
    }} timeZone="UTC" nowIso="2026-06-02T11:00:00.000Z" />);

    const input = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.change(input, { target: { value: "Please retry this exact message." } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(input).toHaveProperty("value", "Please retry this exact message.");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);
  });

  it("recovers a failed SSE stream, and exposes Stop and Try again actions", async () => {
    const userMessage = {
      id: "10000000-0000-4000-8000-000000000001",
      role: "user" as const,
      authorUserId: "owner-id",
      authorLabel: "Workspace member",
      content: "Start a response",
      status: "complete" as const,
      runId: null,
      workJobId: null,
      workJobRunning: false,
      errorCode: null,
      evidence: null,
      createdAt: "2026-06-02T10:00:00.000Z",
    };
    const failedAssistant = {
      ...userMessage,
      id: "30000000-0000-4000-8000-000000000003",
      role: "assistant" as const,
      authorUserId: null,
      authorLabel: "AI Growth Partner",
      content: "Partial response",
      status: "failed" as const,
      canControlRun: true,
      errorCode: "interrupted",
      runId: "40000000-0000-4000-8000-000000000004",
    };
    const retryAssistant = {
      ...failedAssistant,
      id: "50000000-0000-4000-8000-000000000005",
      content: "",
      status: "streaming" as const,
      errorCode: null,
      runId: "60000000-0000-4000-8000-000000000006",
    };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: {
        conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
        messages: [userMessage, failedAssistant],
        hasMore: false,
        nextCursor: null,
      },
    });
    const frame = `data: ${JSON.stringify({
      type: "ready",
      conversationId: "shared-thread-id",
      userMessageId: userMessage.id,
      assistantMessageId: failedAssistant.id,
      runId: failedAssistant.runId,
    })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame));
        controller.error(new Error("SSE disconnected"));
      },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ conversationId: "shared-thread-id", assistantMessageId: retryAssistant.id, runId: retryAssistant.runId }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("20000000-0000-4000-8000-000000000002");
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
      messages: [],
      hasMore: false,
    }} timeZone="UTC" nowIso="2026-06-02T11:00:00.000Z" />);

    fireEvent.change(screen.getByRole("textbox", { name: "Message the AI Growth Partner" }), { target: { value: "Start a response" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("The response stopped before it finished. You can try again.")).toBeTruthy();
    expect(screen.getByRole("log", { name: "Permanent conversation history" })).toBeTruthy();

    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true,
      data: {
        conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
        messages: [userMessage, retryAssistant],
        hasMore: false,
        nextCursor: null,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[1][1]?.body).toContain('"regenerateMessageId":"30000000-0000-4000-8000-000000000003"');
    expect(String(fetchMock.mock.calls[2][0])).toBe(`/api/chat/runs/${retryAssistant.runId}/stop`);
  });

  it("populates the composer when clicking a starter prompt on an empty thread without auto-sending", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...viewer} initial={{
      conversation: { id: "shared-thread-id", title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z" },
      messages: [],
      hasMore: false,
    }} timeZone="UTC" nowIso="2026-06-02T11:00:00.000Z" />);

    fireEvent.click(screen.getByRole("button", { name: /Review my active Business Brain and goals/ }));
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("value", "Review my active Business Brain and goals");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Growth Partner live progress and recovery", () => {
  const conversation = { id: scope.conversationId, title: "AI Growth Partner", lastMessageAt: null, createdAt: "2026-11-07T00:00:00.000Z" };
  const empty = { conversation, messages: [], hasMore: false };
  const props = { ...viewer, initial: empty, timeZone: "UTC", nowIso: "2026-11-07T01:00:00.000Z" };
  const ready = {
    type: "ready", conversationId: scope.conversationId, userMessageId: "user-message",
    assistantMessageId: "assistant-message", runId: "current-run", evidence: { v: 1, class: "model_response" },
  };
  function startStream() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(next) { controller = next; } });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(stream, {
      status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(refreshGrowthPartnerConversationAction).mockRejectedValue(new Error("offline"));
    const sendFrame = (data: unknown) => {
      const bytes = new TextEncoder().encode("data: " + JSON.stringify(data) + "\r\n\r\n");
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    };
    const keepalive = () => controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
    return { fetchMock, sendFrame, keepalive };
  }

  const reply = {
    id: ready.assistantMessageId, role: "assistant" as const, authorLabel: "AI Growth Partner", authorUserId: null,
    createdAt: "2026-11-07T00:01:00.000Z", runId: ready.runId, canControlRun: true, errorCode: null,
    status: "complete" as const, content: "Saved final reply", workJobRunning: false, workJobId: null, evidence: null,
  };

  const proposal = {
    ...reply, id: "preview-one", content: "Task preview for the first estimate", runId: null,
    evidence: { v: 1 as const, class: "proposed_change" as const },
  };

  it("binds typed confirmation and manual retry to the displayed proposal", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Response.json({ error: "Temporary refusal" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [proposal] }} />);
    const field = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.change(field, { target: { value: "confirm task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Temporary refusal");
    expect(field).toHaveProperty("value", "confirm task");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) expect(JSON.parse(call[1].body).expectedPreviewId).toBe(proposal.id);
  });

  it("never retargets an in-progress confirmation to a different preview on refresh", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Response.json({ error: "Needs review" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const replacement = { ...proposal, id: "preview-two", content: "New estimate", createdAt: "2026-11-07T00:02:00.000Z" };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true, data: { ...empty, messages: [proposal, replacement], nextCursor: null },
    });
    render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [proposal] }} />);
    const field = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.change(field, { target: { value: "confirm" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversation" }));
    await screen.findByText("New estimate");
    fireEvent.change(field, { target: { value: "confirm task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Needs review");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("expectedPreviewId");
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.change(field, { target: { value: "cancel task" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).expectedPreviewId).toBe(replacement.id);
  });

  it("does not attach a preview to a prefilled decision", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Response.json({ error: "Needs review" }, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [proposal] }} initialInput="confirm task" />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("expectedPreviewId");
  });

  it("restores an unacknowledged draft after a silent POST and reuses its ID only on explicit retry", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(Response.json({ conversationId: scope.conversationId }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({ ok: true, data: { ...empty, nextCursor: null } });
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Unconfirmed draft" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(CHAT_IDLE_MS + 1); });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(refreshGrowthPartnerConversationAction).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("value", "Unconfirmed draft");
    expect(screen.getByText(/Check the saved conversation before sending again/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).clientMessageId).toBe(JSON.parse(fetchMock.mock.calls[0][1].body).clientMessageId);
  });

  it("resolves a lost acknowledgment on manual retry and retires its ID for the next intentional question", async () => {
    const question = "How is the pipeline looking?";
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection dropped"))
      .mockImplementationOnce((_url, init) => Response.json({
        code: "conflict", reason: "message_already_saved", conversationId: scope.conversationId,
        clientMessageId: JSON.parse(init.body).clientMessageId, userMessageId: ready.userMessageId,
      }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ conversationId: scope.conversationId }));
    vi.stubGlobal("fetch", fetchMock);
    const saved = {
      ...reply, id: ready.userMessageId, role: "user" as const, authorUserId: viewer.viewerId,
      authorLabel: "You", runId: null, canControlRun: false, content: question,
    };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true, data: { ...empty, messages: [saved, reply], nextCursor: null },
    });
    render(<PermanentGrowthPartnerConversation {...props} initialInput={question} />);
    const input = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));
    send();
    expect(await screen.findByText(/Connection lost/)).toBeTruthy();
    expect(input).toHaveProperty("value", question);
    expect(fetchMock).toHaveBeenCalledOnce();
    send();
    expect(await screen.findByText("Saved final reply")).toBeTruthy();
    expect(screen.getAllByText(question)).toHaveLength(1);
    expect(input).toHaveProperty("value", "");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const id = (index: number) => JSON.parse(fetchMock.mock.calls[index][1].body).clientMessageId;
    expect(id(1)).toBe(id(0));
    fireEvent.change(input, { target: { value: question } });
    await act(async () => { send(); });
    expect(id(2)).not.toBe(id(0));
  });

  it("keeps a later draft intact when a collision does not match this request", async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn().mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({ ok: true, data: { ...empty, nextCursor: null } });
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Earlier draft" />);
    const input = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.change(input, { target: { value: "Later edit" } });
    await act(async () => {
      finish(Response.json({
        code: "conflict", reason: "message_already_saved", error: "Question conflict",
        conversationId: scope.conversationId, userMessageId: ready.userMessageId, clientMessageId: "another-request",
      }, { status: 409 }));
    });
    expect(screen.getByText("Question conflict")).toBeTruthy();
    expect(input).toHaveProperty("value", "Later edit");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("honors keepalives and recovers a stalled accepted stream from history without a second POST", async () => {
    vi.useFakeTimers();
    const { fetchMock, sendFrame, keepalive } = startStream();
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true, data: { ...empty, nextCursor: null, messages: [reply] },
    });
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Please check" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      sendFrame(ready);
      await vi.advanceTimersByTimeAsync(30_000);
      keepalive();
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByRole("button", { name: "Stop response" })).toBeTruthy();
    expect(refreshGrowthPartnerConversationAction).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(CHAT_IDLE_MS - 30_000 + 1); });
    expect(screen.getByText("Saved final reply")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("disabled", false);
    expect(refreshGrowthPartnerConversationAction).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("detaches the matching stream when another instance acknowledges Stop without sending an SSE event", async () => {
    const { fetchMock, sendFrame } = startStream();
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({
      ok: true, data: { ...empty, nextCursor: null, messages: [{ ...reply, status: "cancelled", content: "", retryable: true }] },
    });
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Please stop" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sendFrame(ready);
    fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toHaveProperty("disabled", false));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/chat/runs/current-run/stop");
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("disabled", false);
    expect(screen.queryByText(/Connection lost/)).toBeNull();
  });

  it.each(["partner_paused", "partner_migration"] as const)("keeps the draft, history and Stop available during a %s hold", (sendBlocker) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const initial = {
      ...empty,
      conversation: { ...conversation, sendBlocker },
      messages: [
        reply,
        { ...reply, id: "old-failure", runId: "prior", content: "", status: "failed" as const, retryable: true },
        { ...reply, id: "active", runId: "active-run", content: "", status: "streaming" as const },
      ],
    };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValue({ ok: true, data: { ...initial, nextCursor: null } });
    render(<PermanentGrowthPartnerConversation {...props} initial={initial} initialInput="Draft to keep" />);
    expect(screen.getByText("Saved final reply")).toBeTruthy();
    expect(screen.getByText("Draft only.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop response" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Try again" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);
    const input = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveProperty("value", "Draft to keep");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled"] as const)("offers a new question for a historical %s reply missing a unique question", (status) => {
    const historic = { ...reply, status, retryable: false, content: "Earlier reply" };
    render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [historic] }} />);
    expect(screen.getByText(/Send your question as a new message/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("disabled", false);
  });

  it.each(["failed", "cancelled", "complete"] as const)("does not attribute an empty %s reply to a model after reload", (status) => {
    const blank = {
      ...reply, status, content: " \n ", canControlRun: false,
      evidence: { v: 1 as const, class: "model_response" as const },
    };
    const { container } = render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [blank] }} />);
    expect(container.querySelector('[data-evidence-class="model_response"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    if (status === "cancelled") expect(screen.getByText("No reply text was saved.")).toBeTruthy();
    if (status === "complete") expect(screen.getByText("No message text was saved.")).toBeTruthy();
    if (status === "failed") expect(screen.getByText(/The member who started it/)).toBeTruthy();
  });

  it("keeps attribution for a stopped reply that already contains model text", () => {
    const partial = { ...reply, status: "cancelled" as const, evidence: { v: 1 as const, class: "model_response" as const } };
    const { container } = render(<PermanentGrowthPartnerConversation {...props} initial={{ ...empty, messages: [partial] }} />);
    expect(container.querySelector('[data-evidence-class="model_response"]')).toBeTruthy();
    expect(screen.queryByText("No reply text was saved.")).toBeNull();
  });

  it("keeps progress, approval, Unicode and evidence intact across split stream frames", async () => {
    const { fetchMock, sendFrame } = startStream();
    const { container } = render(<PermanentGrowthPartnerConversation {...props} initialInput="Give me an update" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sendFrame(ready);
    sendFrame({ type: "activity", label: "Checking your pipeline…" });
    expect(await screen.findByText("Checking your pipeline…")).toBeTruthy();
    expect(container.querySelector('[data-evidence-class="model_response"]')).toBeNull();
    sendFrame({ type: "approval", approvalId: "proposal", title: "Decision needed" });
    sendFrame({ type: "activity", label: "Waiting for your approval…" });
    expect((await screen.findByRole("link", { name: "Review approval" })).getAttribute("href")).toBe("/approvals");
    sendFrame({ type: "future-event" });
    sendFrame(null);
    sendFrame({ type: "delta", text: { malformed: true } });
    sendFrame({ type: "snapshot", content: "Partial" });
    sendFrame({ type: "delta", text: " answer" });
    expect(await screen.findByText("Partial answer")).toBeTruthy();
    expect(container.querySelector('[data-evidence-class="model_response"]')).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Review approval" })).toBeNull();
    sendFrame({ type: "done", content: "Final answer", evidence: { v: 1, class: "system_notice" } });
    expect(await screen.findByText("Final answer")).toBeTruthy();
    expect(container.querySelector('[data-evidence-class="system_notice"]')).toBeTruthy();
    expect(await screen.findByText(/Saved history is temporarily unavailable/)).toBeTruthy();
    expect(screen.queryByText("Partial answer")).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not expose approval links to restricted members or retry an unconfirmed write", async () => {
    const { fetchMock, sendFrame } = startStream();
    render(<PermanentGrowthPartnerConversation {...props} access={{ ...viewer.access, approvals: false }} initialInput="Check" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sendFrame(ready);
    sendFrame({ type: "approval", approvalId: "proposal", title: "Decision needed" });
    expect(await screen.findByText(/An owner or admin can review this request/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Review approval" })).toBeNull();
    sendFrame({ type: "error", code: "persistence_unconfirmed", message: "Couldn't confirm the saved result.", retryable: false });
    expect(await screen.findByText(/We couldn't confirm the saved response/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps chat in draft mode if the gateway rejects a reply and saved history is unreachable", async () => {
    const { fetchMock, sendFrame } = startStream();
    vi.mocked(refreshGrowthPartnerConversationAction).mockRejectedValueOnce(new Error("history unavailable"));
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Check" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sendFrame(ready);
    sendFrame({ type: "error", code: "partner_connection_required", message: "Connection needs review.", retryable: true });
    expect(await screen.findByText("Draft only.")).toBeTruthy();
    expect(screen.getByText(/Your question is saved. Check the Partner connection/)).toBeTruthy();
    expect(screen.queryByText(/Written by AI/)).toBeNull();
    const input = screen.getByLabelText("Message the AI Growth Partner") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "A new draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(true);
    expect(input.value).toBe("A new draft");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("never displays stream frames belonging to a replacement conversation", async () => {
    const { fetchMock, sendFrame } = startStream();
    render(<PermanentGrowthPartnerConversation {...props} initialInput="Check" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sendFrame({ ...ready, conversationId: "other" });
    sendFrame({ type: "done", content: "Different workspace" });
    const reload = await screen.findByRole("button", { name: "Reload conversation" });
    expect(reload.closest("form")?.getAttribute("method")).toBe("get");
    expect(reload.closest("form")?.getAttribute("action")).toBe("/growth-partner/conversation");
    expect(screen.queryByText("Different workspace")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Message the AI Growth Partner" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails closed if the workspace changes during a history refresh", async () => {
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValueOnce({
      ok: true, data: { ...empty, conversation: { ...conversation, id: "other" }, nextCursor: null },
    });
    render(<PermanentGrowthPartnerConversation {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh conversation" }));
    expect(await screen.findByRole("button", { name: "Reload conversation" })).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("keeps a teammate’s run visible without offering stop or retry", async () => {
    const teammate = {
      id: "other-run", role: "assistant" as const, authorUserId: null, authorLabel: null, content: "Still working",
      status: "streaming" as const, runId: "other", canControlRun: false, workJobId: null, errorCode: null,
      evidence: null, workJobRunning: false, createdAt: "2026-11-07T00:01:00.000Z",
    };
    const interrupted = { ...teammate, id: "prior", runId: "prior-run", status: "failed" as const, content: "Interrupted work" };
    const initial = { ...empty, messages: [interrupted, teammate] };
    vi.mocked(refreshGrowthPartnerConversationAction).mockResolvedValueOnce({ ok: true, data: { ...initial, nextCursor: null } });
    render(<PermanentGrowthPartnerConversation {...props} initial={initial} />);
    expect(await screen.findByText("Still working")).toBeTruthy();
    expect(screen.getByText(/member who started it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("does not let a delayed search replace the visible conversation after clearing", async () => {
    let resolve!: (value: { ok: true; data: [] }) => void;
    vi.mocked(searchGrowthPartnerConversationAction).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    render(<PermanentGrowthPartnerConversation {...props} />);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "earlier" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.change(search, { target: { value: "" } });
    await act(async () => resolve({ ok: true, data: [] }));
    expect(screen.queryByText(/No messages matched/)).toBeNull();
  });

  it("offers supported prompts by permission and focuses the draft without overwriting it", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<PermanentGrowthPartnerConversation {...props} access={{ ...viewer.access, appointments: false }} />);
    expect(screen.queryByRole("button", { name: /Show appointments today/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Which leads should we follow up on\?/ }));
    const composer = screen.getByRole("textbox", { name: "Message the AI Growth Partner" });
    expect(composer).toBe(document.activeElement);
    expect(composer).toHaveProperty("value", "Which leads should we follow up on?");
    fireEvent.change(composer, { target: { value: "Unfinished question…" } });
    expect(screen.queryByRole("group", { name: "Suggested questions" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves the draft offline and does not submit when connectivity returns", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    render(<PermanentGrowthPartnerConversation {...props} initialInput="An offline draft" />);
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toHaveProperty("disabled", true);
    expect(screen.getByText(/You’re offline/)).toBeTruthy();
    online.mockReturnValue(true);
    fireEvent(window, new Event("online"));
    expect(screen.getByRole("textbox", { name: "Message the AI Growth Partner" })).toHaveProperty("value", "An offline draft");
    expect(send).toHaveProperty("disabled", false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
