// @vitest-environment jsdom
import * as React from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { KnowledgeCenter, type KnowledgeRevisionView } from "@/components/knowledge/knowledge-center";

const server = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn(), retry: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: server.refresh }) }));
vi.mock("@/app/actions/knowledge", () => ({ saveKnowledgeAction: server.save }));
vi.mock("@/app/actions/workforce-knowledge", () => ({ reprocessKnowledgeDocumentAction: server.retry }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({ media: query, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });
const scope = { workspaceId: "example", viewerId: "member" };
const section = { key: "faq", label: "FAQs", hint: "Common questions", content: "Open weekdays", version: 3, revision: 3, updatedAt: "2026-12-01T00:00:00Z", appliedAt: "2026-12-01T00:00:00Z", held: false, updatedBy: null };
const props = { scope, canEdit: true, sections: [section], documents: [], accept: ".txt", timeZone: "UTC" };
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const input = () => screen.getByRole("textbox", { name: "FAQs" }) as HTMLTextAreaElement;

describe("Knowledge Center editor", () => {
  it("tracks new server text until a local draft is started and prevents a conflicting overwrite", () => {
    const { rerender } = render(<KnowledgeCenter {...props} />);
    const latest = { ...section, version: 4, revision: 4, content: "Open daily" };
    rerender(<KnowledgeCenter {...props} sections={[latest]} />);
    expect(input().value).toBe(latest.content);
    fireEvent.change(input(), { target: { value: "Local draft" } });
    rerender(<KnowledgeCenter {...props} sections={[{ ...latest, revision: 5, version: 5, content: "Closed now" }]} />);
    expect(input().value).toBe("Local draft");
    expect(button("Save").disabled).toBe(true);
    fireEvent.click(button("Load latest version"));
    expect(input().value).toBe("Closed now");
    expect(server.save).not.toHaveBeenCalled();
  });

  it("keeps a draft and avoids replaying a save after an interrupted response", async () => {
    server.save.mockRejectedValueOnce(new Error("offline"));
    const { rerender } = render(<KnowledgeCenter {...props} />);
    fireEvent.change(input(), { target: { value: "Try the front door." } });
    fireEvent.click(button("Save"));
    expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm");
    expect(server.save).toHaveBeenCalledWith("faq", "Try the front door.", { ...scope, revision: 3, held: false });
    expect(input().value).toBe("Try the front door.");
    expect(input().readOnly).toBe(false);
    expect(button("Save").disabled).toBe(true);
    fireEvent.click(button("Check latest version"));
    expect(server.refresh).toHaveBeenCalledOnce();
    expect(server.save).toHaveBeenCalledOnce();
    rerender(<KnowledgeCenter {...props} sections={[{ ...section, revision: 4, version: 4, content: "Try the front door." }]} />);
    rerender(<KnowledgeCenter {...props} sections={[{ ...section, revision: 5, version: 5, content: "Try the side door." }]} />);
    expect(input().value).toBe("Try the side door.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps proposed and approved wording distinct and locates an empty section from a filtered view", () => {
    const pending = { ...section, held: true, pendingContent: "Weekend hours", revision: 4 };
    const blank = { ...section, key: "business_description", label: "Business description", content: "", updatedAt: null, appliedAt: null, revision: 0, version: 0 };
    render(<KnowledgeCenter {...props} sections={[pending, blank]} />);
    expect(screen.getByText("1 of 2 with approved text")).toBeTruthy();
    expect((screen.getByLabelText("FAQs · Proposed update") as HTMLTextAreaElement).value).toBe("Weekend hours");
    expect(screen.getByText("View approved text")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "  WEEKEND  " } });
    expect(screen.getByLabelText("FAQs · Proposed update")).toBeTruthy();
    fireEvent.click(button("Add business description"));
    expect(document.activeElement).toBe(screen.getByLabelText("Business description"));
    expect((document.activeElement as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps a held first draft out of missing sections and never invites a viewer to edit", () => {
    render(<KnowledgeCenter {...props} canEdit={false} sections={[{ ...section, held: true, pendingContent: "Under review", content: "", appliedAt: null }]} />);
    expect(screen.getByText("0 of 1 with approved text")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(button("Needs information"));
    expect(screen.getByText("No empty sections in this view.")).toBeTruthy();
    fireEvent.click(button("In review"));
    expect((screen.getByLabelText("FAQs · Proposed update") as HTMLTextAreaElement).readOnly).toBe(true);
  });

  it("distinguishes identical revisions and handles an unconfirmed restore", async () => {
    const rows = [3, 1].map((version): KnowledgeRevisionView => ({
      id: "r" + version, version, content: section.content, review_status: "approved", risk_flags: [],
      source: "client", restored_from_version: null, created_at: section.updatedAt, actor_name: null,
    }));
    const restore = vi.fn().mockRejectedValueOnce(new Error("offline"));
    render(<KnowledgeCenter {...props} loadHistory={async () => ({ ok: true, data: rows })} restoreRevision={restore} />);
    fireEvent.click(button("Version history for FAQs"));
    expect(await screen.findAllByText("In use now")).toHaveLength(1);
    fireEvent.click(button("Restore version 1 of FAQs"));
    await screen.findByText(/couldn’t confirm the restore/);
    expect(restore).toHaveBeenCalledWith("faq", "r1", { ...scope, revision: 3, held: false });
    expect(screen.queryByRole("button", { name: "Restore version 1 of FAQs" })).toBeNull();
  });

  it("scopes uploads and waits for a manual check if their result is unknown", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", send);
    render(<KnowledgeCenter {...props} />);
    const upload = screen.getByLabelText("Upload a reference document");
    fireEvent.change(upload, { target: { files: [new File(["Example"], "test.txt")] } });
    await waitFor(() => expect(button("Check files")).toBeTruthy());
    const body = send.mock.calls[0][1].body as FormData;
    expect(body.get("workspaceId")).toBe(scope.workspaceId);
    expect(body.get("viewerId")).toBe(scope.viewerId);
    expect(button("Choose file").disabled).toBe(true);
    fireEvent.click(button("Check files"));
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps a processed file waiting for review and blocks repeated deletes after a dropped response", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline"));
    vi.stubGlobal("fetch", send);
    server.retry.mockResolvedValueOnce({ ok: true, data: { status: "ready", held: true, hasText: false } });
    const file = { id: "sample", filename: "terms.txt", mime_type: "text/plain", size_bytes: 20, status: "failed",
      created_at: section.updatedAt, applied_at: null, has_text: false, uploaded_by_name: null };
    render(<KnowledgeCenter {...props} documents={[file]} />);
    fireEvent.click(button("Retry processing terms.txt"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("Document held for review", expect.any(Object)));
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(button("Delete terms.txt"));
    fireEvent.click(button("Delete"));
    await waitFor(() => expect(button("Check files")).toBeTruthy());
    expect(send).toHaveBeenCalledExactlyOnceWith("/api/knowledge/documents/sample", { method: "DELETE" });
    expect(button("Delete terms.txt").disabled).toBe(true);
    expect(button("Retry processing terms.txt").disabled).toBe(true);
  });
});
