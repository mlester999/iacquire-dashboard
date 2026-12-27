// @vitest-environment jsdom
import * as React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextualTip } from "@/components/aqi/tutorial/contextual-tip";
import { OnboardingNudge } from "@/components/aqi/tutorial/onboarding-nudge";

const ui = vi.hoisted(() => ({
  path: "/overview", roomy: true, offered: false, welcome: false, visible: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => ui.path }));
vi.mock("@/components/aqi/tutorial/tutorial-store", () => ({
  setTipVisible: ui.visible, setOnboardingVisible: vi.fn(), markOnboardingOffered: vi.fn(),
  useAqiPanelOpen: () => false, useGuidance: () => ({
    ready: true, onboardingOffered: ui.offered, onboarding: { shouldOffer: ui.welcome, recommended: { slug: "welcome" } },
  }),
}));
const tip = { tipsEnabled: true, tip: { slug: "example", title: "Your overview", body: "A tip for this page only." } };
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(3500); });

beforeEach(() => {
  Object.assign(ui, { path: "/overview", roomy: true, offered: false, welcome: false });
  ui.visible.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: ui.roomy, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(tip)));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Optional walkthrough prompts", () => {
  it("keeps small displays clear even on the first visit", async () => {
    ui.roomy = false;
    ui.welcome = true;
    render(<><OnboardingNudge /><ContextualTip /></>);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not open another prompt after the tour was offered, or while editing", async () => {
    ui.offered = true;
    const { rerender } = render(<><input aria-label="Draft" /><ContextualTip /></>);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    ui.offered = false;
    act(() => screen.getByRole("textbox").focus());
    rerender(<><input aria-label="Draft" /><ContextualTip /></>);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forgets an in-flight tip when switching pages, even if the transport ignores abort", async () => {
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((accept) => { resolve = accept; }));
    const { rerender } = render(<ContextualTip />);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    ui.path = "/growth-partner/conversation";
    rerender(<ContextualTip />);
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => resolve(Response.json(tip)));
    await settle();
    expect(screen.queryByText(tip.tip.title)).toBeNull();
    expect(ui.visible).not.toHaveBeenCalledWith(true);
  });

  it("clears the visible flag when a prompt is postponed", async () => {
    render(<ContextualTip />);
    await settle();
    expect(screen.getByText(tip.tip.title)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(ui.visible).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
