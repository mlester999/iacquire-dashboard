// @vitest-environment jsdom
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { GrowthPartnerControlCenter } from "@/components/growth-partner/control-center";
import { BrainFactEditor } from "@/components/growth-partner/brain-fact-editor";
import type { GrowthPartnerControlState } from "@/server/ai-growth-partner/service";
import type { BusinessBrain } from "@/lib/ai-growth-partner";
import { BUSINESS_BRAIN_SECTIONS } from "@/lib/ai-growth-partner";

const { refresh, saveGoal, toggleGoal, deleteMemory, saveMemory, updateMemory } = vi.hoisted(() => ({
  refresh: vi.fn(),
  saveGoal: vi.fn(),
  toggleGoal: vi.fn(),
  deleteMemory: vi.fn(),
  saveMemory: vi.fn(),
  updateMemory: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/app/actions/ai-growth-partner", () => ({
  prepareGrowthPartnerFromSubmittedOnboardingAction: vi.fn(),
  saveGrowthPartnerGoalAction: (...args: unknown[]) => saveGoal(...args),
  setGrowthPartnerGoalEnabledAction: (...args: unknown[]) => toggleGoal(...args),
  deleteGrowthPartnerMemoryAction: (...args: unknown[]) => deleteMemory(...args),
  saveGrowthPartnerMemoryAction: (...args: unknown[]) => saveMemory(...args),
  updateGrowthPartnerMemoryAction: (...args: unknown[]) => updateMemory(...args),
}));
vi.mock("@/components/workforce/safety-controls", () => ({ WorkforceSafetyControls: () => null }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const brain = {
  schemaVersion: 1,
  generatedAt: null,
  sections: Object.fromEntries(BUSINESS_BRAIN_SECTIONS.map((section) => [section, {}])),
} as BusinessBrain;

function partnerState(overrides: Partial<GrowthPartnerControlState> = {}): GrowthPartnerControlState {
  return {
    id: "partner-1",
    name: "AI Growth Partner",
    status: "configured",
    runtimeAgentInstanceId: "runtime-1",
    runtimeEnabled: true,
    runtimeStatus: "online",
    runtimeHealthOk: true,
    behaviorProfile: null,
    conversationId: "conversation-1",
    conversationLastMessageAt: null,
    currentVersion: null,
    currentBusinessBrain: null,
    draftVersion: null,
    draftBusinessBrain: null,
    versions: [],
    createdAt: new Date("2026-11-16T00:00:00.000Z"),
    updatedAt: new Date("2026-11-16T00:00:00.000Z"),
    ...overrides,
  };
}

function props(overrides: Partial<React.ComponentProps<typeof GrowthPartnerControlCenter>> = {}): React.ComponentProps<typeof GrowthPartnerControlCenter> {
  return {
    state: partnerState(),
    capabilityAccess: [],
    memories: [],
    goals: [],
    workSummary: { active: 0, waiting: 0, needsAttention: 0, completedToday: 0 },
    canManageMemory: true,
    canManageGoals: true,
    canConfigure: true,
    canConfigureResearch: false,
    researchSourcePolicies: { openstreetmap: null, company_website: null },
    legacyKnowledgeReview: { candidates: [], imports: [] },
    canOpenSetup: false,
    controlPermissions: { "agents.use": true, "agents.configure": true, "knowledge.view": true, "activity.view": true, "approvals.view": true },
    legacyProfilesPresent: false,
    hasSubmittedOnboarding: false,
    submittedAnswerCount: 0,
    timezone: "UTC",
    safetyControls: { messagingPaused: false, outboundPaused: false, agencyPaused: false, canPause: false },
    ...overrides,
  };
}

describe("Growth Partner Control Center states", () => {
  it("guides members to existing sections without exposing restricted shortcuts or implying the connection is online", () => {
    render(<GrowthPartnerControlCenter {...props({
      state: partnerState({ currentVersion: 1, currentBusinessBrain: brain, runtimeHealthOk: null }),
      controlPermissions: { "agents.use": true },
    })} />);
    expect(screen.getByText(/You can review saved messages/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Knowledge Center" })).toBeNull();
    expect(within(screen.getByRole("group", { name: "Permanent Conversation" })).getByText("History available")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Partner sections" });
    expect(within(nav).queryByRole("link", { name: "Sources" })).toBeNull();
    for (const link of within(nav).getAllByRole("link")) {
      expect(document.getElementById(link.getAttribute("href")!.slice(1))).toBeTruthy();
    }
    expect(screen.queryByText(/worker lease/)).toBeNull();
  });

  it("offers setup checks alongside saved messages only to people who can view setup", () => {
    const state = partnerState({ currentVersion: 1, currentBusinessBrain: brain, runtimeHealthOk: null });
    const view = render(<GrowthPartnerControlCenter {...props({ state, canOpenSetup: true })} />);
    expect(screen.getByRole("link", { name: "Check setup" }).getAttribute("href")).toBe("/setup");
    expect(screen.getAllByRole("link", { name: /Open conversation/ })[0].getAttribute("href")).toBe("/growth-partner/conversation");
    view.rerender(<GrowthPartnerControlCenter {...props({ state, canOpenSetup: false })} />);
    expect(screen.queryByRole("link", { name: "Check setup" })).toBeNull();
    expect(screen.getByText(/Ask your workspace owner to check the connection/)).toBeTruthy();
  });

  it("never saves old business details against a newer version", () => {
    const fact = { state: "verified" as const, value: "Company name", clientOverride: false, provenance: [], updatedAt: null };
    const view = render(<BrainFactEditor section="businessIdentity" factKey="name" fact={fact} baseVersion={1} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit detail" }));
    fireEvent.change(screen.getByLabelText("Update this business detail"), { target: { value: "Draft name" } });
    view.rerender(<BrainFactEditor section="businessIdentity" factKey="name" fact={{ ...fact, value: "New name" }} baseVersion={2} />);
    expect(screen.getByRole("button", { name: "Save as draft" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("A newer version is available");
    expect(screen.getByLabelText("Update this business detail")).toHaveProperty("value", "Draft name");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit detail" }));
    expect(screen.getByLabelText("Update this business detail")).toHaveProperty("value", "New name");
  });

  it.each([
    ["unlinked runtime", { runtimeAgentInstanceId: null, runtimeStatus: null, runtimeHealthOk: null }, "Not connected"],
    ["paused runtime", { runtimeEnabled: false, runtimeStatus: "online", runtimeHealthOk: true }, "Paused"],
    ["failed health", { runtimeStatus: "error", runtimeHealthOk: true }, "Needs attention"],
    ["negative health", { runtimeStatus: "online", runtimeHealthOk: false }, "Needs attention"],
    ["in setup", { runtimeStatus: "provisioning", runtimeHealthOk: null }, "Setting up"],
    ["approved edit waiting for sync", { status: "provisioning", runtimeStatus: "provisioning", runtimeHealthOk: null, runtimeCheck: "sync_pending" }, "Sync pending"],
    ["old version rejected at check", { status: "setup_required", runtimeStatus: "setup_required", runtimeHealthOk: false, runtimeCheck: "sync_pending" }, "Sync pending"],
    ["held during sync", { status: "paused", runtimeStatus: "provisioning", runtimeCheck: "sync_pending" }, "Paused"],
    ["disabled during sync", { runtimeEnabled: false, runtimeStatus: "provisioning", runtimeCheck: "sync_pending" }, "Paused"],
    ["healthy runtime", { runtimeStatus: "online", runtimeHealthOk: true }, "Online"],
    ["revoked credential after a health pass", { status: "setup_required", runtimeCheck: "unverified" }, "Setup check needed"],
    ["previous configuration still active", { status: "setup_required", runtimeCheck: "sync_pending" }, "Sync pending"],
    ["healthy runtime without an activated Business Brain", { status: "setup_required", runtimeStatus: "busy", runtimeHealthOk: true }, "Online"],
    ["runtime offline despite a prior health pass", { runtimeStatus: "offline", runtimeHealthOk: true }, "Needs attention"],
    ["migration holds a healthy runtime", { status: "migration_required" }, "Review migration"],
    ["unchecked runtime", { runtimeStatus: "online", runtimeHealthOk: null }, "Connection not checked yet"],
  ] as const)("labels the %s connection state truthfully", (_name, stateOverrides, expected) => {
    render(<GrowthPartnerControlCenter {...props({ state: partnerState(stateOverrides) })} />);
    const connection = screen.getByRole("group", { name: "Partner connection" });
    expect(within(connection).getByText(expected)).toBeTruthy();
  });

  it("offers saved history and a support path during a sync without assuming automatic delivery", () => {
    render(<GrowthPartnerControlCenter {...props({
      state: partnerState({ status: "provisioning", currentVersion: 1, currentBusinessBrain: brain, runtimeStatus: "provisioning", runtimeHealthOk: null, runtimeCheck: "sync_pending" }),
      canOpenSetup: true,
    })} />);
    expect(screen.getByText(/read past messages and draft questions/i)).toBeTruthy();
    expect(screen.getByText(/ask iAcquire support to check the profile/i)).toBeTruthy();
    expect(screen.queryByText("Setting up")).toBeNull();
    expect(screen.getByRole("link", { name: "Check setup" }).getAttribute("href")).toBe("/setup");
  });

  it("uses the canonical Control Center names and the real memory and goals panels", () => {
    render(<GrowthPartnerControlCenter {...props()} />);
    expect(screen.getByRole("heading", { name: "Permanent Conversation" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Memory and Knowledge" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Goals" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Capability Access" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Activity and Approvals" })).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Open Knowledge Center/ }).some((link) => link.getAttribute("href") === "/knowledge")).toBe(true);
    expect(screen.queryByText(/Hermes/i)).toBeNull();
    expect(screen.getByLabelText("Target count").className).toContain("sm:text-[16px]");
  });

  it("shows active, draft and absent Business Brain states", () => {
    const { rerender } = render(<GrowthPartnerControlCenter {...props({ state: partnerState({
      currentVersion: 1,
      currentBusinessBrain: brain,
      versions: [{ version: 1, source: "onboarding", createdBy: null, createdAt: new Date("2026-11-16T00:00:00.000Z"), active: true }],
    }) })} />);
    expect(screen.getByText(/Active Business Brain/)).toBeTruthy();
    expect(screen.getByText("Business Brain history")).toBeTruthy();

    rerender(<GrowthPartnerControlCenter {...props({ state: partnerState({ draftVersion: 2, draftBusinessBrain: brain }) })} />);
    expect(screen.getByText(/Draft Business Brain/)).toBeTruthy();

    rerender(<GrowthPartnerControlCenter {...props({ state: null })} />);
    expect(screen.getByText("The Business Brain is not prepared yet")).toBeTruthy();
  });

  it("explains paused and retained-profile states and filters shortcuts by permission", () => {
    render(<GrowthPartnerControlCenter {...props({
      state: partnerState({ status: "paused" }),
      legacyProfilesPresent: true,
      controlPermissions: { "agents.use": true, "activity.view": true, "approvals.view": false },
    })} />);
    expect(screen.getByText(/workspace still has enabled profiles from its previous setup/i)).toBeTruthy();
    expect(screen.getByText(/Safety controls above show whether workspace messaging is also paused/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Activity and Approvals" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Activity" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Approvals" })).toBeNull();
  });

  it("labels migration review and displays a separate fallback for each failed optional read", () => {
    const { rerender } = render(<GrowthPartnerControlCenter {...props({ state: partnerState({ status: "migration_required" }) })} />);
    expect(screen.getByText("Review previous profiles")).toBeTruthy();

    rerender(<GrowthPartnerControlCenter {...props({
      state: partnerState(),
      canConfigureResearch: true,
      unavailable: {
        previousProfiles: true,
        submittedOnboarding: true,
        memories: true,
        capabilityAccess: true,
        goals: true,
        workSummary: true,
        researchSourcePolicies: true,
        legacyKnowledgeReview: true,
        controls: true,
      },
    })} />);
    expect(screen.getAllByText("Couldn't load this section.").length).toBeGreaterThanOrEqual(8);
    fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
