// @vitest-environment jsdom
import * as React from "react";
import { act } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { clientFixture } from "@/app/dev/setup-preview/fixtures";
import { SetupCenter } from "@/components/setup/setup-center";
import type { ClientSetupSnapshot } from "@/lib/setup";

vi.mock("@/app/actions/setup", () => ({ respondToSetupAction: vi.fn() }));
vi.mock("@/components/help/help-widget", () => ({ openHelp: vi.fn() }));
vi.mock("@/components/ui/overlays", () => ({ Dialog: () => null, Segmented: () => null }));
vi.mock("@/components/setup/progress-ring", () => ({ ProgressRing: () => null }));
vi.mock("@/components/setup/use-live-setup", () => ({
  useLiveSetup: ({ initial }: { initial: ClientSetupSnapshot }) => ({
    data: initial, connection: "live", syncedAt: Date.now(), changed: new Set(),
  }),
}));
vi.mock("motion/react", () => ({
  useReducedMotion: () => true,
  AnimatePresence: ({ children }: React.PropsWithChildren) => children,
  motion: {
    section: ({ children }: React.PropsWithChildren) => <section>{children}</section>,
    li: ({ children }: React.PropsWithChildren) => <li>{children}</li>,
  },
}));

it("hydrates the setup, task and response ages from one snapshot and keeps them current", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  let root: Root | undefined;
  try {
    vi.setSystemTime(new Date("2026-10-26T06:09:29Z"));
    const initial = clientFixture();
    const updatedAt = "2026-10-26T06:00:00Z";
    initial.lastUpdatedAt = updatedAt;
    initial.needsAttention = 0;
    initial.tasks = [{
      ...initial.tasks[0], status: "ready_for_review", updatedAt, completedAt: null,
      responded: { at: updatedAt, decision: "confirm" }, history: [],
    }];
    const view = <SetupCenter initial={initial} firstName="Alex" timeZone="UTC" />;
    const container = document.createElement("div");
    container.innerHTML = renderToString(view);
    expect(container.textContent?.match(/9 minutes ago/g)).toHaveLength(3);

    // Cross the rounding boundary between server render and client hydration.
    vi.setSystemTime(new Date("2026-10-26T06:09:31Z"));
    const onRecoverableError = vi.fn();
    await act(async () => { root = hydrateRoot(container, view, { onRecoverableError }); });
    expect(onRecoverableError).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(container.textContent?.match(/10 minutes ago/g)).toHaveLength(3);
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(container.textContent?.match(/11 minutes ago/g)).toHaveLength(3);
  } finally {
    act(() => { root?.unmount(); });
    vi.useRealTimers();
  }
});
