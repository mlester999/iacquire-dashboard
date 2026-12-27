// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LeadsWorkspace } from "@/components/leads/leads-workspace";
import { targetingSchema, TARGETING_CHANGED, type Targeting } from "@/lib/leads-targeting";
import { parseLeadView } from "@/lib/lead-view";
import { createResearchAction, requestCrmImportAction, retryResearchAction, reviewLeadsAction, saveTargetingAction } from "@/app/actions/leads";
import { toast } from "sonner";

vi.mock("@/app/actions/leads", async (original) => ({
  ...(await original<typeof import("@/app/actions/leads")>()),
  createResearchAction: vi.fn(),
  requestCrmImportAction: vi.fn(),
  retryResearchAction: vi.fn(),
  reviewLeadsAction: vi.fn(),
  saveTargetingAction: vi.fn(),
}));

const { push, replace } = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh() {}, push, replace }),
  usePathname: () => "/leads",
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const scope = { workspaceId: "qa-org", viewerId: "qa-viewer" };
const baseLead = {
  id: "a8ba9880-2ca7-40f4-9580-0d6711a40001",
  business_name: "Evidence Clinic",
  website: "https://clinic.example",
  domain: "clinic.example",
  industry: "Healthcare",
  location: "Denver",
  score: 76,
  score_breakdown: { service_fit: 25, problem_evidence: 18, buying_intent: 12, market_fit: 13, source_quality: 8 },
  qualification_summary: "The clinic is hiring scheduling staff and has a public website.",
  qualification_state: "evidence_backed" as const,
  qualification_reasons: ["At least one cited source, a website and a qualification explanation are present."],
  recommended_next_action: "Review the cited evidence and decide whether this lead fits.",
  buying_signals: ["Hiring scheduling staff"],
  signal_records: [{
    signal: "Hiring scheduling staff",
    source: "clinic.example",
    evidence_url: "https://clinic.example/careers",
    recorded_at: "2026-11-04T10:00:00.000Z",
    confidence: 0.78,
    client_fit: "Scheduling support is relevant to the stated service.",
  }],
  evidence: [{ url: "https://clinic.example/careers", observed_at: null, summary: "Hiring a scheduling coordinator." }],
  duplicate_status: "no_match",
  duplicate_matches: [],
  public_contact: {},
  review_status: "pending" as const,
  crm_sync_status: "not_synced",
  created_at: "2026-11-04T10:00:00.000Z",
};

type WorkspaceProps = React.ComponentProps<typeof LeadsWorkspace>;
function renderWorkspace(lead: WorkspaceProps["leads"][number], canUpload = false, initialTab = "review", research: Partial<Pick<WorkspaceProps, "requests" | "hunterReady" | "hunterStatus">> = {}) {
  return render(
    <LeadsWorkspace
      leads={[lead]}
      requests={[]}
      targeting={targetingSchema.parse({})}
      hunterReady={true}
      hunterStatus="online"
      canResearch={true}
      canUpload={canUpload}
      canReview={true}
      canViewApprovals={true}
      canExport={false}
      scope={scope}
      view={parseLeadView({ tab: initialTab }, canUpload)}
      counts={{ total: 1, pending: Number(lead.review_status === "pending"), approved: Number(lead.review_status === "approved"), matching: 1 }}
      timeZone="UTC"
      {...research}
    />,
  );
}

function targetingEditor(targeting: Targeting) {
  return <LeadsWorkspace scope={scope} view={parseLeadView({ tab: "targeting" }, false)}
    leads={[]} counts={{ total: 0, pending: 0, approved: 0, matching: 0 }} canReview canExport canViewApprovals canResearch
    targeting={targeting} requests={[]} hunterReady={false} hunterStatus="setup_required" timeZone="UTC" />;
}

describe("targeting drafts", () => {
  it.each([
    ["industries", "Industries", 15],
    ["countries", "Countries", 15],
    ["regions", "Regions or cities", 20],
    ["servicesNeeded", "Services they need", 15],
    ["keywords", "Keywords", 20],
    ["buyingSignals", "Buying signals", 15],
    ["excluded", "Exclude these businesses or domains", 30],
  ] as const)("allows and enforces the %s limit without dropping over-limit input", (key, label, max) => {
    const saved = targetingSchema.parse({ [key]: Array.from({ length: max - 1 }, (_, i) => "Item " + i) });
    render(targetingEditor(saved));
    const input = screen.getByLabelText(label);
    const save = screen.getByRole("button", { name: "Save targeting rules" });
    fireEvent.change(input, { target: { value: "Final item" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("Final item")).toBeTruthy();
    expect(save).toHaveProperty("disabled", false);
    fireEvent.change(input, { target: { value: "One more" } });
    fireEvent.keyDown(input, { key: "," });
    fireEvent.blur(input);
    expect(input).toHaveProperty("value", "One more");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain(`up to ${max} items`);
    expect(save).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Remove Final item" }));
    expect(input).toHaveProperty("value", "One more");
    expect(save).toHaveProperty("disabled", false);
  });

  it("preserves overlong, duplicate and focused entries until they can be saved unchanged", async () => {
    const saved = targetingSchema.parse({ industries: ["Roofing"] });
    const valid = "x".repeat(120);
    const next = { ...saved, industries: ["Roofing", valid] };
    vi.mocked(saveTargetingAction).mockResolvedValueOnce({ ok: true, data: next });
    render(targetingEditor(saved));
    const input = screen.getByLabelText("Industries");
    const save = screen.getByRole("button", { name: "Save targeting rules" });
    for (const draft of ["roofing", valid + "x"]) {
      fireEvent.change(input, { target: { value: draft } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(input).toHaveProperty("value", draft);
      expect(save).toHaveProperty("disabled", true);
    }
    fireEvent.change(input, { target: { value: valid } });
    fireEvent.click(save);
    await waitFor(() => expect(saveTargetingAction).toHaveBeenCalledExactlyOnceWith(scope, next, saved));
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    expect(screen.getByText(valid)).toBeTruthy();
  });

  it("refreshes an untouched editor but keeps unsaved drafts tied to their original baseline", () => {
    const initial = targetingSchema.parse({});
    const latest = { ...initial, minimumCriteria: "Roofers" };
    const editor = render(targetingEditor(initial));
    editor.rerender(targetingEditor(latest));
    const input = screen.getByLabelText("Minimum qualification criteria");
    expect(input).toHaveProperty("value", "Roofers");
    fireEvent.change(input, { target: { value: "Local draft" } });
    editor.rerender(targetingEditor({ ...latest, minimumCriteria: "Another editor" }));
    expect(input).toHaveProperty("value", "Local draft");
    expect(screen.getByRole("alert").textContent).toContain(TARGETING_CHANGED);
    expect(screen.getByRole("button", { name: "Save targeting rules" })).toHaveProperty("disabled", true);
  });

  it("keeps a draft after a conflict returned by the server and opens comparison separately", async () => {
    const initial = targetingSchema.parse({});
    vi.mocked(saveTargetingAction).mockResolvedValueOnce({ ok: false, code: "conflict", error: TARGETING_CHANGED });
    render(targetingEditor(initial));
    const input = screen.getByLabelText("Minimum qualification criteria");
    fireEvent.change(input, { target: { value: "Local draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save targeting rules" }));
    expect((await screen.findByRole("alert")).textContent).toContain(TARGETING_CHANGED);
    expect(input).toHaveProperty("value", "Local draft");
    const link = screen.getByRole("link", { name: "Compare saved rules" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("href")).toBe("/leads?tab=targeting");
    expect(saveTargetingAction).toHaveBeenCalledExactlyOnceWith(scope, { ...initial, minimumCriteria: "Local draft" }, initial);
  });
});

describe("lead signal review", () => {
  it.each([true, false])("keeps the prompt and clears the busy state after a lost response (ready=%s)", async (ready) => {
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    vi.mocked(createResearchAction).mockRejectedValueOnce(new Error("private transport details"));
    renderWorkspace(baseLead, false, "research", { hunterReady: ready, hunterStatus: ready ? "online" : "setup_required" });
    const prompt = "Find dental clinics in Singapore";
    const field = screen.getByLabelText("What should AI Growth Partner look for?");
    fireEvent.change(field, { target: { value: prompt } });
    const button = screen.getByRole("button", { name: ready ? "Start research" : "Save request" });
    fireEvent.click(button);
    await waitFor(() => expect(error).toHaveBeenCalledWith("We couldn't confirm the request. Check Research history before trying again."));
    expect(createResearchAction).toHaveBeenCalledExactlyOnceWith(scope, prompt, "business", ready ? "run" : "save");
    expect(field).toHaveProperty("value", prompt);
    expect(button).toHaveProperty("disabled", false);
  });

  it("shows saved requests neutrally, retains previous profiles for review and handles a lost retry response", async () => {
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    vi.mocked(retryResearchAction).mockRejectedValueOnce(new Error("private transport details"));
    const saved = {
      id: "saved", prompt: "Find dental clinics", campaign_type: "business", status: "waiting_for_agent",
      created_at: "2026-11-04T10:00:00.000Z", completed_at: null, result_count: 0, failure_reason: "Saved without starting research.",
      requested_by_name: null, work_job_id: null, job_status: null, job_stage: null, job_stage_label: null, job_progress: null,
    };
    renderWorkspace(baseLead, false, "research", { requests: [
      saved,
      { ...saved, id: "old", prompt: "Previous request", retained_profile: true, failure_reason: null },
    ] });
    expect(screen.getByText(saved.failure_reason).className).not.toContain("text-danger");
    expect(screen.getByText("Previous request")).toBeTruthy();
    expect(screen.getByText(/Create a new request to use AI Growth Partner/)).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Run now" });
    fireEvent.click(retry);
    await waitFor(() => expect(error).toHaveBeenCalledWith("We couldn't confirm the request. Check Research history before trying again."));
    expect(retryResearchAction).toHaveBeenCalledExactlyOnceWith(scope, saved.id);
    expect(retry).toHaveProperty("disabled", false);
  });

  it("shows the cited source, timestamp, confidence estimate and server qualification action", async () => {
    renderWorkspace(baseLead);
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));

    expect(await screen.findByText("Hiring scheduling staff")).toBeTruthy();
    expect(screen.getByText("AI estimate 78%")).toBeTruthy();
    expect(screen.getByText("Scheduling support is relevant to the stated service.")).toBeTruthy();
    expect(screen.getByText("Review the cited evidence and decide whether this lead fits.")).toBeTruthy();
    expect(screen.getByText(/Recorded/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /clinic\.example/ })[0].getAttribute("href")).toBe("https://clinic.example/careers");
  });

  it("labels legacy text signals as lacking per-signal evidence and confidence", async () => {
    renderWorkspace({ ...baseLead, buying_signals: ["Legacy signal"], signal_records: [] });
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));

    expect(await screen.findByText("Older signals")).toBeTruthy();
    expect(screen.getByText("These records predate per-signal source links and confidence estimates.")).toBeTruthy();
  });

  it("displays workspace sources without an AI fit score", async () => {
    renderWorkspace({
      ...baseLead,
      source_platform: "tenant_upload",
      score: null,
      qualification_summary: null,
      signal_records: [],
      buying_signals: [],
      evidence: [{ url: "https://clinic.example/source", source: "tenant_upload", observed_at: null }],
    }, true);
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));
    expect(await screen.findByText("Link supplied by your workspace")).toBeTruthy();
    expect(screen.getByText("Workspace CSV")).toBeTruthy();
    expect(screen.getByText("Source link supplied")).toBeTruthy();
    expect(screen.queryByText("of 100")).toBeNull();
  });

  it("requires a reviewer citation before approving a directory-only lead", async () => {
    renderWorkspace({
      ...baseLead,
      website: null,
      source_platform: "approved_source",
      qualification_state: "needs_evidence",
      evidence: [{ url: "https://ratings.food.gov.uk/business/42", source: "fsa_directory" }],
    });
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));
    expect(await screen.findByRole("heading", { name: "Add first-party evidence" })).toBeTruthy();
    expect(screen.getByLabelText("Company page")).toHaveProperty("type", "url");
    expect(screen.getByRole("checkbox", { name: /I checked this public page/ })).toHaveProperty("required", true);
    expect(screen.queryByRole("button", { name: "Approve lead" })).toBeNull();
  });

  it("opens the linked native CRM task workspace after an approved import", async () => {
    const id = "a8ba9880-2ca7-40f4-9580-0d6711a40002";
    renderWorkspace({ ...baseLead, review_status: "approved", crm_sync_status: "synced", crm_company_id: id }, false, "all");
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));
    expect((await screen.findByRole("link", { name: "Open CRM tasks" })).getAttribute("href")).toBe(`/crm/companies/${id}?tab=tasks`);
    expect(screen.queryByRole("button", { name: "Request CRM import" })).toBeNull();
  });

  it("opens saved handoff findings and can remove just the handoff filter", () => {
    renderWorkspace({ ...baseLead, review_status: "approved" }, false, "approved");
    expect(screen.getByText("Approved leads awaiting a CRM handoff")).toBeTruthy();
    expect(screen.getByRole("row", { name: /Evidence Clinic/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all approved" }));
    expect(push).toHaveBeenCalledWith("/leads?tab=all&status=approved", { scroll: false });
  });

  it("scopes a rejection to the displayed account and pending rows", async () => {
    vi.mocked(reviewLeadsAction).mockResolvedValueOnce({ ok: true, data: { updated: 1 } });
    const approved = { ...baseLead, id: "approved", business_name: "Reviewed Inc", review_status: "approved" as const };
    render(<LeadsWorkspace scope={scope} view={parseLeadView({ tab: "all" }, false)}
      leads={[baseLead, approved]} counts={{ total: 2, pending: 1, approved: 1, matching: 2 }}
      canReview canExport canViewApprovals={false} canResearch={false} targeting={null} requests={[]} hunterReady={false} hunterStatus="setup_required" timeZone="UTC" />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all leads on this page" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject 1" }));
    await waitFor(() => expect(reviewLeadsAction).toHaveBeenCalledExactlyOnceWith(scope, [baseLead.id], "reject"));
    expect(screen.queryByText(/You can save research requests now/)).toBeNull();
  });

  it("clears the selection and searches the full queue instead of just this page", async () => {
    renderWorkspace(baseLead);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all leads on this page" }));
    expect(screen.getByRole("button", { name: "Approve 1" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search leads"), { target: { value: "Clinic 100%" } });
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/leads?tab=review&q=Clinic+100%25", { scroll: false }));
    expect(screen.queryByRole("button", { name: "Approve 1" })).toBeNull();
  });

  it.each([true, false])("keeps a CRM request pending without leaving the lead (can view approvals=%s)", async (canViewApprovals) => {
    const notification = vi.spyOn(toast, "success").mockReturnValue(1);
    vi.mocked(requestCrmImportAction).mockResolvedValueOnce({ ok: true, data: { approvalId: "mock-approval" } });
    const workspace = (status: string) => <LeadsWorkspace scope={scope} view={parseLeadView({ tab: "all" }, false)}
      leads={[{ ...baseLead, review_status: "approved", crm_sync_status: status }]} counts={{ total: 1, pending: 0, approved: 1, matching: 1 }}
      canReview canExport canViewApprovals={canViewApprovals} canResearch={false} targeting={null} requests={[]} hunterReady={false} hunterStatus="setup_required" timeZone="UTC" />;
    const editor = render(workspace("not_synced"));
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Request CRM import" }));
    await waitFor(() => expect(notification).toHaveBeenCalledWith(expect.stringContaining("An approver must review"),
      canViewApprovals ? expect.objectContaining({ action: expect.objectContaining({ label: "Approvals" }) }) : undefined));
    editor.rerender(workspace("awaiting_approval"));
    expect(await screen.findByText(/An approver must review this request/)).toBeTruthy();
    expect(Boolean(screen.queryByRole("link", { name: "Open approvals" }))).toBe(canViewApprovals);
    expect(screen.queryByRole("button", { name: "Request CRM import" })).toBeNull();
    expect(requestCrmImportAction).toHaveBeenCalledExactlyOnceWith(scope, [baseLead.id]);
    expect(push).not.toHaveBeenCalled();
  });

  it("distinguishes an approval request from an imported lead", async () => {
    renderWorkspace({ ...baseLead, review_status: "approved", crm_sync_status: "awaiting_approval" }, false, "all");
    fireEvent.click(screen.getByRole("row", { name: /Evidence Clinic/ }));
    expect(await screen.findByText(/An approver must review this request/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open approvals" }).getAttribute("href")).toBe("/approvals");
    expect(screen.queryByRole("button", { name: "Request CRM import" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open CRM tasks" })).toBeNull();
  });

  it("requires a CSV and rights acknowledgement from workspace owners or admins", async () => {
    renderWorkspace(baseLead, true);
    await userEvent.setup().click(screen.getByRole("tab", { name: "Upload CSV" }));
    expect(push).toHaveBeenCalledWith("/leads?tab=upload", { scroll: false });
    cleanup();
    renderWorkspace(baseLead, true, "upload");
    expect(screen.getByLabelText("Company list")).toHaveProperty("required", true);
    expect(screen.getByRole("checkbox", { name: /My workspace has permission/ })).toHaveProperty("required", true);
    expect(screen.getByRole("link", { name: "Download CSV template" })).toHaveProperty("download", "iacquireos-lead-list.csv");
  });
});
