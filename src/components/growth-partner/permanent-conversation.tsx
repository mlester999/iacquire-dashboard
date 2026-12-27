"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowDown, ArrowUpRight, Brain, CalendarDays, ChartNoAxesColumn, CircleAlert,
  MessageSquareText, RefreshCw, RotateCcw, Search, Send, Settings2, ShieldCheck,
  Sparkles, Square, Users, WifiOff, X,
} from "lucide-react";
import { toast } from "sonner";
import { loadOlderGrowthPartnerMessagesAction, refreshGrowthPartnerConversationAction, searchGrowthPartnerConversationAction } from "@/app/actions/ai-growth-partner-conversation";
import { EvidenceChip } from "@/components/chat/evidence-chip";
import { Markdown } from "@/components/markdown";
import { Button, ButtonLink } from "@/components/ui/button";
import { Badge, Card, CardContent, Input } from "@/components/ui/primitives";
import { latestChatPreviewId } from "@/lib/chat-preview";
import { chatDateSeparatorLabel, conversationDateKey, formatChatTime, fullTimestamp } from "@/lib/conversation-time";
import type { EvidenceMarker } from "@/lib/evidence-class";
import type { ChatStreamEvent } from "@/server/chat/hub";
import type { GrowthPartnerConversationPage } from "@/server/ai-growth-partner/service";
import { ConversationIdleTimeout, readGrowthPartnerEvents, waitForConversationData } from "./conversation-stream";
import { PartnerMark } from "./partner-mark";

interface ConversationAccess {
  followUps: boolean;
  appointments: boolean;
  activity: boolean;
  approvals: boolean;
}

interface ConversationMessage {
  id: string;
  role: "user" | "assistant" | "notice";
  authorUserId: string | null;
  authorLabel: string | null;
  content: string;
  status: "streaming" | "complete" | "failed" | "cancelled" | "superseded";
  runId: string | null;
  canControlRun?: boolean;
  workJobId: string | null;
  errorCode: string | null;
  evidence: EvidenceMarker | null;
  workJobRunning: boolean;
  activity?: string;
  awaitingApproval?: boolean;
  retryable?: boolean;
  createdAt: string;
}

type SendBlocker = GrowthPartnerConversationPage["conversation"]["sendBlocker"];

const draftReasons = {
  partner_paused: "Your Partner is paused. Saved messages are still available.",
  partner_migration: "Your workspace needs a profile review before the Partner can answer new questions.",
  setup: "Finish connecting your Partner before sending.",
  connection: "Your Partner’s connection needs attention.",
  sync: "Your Partner needs the latest approved settings before it can reply. If this persists, contact iAcquire support.",
} satisfies Record<NonNullable<SendBlocker>, string>;

interface ConversationSnapshot {
  conversation: { id: string; title: string; lastMessageAt: string | null; createdAt: string; sendBlocker?: SendBlocker };
  messages: ConversationMessage[];
  hasMore: boolean;
  nextCursor?: { createdAt: string; id: string } | null;
}

interface SearchResult {
  id: string;
  role: "user" | "assistant" | "notice";
  authorLabel: string | null;
  source: "growth_partner" | "previous_profile";
  profileLabel: string | null;
  excerpt: string;
  createdAt: string;
}

function messageLabel(message: Pick<ConversationMessage, "role" | "authorLabel">) {
  if (message.role === "assistant") return "AI Growth Partner";
  if (message.role === "notice") return "iAcquireOS";
  return message.authorLabel || "Workspace member";
}

function mergeConversationMessages(current: ConversationMessage[], incoming: ConversationMessage[]) {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, { ...byId.get(message.id), ...message });
  return [...byId.values()].sort((a, b) => {
    const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    return byTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

function mergeLatestConversationPage(current: ConversationMessage[], incoming: ConversationMessage[]) {
  if (incoming.length === 0) return current;
  const oldestIncoming = incoming.reduce((oldest, message) => {
    const byTime = Date.parse(message.createdAt) - Date.parse(oldest.createdAt);
    return byTime < 0 || (byTime === 0 && message.id < oldest.id) ? message : oldest;
  });
  const olderPages = current.filter((message) => {
    const byTime = Date.parse(message.createdAt) - Date.parse(oldestIncoming.createdAt);
    return byTime < 0 || (byTime === 0 && message.id < oldestIncoming.id);
  });
  return mergeConversationMessages(olderPages, incoming);
}

function friendlyError(errorCode: string | null) {
  const messages: Record<string, string> = {
    partner_paused: "The Partner was paused before it could start this reply.",
    partner_migration: "The Partner needs a profile review before it can answer this question.",
    partner_changed: "Your Partner connection changed. Review setup before trying again.",
    partner_connection_required: "Your question is saved. Check the Partner connection before retrying.",
    partner_connection_unverified: "We couldn't verify your Partner connection. Your question is saved. Try again in a moment.",
    usage_limit: "Your workspace has reached its AI usage limit. Ask your workspace admin about capacity.",
    interrupted: "The response stopped before it finished. You can try again.",
    connection_lost: "The connection dropped before the answer finished. You can try again.",
    timeout: "The response took too long and was stopped. You can try again.",
    upstream_timeout: "The response took too long. You can try again.",
    execution_failed: "The response could not be completed. You can try again.",
    persistence_unconfirmed: "We couldn't confirm the saved response. Refresh the conversation before repeating this request.",
    empty_response: "No answer came back. Check the conversation before trying again.",
    tool_scope_violation: "A step was blocked by the workspace's access rules. Review capability access before continuing.",
  };
  return errorCode ? messages[errorCode] ?? "The response could not be completed. You can try again." : null;
}

function ConversationTimeline({
  messages,
  now,
  timeZone,
  onStop,
  onRetry,
  canViewApprovals,
  disableRetry,
  stoppingId,
}: {
  messages: ConversationMessage[];
  now: Date;
  timeZone: string;
  onStop: (message: ConversationMessage) => void;
  onRetry: (message: ConversationMessage) => void;
  canViewApprovals: boolean;
  disableRetry: boolean;
  stoppingId: string | null;
}) {
  const dateKeys = messages.map((message) => conversationDateKey(message.createdAt, timeZone));
  return (
    <ol className="space-y-5" role="log" aria-live="polite" aria-relevant="additions text" aria-label="Permanent conversation history">
      {messages.map((message, index) => {
        const dateLabel = dateKeys[index] && dateKeys[index] !== dateKeys[index - 1]
          ? chatDateSeparatorLabel(message.createdAt, now, timeZone) : null;
        const isUser = message.role === "user";
        const isNotice = message.role === "notice";
        const streaming = message.status === "streaming";
        const hasText = message.content.trim().length > 0;
        // The ready frame can describe a planned model turn that never reaches the model.
        const evidence = !hasText && message.evidence?.class === "model_response" ? null : message.evidence;
        const retryCandidate = message.role === "assistant" && message.runId && message.canControlRun
          && message.errorCode !== "persistence_unconfirmed" && message.errorCode !== "tool_scope_violation"
          && (message.status === "failed" || message.status === "cancelled");
        const retryable = retryCandidate && message.retryable !== false;
        return (
          <li key={message.id}>
            {dateLabel && <div className="mb-4 flex items-center gap-3 text-[12px] text-faint"><span className="h-px flex-1 bg-line" /><span>{dateLabel}</span><span className="h-px flex-1 bg-line" /></div>}
            <article className={isUser ? "ml-auto max-w-[min(760px,92%)]" : "mr-auto max-w-[min(820px,96%)]"}>
              <header className={`mb-1.5 flex flex-wrap items-center gap-2 text-[12px] ${isUser ? "justify-end" : ""}`}>
                {message.role === "assistant" && <PartnerMark className="size-6" />}
                <span className="font-semibold text-ink-2 [overflow-wrap:anywhere]">{messageLabel(message)}</span>
                <time className="text-faint" dateTime={message.createdAt} title={fullTimestamp(message.createdAt, timeZone)}>{formatChatTime(message.createdAt, timeZone)}</time>
                {message.status !== "complete" && <Badge tone={message.status === "streaming" ? "primary" : "warning"}>{message.status === "streaming" ? "In progress" : message.status === "failed" ? "Interrupted" : message.status === "cancelled" ? "Stopped" : message.status}</Badge>}
              </header>
              <div className={isNotice ? "rounded-xl border border-line bg-surface-2 px-4 py-3 text-[13px] text-muted" : isUser ? "rounded-2xl rounded-tr-md border border-primary/15 bg-primary-soft/60 px-4 py-3 text-[14px] text-ink" : "rounded-2xl rounded-tl-md border border-line bg-surface px-4 py-3 text-[14px] text-ink shadow-soft"}>
                {hasText && <Markdown className="[overflow-wrap:anywhere]">{message.content}</Markdown>}
                {!hasText && message.status === "complete" && <p>No message text was saved.</p>}
                {!hasText && message.status === "cancelled" && <p className="text-[13px] text-muted">No reply text was saved.</p>}
                {streaming && (!hasText || message.activity || message.awaitingApproval) && (
                  <p className="flex flex-wrap items-center gap-2 text-[13px] text-muted [overflow-wrap:anywhere]">
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" />
                    {message.awaitingApproval ? "Waiting for a decision." : message.activity || "Working on a response…"}
                    {message.awaitingApproval && (canViewApprovals
                      ? <Link href="/approvals" prefetch={false} className="font-medium text-primary-ink underline underline-offset-2">Review approval</Link>
                      : "An owner or admin can review this request.")}
                  </p>
                )}
                {evidence && <EvidenceChip evidence={evidence} timeZone={timeZone} className="mt-3" />}
                {message.workJobId && <div className="mt-3 text-[13px]"><Link href={`/work?job=${encodeURIComponent(message.workJobId)}`} prefetch={false} className="font-medium text-primary-ink underline underline-offset-2">{message.workJobRunning ? "View work in progress" : "View work"}</Link></div>}
                {canViewApprovals && message.evidence?.ledger && <div className="mt-2 text-[13px]"><Link href="/approvals" prefetch={false} className="font-medium text-primary-ink underline underline-offset-2">Open ledger evidence</Link></div>}
                {retryCandidate && message.retryable === false ? (
                  <p className="mt-2 text-[13px] text-muted">We couldn’t verify the original question for this reply. Send your question as a new message.</p>
                ) : message.status === "failed" && <p className="mt-2 text-[13px] text-danger-ink">
                  {message.runId && !message.canControlRun
                    ? "This response stopped early. The member who started it can review the request."
                    : friendlyError(message.errorCode) || "This response stopped before it finished."}
                </p>}
                {message.status === "streaming" && message.runId && message.canControlRun && <Button type="button" variant="secondary" size="sm" className="mt-3" loading={stoppingId === message.id} disabled={Boolean(stoppingId)} onClick={() => onStop(message)}><Square className="size-3.5" aria-hidden /> Stop response</Button>}
                {retryable && <Button type="button" variant="secondary" size="sm" className="mt-3" disabled={disableRetry} onClick={() => onRetry(message)}><RotateCcw className="size-3.5" aria-hidden /> Try again</Button>}
              </div>
            </article>
          </li>
        );
      })}
    </ol>
  );
}

type ResponseFrame = Exclude<ChatStreamEvent, { type: "ready" }>;

function applyResponseFrame(message: ConversationMessage, frame: ResponseFrame): ConversationMessage {
  if (message.status !== "streaming") return message;
  switch (frame.type) {
    case "activity":
      return { ...message, activity: frame.label };
    case "approval":
      return { ...message, awaitingApproval: true };
    case "snapshot":
      return { ...message, content: frame.content };
    case "delta":
      return { ...message, content: message.content + frame.text, activity: undefined, awaitingApproval: false };
    case "done":
      return { ...message, content: frame.content, status: "complete", evidence: frame.evidence ?? message.evidence };
    case "cancelled":
      return { ...message, content: frame.content, status: "cancelled" };
    case "error":
      return { ...message, status: "failed", errorCode: frame.code, retryable: frame.retryable };
  }
}

function subscribeToNetwork(change: () => void) {
  window.addEventListener("online", change);
  window.addEventListener("offline", change);
  return () => {
    window.removeEventListener("online", change);
    window.removeEventListener("offline", change);
  };
}

const messageLimit = 8000;

export function PermanentGrowthPartnerConversation({
  initial,
  initialInput,
  timeZone,
  nowIso,
  workspaceId,
  viewerId,
  access,
}: {
  initial: ConversationSnapshot | null;
  initialInput?: string;
  timeZone: string;
  nowIso: string;
  workspaceId: string;
  viewerId: string;
  access: ConversationAccess;
}) {
  const conversationId = initial?.conversation.id ?? "";
  const scope = React.useMemo(() => ({ conversationId, workspaceId, viewerId }), [conversationId, workspaceId, viewerId]);
  const [messages, setMessages] = React.useState(initial?.messages ?? []);
  const [hasMore, setHasMore] = React.useState(initial?.hasMore ?? false);
  const [nextCursor, setNextCursor] = React.useState(initial?.nextCursor ?? (initial?.hasMore && initial.messages[0]
    ? { createdAt: initial.messages[0].createdAt, id: initial.messages[0].id }
    : null));
  const [query, setQuery] = React.useState("");
  const [results, setResults] = React.useState<SearchResult[] | null>(null);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [searching, setSearching] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [draft, setDraft] = React.useState<{ text: string; previewId: string | null }>({ text: initialInput ?? "", previewId: null });
  const input = draft.text;
  const [sendBlocker, setSendBlocker] = React.useState(initial?.conversation.sendBlocker);
  const [sending, setSending] = React.useState(false);
  const [stoppingId, setStoppingId] = React.useState<string | null>(null);
  const [issue, setIssue] = React.useState("");
  const [historyUnavailable, setHistoryUnavailable] = React.useState(false);
  const [workspaceChanged, setWorkspaceChanged] = React.useState(false);
  const [showLatest, setShowLatest] = React.useState(false);
  const [showIdeas, setShowIdeas] = React.useState(false);
  const online = React.useSyncExternalStore(subscribeToNetwork, () => navigator.onLine !== false, () => true);
  const retryClientMessageId = React.useRef<{ id: string; content: string } | null>(null);
  const activeRequest = React.useRef<{ controller: AbortController; runId: string | null } | null>(null);
  const composerRef = React.useRef<HTMLTextAreaElement>(null);
  const historyRef = React.useRef<HTMLDivElement>(null);
  const followLatest = React.useRef(true);
  const previousScroll = React.useRef<{ height: number; top: number } | null>(null);
  const hasLoadedOlderPages = React.useRef(false);
  const searchVersion = React.useRef(0);
  const hasStream = messages.some((message) => message.status === "streaming");
  const hasActiveWork = hasStream || messages.some((message) => message.workJobRunning);
  const newestMessage = messages[messages.length - 1];
  const busy = sending || refreshing || !online || workspaceChanged;
  const isEmpty = messages.length === 0 && !results;
  const now = new Date(nowIso);

  const clearSearch = (value = "") => {
    searchVersion.current++;
    setResults(null);
    setSearching(false);
    setQuery(value);
  };

  const search = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const clean = query.trim();
    if (!clean) return clearSearch();
    if (searching || !online || workspaceChanged) return;
    const version = ++searchVersion.current;
    setSearching(true);
    try {
      const response = await searchGrowthPartnerConversationAction(clean, scope);
      if (version !== searchVersion.current) return;
      if (!response.ok) {
        if (response.code === "conflict") return setWorkspaceChanged(true);
        return toast.error(response.error);
      }
      setResults(response.data);
    } catch {
      if (version === searchVersion.current) toast.error("Search could not reach the conversation. Try again.");
    } finally {
      if (version === searchVersion.current) setSearching(false);
    }
  };

  const loadOlder = async () => {
    if (!nextCursor || loadingOlder || !hasMore || !online || workspaceChanged) return;
    setLoadingOlder(true);
    try {
      const response = await loadOlderGrowthPartnerMessagesAction(nextCursor, scope);
      if (!response.ok) {
        if (response.code === "conflict") return setWorkspaceChanged(true);
        return toast.error(response.error);
      }
      const history = historyRef.current;
      if (history) previousScroll.current = { top: history.scrollTop, height: history.scrollHeight };
      setMessages((current) => mergeConversationMessages(current, response.data.messages));
      if (response.data.messages.length > 0) hasLoadedOlderPages.current = true;
      setHasMore(response.data.hasMore);
      setNextCursor(response.data.nextCursor ?? null);
    } catch {
      toast.error("Older messages could not be loaded. Try again.");
    } finally {
      setLoadingOlder(false);
    }
  };

  const refreshConversation = React.useCallback(async (isCurrent: () => boolean = () => true) => {
    try {
      const response = await waitForConversationData(refreshGrowthPartnerConversationAction(scope), 15_000);
      if (!isCurrent()) return false;
      if (!response.ok) {
        if (response.code === "conflict") setWorkspaceChanged(true);
        else setHistoryUnavailable(true);
        return false;
      }
      if (response.data.conversation.id !== scope.conversationId) {
        setWorkspaceChanged(true);
        return false;
      }
      setHistoryUnavailable(false);
      setSendBlocker(response.data.conversation.sendBlocker);
      setMessages((current) => mergeLatestConversationPage(current, response.data.messages));
      if (!hasLoadedOlderPages.current) {
        setHasMore(response.data.hasMore);
        setNextCursor(response.data.nextCursor ?? null);
      }
      return true;
    } catch {
      if (isCurrent()) setHistoryUnavailable(true);
      return false;
    }
  }, [scope]);

  const refreshHistory = async () => {
    if (busy) return;
    setRefreshing(true);
    if (await refreshConversation()) setIssue("");
    setRefreshing(false);
  };

  React.useEffect(() => {
    if (!hasActiveWork || busy || stoppingId) return;
    let stopped = false;
    let inFlight = false;
    let failures = 0;
    let timer: number | undefined;
    const refresh = async () => {
      if (inFlight || stopped || document.hidden) return;
      window.clearTimeout(timer);
      inFlight = true;
      const updated = await refreshConversation(() => !stopped);
      inFlight = false;
      if (stopped) return;
      failures = updated ? 0 : Math.min(failures + 1, 4);
      timer = window.setTimeout(refresh, Math.min((hasStream ? 2000 : 6000) * 2 ** failures, 30000));
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", refresh);
      window.clearTimeout(timer);
    };
  }, [hasActiveWork, hasStream, busy, stoppingId, refreshConversation]);

  React.useEffect(() => () => {
    activeRequest.current?.controller.abort();
    activeRequest.current = null;
  }, []);

  const scrollToLatest = () => {
    followLatest.current = true;
    setShowLatest(false);
    const history = historyRef.current;
    if (history) history.scrollTop = history.scrollHeight;
  };

  React.useLayoutEffect(() => {
    const history = historyRef.current;
    if (!history) return;
    if (previousScroll.current) {
      const { height, top } = previousScroll.current;
      previousScroll.current = null;
      history.scrollTop = history.scrollHeight - height + top;
      followLatest.current = false;
    } else if (followLatest.current) {
      history.scrollTop = history.scrollHeight;
    }
  }, [messages, results]);

  const stopMessage = async (message: ConversationMessage) => {
    if (!message.runId || !message.canControlRun || stoppingId || workspaceChanged) return;
    setStoppingId(message.id);
    try {
      const response = await fetch(`/api/chat/runs/${encodeURIComponent(message.runId)}/stop`, { method: "POST", signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        toast.error(data?.error ?? "The response could not be stopped.");
        return;
      }
      // The stop can land on another server. Detach only the matching local
      // response and let the saved history confirm the final state.
      if (activeRequest.current?.runId === message.runId) activeRequest.current.controller.abort();
      await refreshConversation();
    } catch {
      toast.error("We couldn't confirm the stop request. Refresh the conversation to check its status.");
    } finally {
      setStoppingId(null);
    }
  };

  // Sending a new request and retrying a model turn share the same stream and
  // recovery path. An interrupted HTTP response is never an instruction to resend.
  const postTurn = async (retry?: ConversationMessage) => {
    const content = input.trim();
    if (!initial || busy || sendBlocker || activeRequest.current || (retry ? !retry.canControlRun || retry.retryable === false : !content)) return;
    const request = new AbortController();
    activeRequest.current = { controller: request, runId: null };
    const clientMessageId = retry ? null : retryClientMessageId.current?.content === content
      ? retryClientMessageId.current.id
      : crypto.randomUUID();
    const localId = clientMessageId ? "local-" + clientMessageId : null;
    // Preserve the proposal that was visible when typing began. Refreshes, search
    // results, prefills and automatic recovery must not authorize a different one.
    const expectedPreviewId = !retry && !results && draft.previewId && draft.previewId === latestChatPreviewId(messages)
      ? draft.previewId : undefined;
    const undoPending = () => {
      if (!localId) return;
      setMessages((current) => current.filter((message) => message.id !== localId));
      setDraft((current) => current.text ? current : draft);
    };

    setIssue("");
    setSending(true);
    clearSearch();
    setShowIdeas(false);
    scrollToLatest();
    if (localId && clientMessageId) {
      retryClientMessageId.current = { id: clientMessageId, content };
      setDraft({ text: "", previewId: null });
      const createdAt = new Date().toISOString();
      setMessages((current) => [...current, {
        id: localId, role: "user", authorUserId: null, authorLabel: "You", content,
        status: "complete", runId: null, workJobId: null, workJobRunning: false,
        errorCode: null, evidence: null, createdAt,
      }]);
    }

    let receivedStream = false;
    let acknowledged = false;
    try {
      const response = await waitForConversationData(fetch("/api/chat/send", {
        method: "POST",
        signal: request.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "growth_partner", conversationId,
          expectedViewerId: viewerId,
          expectedPreviewId,
          ...(retry ? { regenerateMessageId: retry.id } : { content, clientMessageId }),
        }),
      }));
      if (request.signal.aborted) return;
      if (!response.ok) {
        const data = await waitForConversationData(response.json().catch(() => null));
        if (request.signal.aborted) return;
        if (response.status === 409 && data?.code === "conflict" && data.reason === "message_already_saved"
          && localId && clientMessageId && data.clientMessageId === clientMessageId && data.conversationId === conversationId
          && typeof data.userMessageId === "string" && data.userMessageId) {
          // The server verified the original sender and exact text. Keep the
          // acknowledged question visible even when history is slow to refresh.
          acknowledged = true;
          retryClientMessageId.current = null;
          setMessages((current) => current.some((m) => m.id === data.userMessageId)
            ? current.filter((m) => m.id !== localId)
            : current.map((m) => m.id === localId ? { ...m, id: data.userMessageId } : m));
          toast.info("This question is already in your saved conversation.");
          await refreshConversation(() => !request.signal.aborted);
          return;
        }
        undoPending();
        if (data?.code === "conflict" && data.reason === "viewer_changed") {
          setWorkspaceChanged(true);
          return;
        }
        const error = typeof data?.error === "string" ? data.error : "We couldn't confirm this request. Refresh the conversation before trying again.";
        setIssue(error);
        if (response.status === 409 || response.status >= 500) await refreshConversation();
        return;
      }
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        receivedStream = true;
        let assistantId: string | null = null;
        for await (const frame of readGrowthPartnerEvents(response, request.signal)) {
          if (request.signal.aborted) return;
          if (frame.type === "ready") {
            if (frame.conversationId !== conversationId) {
              setWorkspaceChanged(true);
              return;
            }
            if (assistantId) continue;
            acknowledged = true;
            if (activeRequest.current?.controller === request) activeRequest.current.runId = frame.runId;
            if (!retry) retryClientMessageId.current = null;
            assistantId = frame.assistantMessageId;
            const createdAt = new Date().toISOString();
            setMessages((current) => {
              const next = current
                .filter((message) => message.id !== retry?.id && (message.id !== localId || frame.userMessageId))
                .map((message) => message.id === localId && frame.userMessageId ? { ...message, id: frame.userMessageId } : message);
              if (next.some((message) => message.id === frame.assistantMessageId)) return next;
              return [...next, {
                id: frame.assistantMessageId, role: "assistant", authorUserId: null,
                authorLabel: "AI Growth Partner", content: "", status: "streaming",
                runId: frame.runId, canControlRun: true, workJobId: null, workJobRunning: false,
                errorCode: null, evidence: frame.evidence ?? null, createdAt,
              }];
            });
          } else {
            if (frame.type === "error") {
              // A declined connection already has an inline explanation and a draft banner.
              // Stay in draft mode even when the history refresh is temporarily unavailable.
              if (frame.code === "partner_connection_required" && assistantId) setSendBlocker("connection");
              else setIssue(frame.message);
            }
            if (!assistantId) continue;
            const id = assistantId;
            setMessages((current) => current.map((message) => message.id === id ? applyResponseFrame(message, frame) : message));
            if (frame.type === "done" || frame.type === "cancelled" || frame.type === "error") break;
          }
        }
        if (!acknowledged) {
          undoPending();
          setIssue((previous) => previous || "We couldn't confirm delivery. Check the saved conversation before sending again.");
        }
      } else {
        const result = await waitForConversationData(response.json().catch(() => null));
        if (result?.conversationId !== conversationId) {
          undoPending();
          if (result?.conversationId) setWorkspaceChanged(true);
          else setIssue("We couldn't confirm delivery. Refresh the conversation before sending again.");
          return;
        }
        acknowledged = true;
        if (!retry) retryClientMessageId.current = null;
        setMessages((current) => current.filter((message) => message.id !== localId));
      }
      await refreshConversation(() => !request.signal.aborted);
    } catch (error) {
      if (request.signal.aborted) return;
      const timedOut = error instanceof ConversationIdleTimeout;
      if (timedOut) request.abort();
      if (!acknowledged) undoPending();
      if (!acknowledged) {
        setIssue(retry
          ? "We couldn’t confirm the retry. Check the saved conversation before trying again."
          : "Connection lost. Your draft is here. Check the saved conversation before sending again.");
      }
      if (receivedStream || retry || timedOut) await refreshConversation(() => activeRequest.current?.controller === request);
    } finally {
      if (activeRequest.current?.controller === request) activeRequest.current = null;
      setSending(false);
    }
  };

  const prompts = [
    ...(access.followUps ? [{ icon: Users, name: "Lead follow-ups", text: "Which leads should we follow up on?" }] : []),
    ...(access.appointments ? [{ icon: CalendarDays, name: "Today’s schedule", text: "Show appointments today" }] : []),
    ...(!isEmpty && access.activity ? [{ icon: ChartNoAxesColumn, name: "Weekly progress", text: "What work was completed this week?" }] : []),
    { icon: Brain, name: "Business context", text: "Review my active Business Brain and goals" },
  ].slice(0, 3);
  const showPrompts = !results && (isEmpty || showIdeas) && (!input.trim() || prompts.some((prompt) => prompt.text === input));
  const applyPrompt = (text: string) => {
    setDraft({ text, previewId: null });
    setIssue("");
    setShowIdeas(false);
    composerRef.current?.focus();
  };

  return (
    <div className="mx-auto w-full max-w-[1040px] space-y-4 pb-8">
      <header className="flex min-w-0 items-center justify-between gap-2 sm:gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <PartnerMark className="size-11 sm:size-[52px]" />
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[28px]">AI Growth Partner</h1>
            <p className="mt-1 text-[12px] leading-snug text-muted sm:text-[13px]">
              {initial ? "Shared with members who have AI access" : "Setup in progress"}
              {newestMessage && !workspaceChanged && <time className="hidden lg:inline" dateTime={newestMessage.createdAt}> · Latest message {fullTimestamp(newestMessage.createdAt, timeZone)}</time>}
            </p>
          </div>
        </div>
        <ButtonLink href="/growth-partner" variant="secondary" size="sm" className="shrink-0" title="Partner Control Center">
          <Settings2 className="size-4" aria-hidden /><span className="sr-only sm:not-sr-only">Partner Control Center</span>
        </ButtonLink>
      </header>

      {!initial ? (
        <Card className="border border-line bg-surface shadow-soft">
          <CardContent className="flex flex-col items-center px-6 py-12 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl border border-line bg-surface-2 text-muted"><MessageSquareText className="size-5" aria-hidden /></div>
            <h2 className="mt-4 text-[17px] font-semibold text-ink">Your AI Growth Partner is still being set up</h2>
            <p className="mt-2 max-w-lg text-[14px] leading-relaxed text-muted">Your shared conversation will be ready when setup is complete. Previous role profile histories remain saved.</p>
            <ButtonLink href="/growth-partner" variant="secondary" size="md" className="mt-5">Review setup <ArrowUpRight className="size-4" aria-hidden /></ButtonLink>
          </CardContent>
        </Card>
      ) : workspaceChanged ? (
        <Card role="alert" className="border border-warning/30 bg-surface p-6 shadow-soft">
          <h2 className="text-[17px] font-semibold text-ink">This conversation has changed</h2>
          <p className="mt-1 text-[14px] text-muted">Reload to see the active account, workspace and conversation. No request will be sent automatically.</p>
          {/* A full GET resets the previous account's client state and drops any draft in the URL. */}
          <form method="get" action="/growth-partner/conversation">
            <Button className="mt-4" type="submit" variant="secondary">Reload conversation</Button>
          </form>
        </Card>
      ) : (
        <Card className="overflow-hidden border border-line bg-surface shadow-soft">
          <div className="flex items-center justify-between gap-1 border-b border-line px-3 py-2.5 sm:gap-3 sm:px-5 sm:py-3">
            <form role="search" onSubmit={search} className="flex min-w-0 flex-1 items-center gap-1 sm:max-w-md sm:gap-2">
              <label className="sr-only" htmlFor="growth-conversation-search">Search permanent conversation</label>
              <Input id="growth-conversation-search" type="search" maxLength={120} value={query} onChange={(event) => clearSearch(event.target.value)}
                placeholder="Search history" className="min-w-0 flex-1 bg-surface-2/50 px-3 shadow-none" />
              <Button type="submit" variant="secondary" size="sm" loading={searching} disabled={!online || !query.trim()} title="Search">
                {!searching && <Search className="size-4" aria-hidden />}<span className="sr-only sm:not-sr-only">Search</span>
              </Button>
            </form>
            <Button type="button" variant="ghost" size="sm" title="Refresh conversation" loading={refreshing} disabled={busy} onClick={refreshHistory}>
              {!refreshing && <RefreshCw className="size-4" aria-hidden />}<span className="sr-only sm:not-sr-only">Refresh conversation</span>
            </Button>
          </div>
          <CardContent className="space-y-4 p-3.5 sm:space-y-5 sm:p-6">
            {!online && <p role="status" className="flex items-center gap-2 rounded-xl bg-warning-soft px-3 py-2 text-[13px] text-warning-ink">
              <WifiOff aria-hidden className="size-4 shrink-0" /> You’re offline. You can draft a message here and send it when you reconnect.
            </p>}
            {results ? (
              <section aria-live="polite" aria-label="Search results" className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-[13px] leading-relaxed text-muted">{results.length} {results.length === 1 ? "match" : "matches"} in the shared conversation or your saved history with previous profiles. Only you can see that earlier history.</p>
                  <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={() => clearSearch()}><X className="size-4" aria-hidden />Clear</Button>
                </div>
                {results.length === 0 ? <p className="rounded-xl border border-line bg-surface-2/50 px-4 py-7 text-center text-[13px] text-muted">No messages matched that search.</p> : results.map((result) => (
                  <article key={result.id} className="rounded-xl border border-line bg-surface-2/40 p-4 [overflow-wrap:anywhere]">
                    <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px]">
                      <span className="font-semibold text-ink-2">{result.source === "previous_profile" && result.role === "assistant" ? result.profileLabel || "Previous profile" : messageLabel(result)}</span>
                      {result.source === "previous_profile" && <Badge tone="neutral">Previous profile history</Badge>}
                      <time className="text-faint" dateTime={result.createdAt}>{fullTimestamp(result.createdAt, timeZone)}</time>
                    </div>
                    <Markdown>{result.excerpt}</Markdown>
                  </article>
                ))}
              </section>
            ) : isEmpty ? (
              <div className="relative isolate space-y-1 px-1 pt-1 sm:pb-1 sm:pt-4 sm:text-center">
                <div aria-hidden className="pointer-events-none absolute -inset-x-6 -top-6 -bottom-10 -z-10 bg-[radial-gradient(70%_100%_at_50%_0%,var(--primary-soft),transparent)]" />
                <h2 className="text-[18px] font-semibold tracking-tight text-ink sm:text-[26px]">What should we focus on?</h2>
                <p className="text-[13px] leading-relaxed text-muted sm:text-[14px]">
                  {sendBlocker ? "Start a draft or choose a suggestion below. You can edit it here." : "Ask a question or pick a suggestion to edit before sending."}
                </p>
              </div>
            ) : (
              <div className="relative">
                <div ref={historyRef} tabIndex={0} role="region" aria-label="Saved messages"
                  className="max-h-[clamp(240px,48dvh,640px)] space-y-4 overflow-y-auto rounded-xl px-1 py-2 outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-primary/50 sm:pr-3"
                  onScroll={(event) => {
                    const panel = event.currentTarget;
                    followLatest.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 72;
                    setShowLatest(!followLatest.current);
                  }}>
                  {hasMore && <div className="text-center"><Button type="button" variant="secondary" size="sm" disabled={!online} loading={loadingOlder} onClick={loadOlder}>Load older messages</Button></div>}
                  <ConversationTimeline messages={messages} now={now} timeZone={timeZone} onStop={stopMessage} onRetry={postTurn}
                    canViewApprovals={access.approvals} disableRetry={busy || Boolean(sendBlocker)} stoppingId={stoppingId} />
                </div>
                {showLatest && <Button type="button" variant="secondary" size="sm" onClick={scrollToLatest} className="!absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full">
                  <ArrowDown aria-hidden className="size-4" />Latest messages
                </Button>}
              </div>
            )}
            {(issue || historyUnavailable) && (
              <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/25 bg-warning-soft/60 px-3 py-2.5 text-[13px] leading-relaxed text-warning-ink">
                <CircleAlert className="size-4 shrink-0" aria-hidden />
                <div className="min-w-[min(100%,180px)] flex-1 [overflow-wrap:anywhere]">
                  {issue && <p>{issue}</p>}
                  {historyUnavailable && <p>Saved history is temporarily unavailable. Refresh before repeating a request.</p>}
                </div>
                <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={refreshHistory}>Check history</Button>
              </div>
            )}
            {sendBlocker && online && (
              <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-warning/25 bg-warning-soft/60 px-3 py-2 text-[13px] leading-relaxed text-warning-ink">
                <p className="min-w-[min(100%,200px)] flex-1"><strong>Draft only.</strong> {draftReasons[sendBlocker]} <Link href="/growth-partner" prefetch={false} className="font-semibold underline underline-offset-2">Review setup</Link></p>
                <Button type="button" variant="secondary" size="sm" onClick={refreshHistory} disabled={busy}>Check again</Button>
              </div>
            )}
            <form onSubmit={(event) => { event.preventDefault(); void postTurn(); }}
              className="rounded-2xl border border-line-strong bg-surface p-3 shadow-soft transition focus-within:border-primary/60 focus-within:ring-4 focus-within:ring-primary/10 sm:p-4">
              <label className="sr-only" htmlFor="growth-partner-message">Message the AI Growth Partner</label>
              <textarea
                ref={composerRef}
                id="growth-partner-message"
                aria-describedby="growth-partner-message-help"
                value={input}
                onChange={(event) => {
                  const text = event.target.value;
                  const previewId = !text.trim() || results ? null : input.trim() ? draft.previewId : latestChatPreviewId(messages);
                  setDraft({ text, previewId });
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !sendBlocker && online) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                maxLength={messageLimit}
                rows={2}
                placeholder={isEmpty ? "Ask about leads, goals or your day…" : "Ask a follow-up question…"}
                disabled={sending}
                className="block min-h-[60px] max-h-[clamp(108px,25dvh,208px)] w-full resize-y bg-transparent text-[16px] leading-relaxed text-ink outline-none placeholder:text-muted disabled:opacity-60 [field-sizing:content]"
              />
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-muted">
                  {!isEmpty && !results && !input.trim() && (
                    <Button type="button" variant="soft" size="sm" onClick={() => setShowIdeas(!showIdeas)} aria-expanded={showIdeas} disabled={sending}>
                      <Sparkles aria-hidden className="size-4" />Ideas
                    </Button>
                  )}
                  {input.length >= messageLimit - 500
                    ? <span role="status" className="tabular-nums">{messageLimit - input.length} characters left</span>
                    : <span className="hidden sm:inline">{sendBlocker || !online ? "Drafts stay on this page" : "Enter to send · Shift + Enter for a new line"}</span>}
                </div>
                <Button type="submit" variant="brand" size="md" loading={sending} disabled={!input.trim() || busy || Boolean(sendBlocker)}>
                  {!sending && <Send className="size-4" aria-hidden />} {sending ? "Working…" : "Send"}
                </Button>
              </div>
            </form>
            {showPrompts && (
              <div role="group" aria-label="Suggested questions" className="grid gap-2 sm:grid-flow-col sm:auto-cols-fr sm:gap-3">
                {prompts.map(({ icon: Icon, name, text }) => (
                  <button key={text} type="button" disabled={sending} onClick={() => applyPrompt(text)}
                    className="group flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-surface-2/45 px-3 py-2.5 text-left transition hover:border-primary/35 hover:bg-primary-soft/45 focus-visible:outline-2 focus-visible:outline-primary sm:items-start sm:p-4">
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary-soft text-primary-ink">
                      <Icon className="size-4" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1 text-[13px] leading-snug text-ink-2">
                      <span className="mb-1 hidden font-semibold text-ink sm:block">{name}</span>
                      {text}
                    </span>
                    <ArrowUpRight className="size-4 shrink-0 text-muted group-hover:text-primary-ink" aria-hidden />
                  </button>
                ))}
              </div>
            )}
            <p id="growth-partner-message-help" className="flex items-start gap-2 text-[12px] leading-relaxed text-muted">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary-ink" aria-hidden />
              <span>Your workspace permissions and approval rules apply. Keep passwords and private keys out of this shared conversation.</span>
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
