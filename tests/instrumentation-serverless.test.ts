import { afterEach, describe, expect, it, vi } from "vitest";

const reconcileOrphanedRuns = vi.fn(async () => undefined);
const runSetupMaintenance = vi.fn(async () => ({ ran: true, created: 0, updated: 0 }));
const assertSafeDevelopmentDatabase = vi.fn();

vi.mock("@/server/chat/service", () => ({ reconcileOrphanedRuns }));
vi.mock("@/server/setup/startup", () => ({ runSetupMaintenance }));
vi.mock("@/server/env", () => ({ assertSafeDevelopmentDatabase }));

describe("serverless instrumentation startup guard", () => {
  const originalVercel = process.env.VERCEL;

  afterEach(() => {
    vi.clearAllMocks();
    if (originalVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = originalVercel;
  });

  it("skips cold-start background database walks on Vercel serverless functions", async () => {
    process.env.VERCEL = "1";
    const { registerNode } = await import("@/instrumentation-node");
    await registerNode();

    expect(assertSafeDevelopmentDatabase).toHaveBeenCalledTimes(1);
    expect(reconcileOrphanedRuns).not.toHaveBeenCalled();
    expect(runSetupMaintenance).not.toHaveBeenCalled();
  });

  it("keeps boot-time run and setup reconciliation on long-lived Node servers", async () => {
    delete process.env.VERCEL;
    const { registerNode } = await import("@/instrumentation-node");
    await registerNode();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(assertSafeDevelopmentDatabase).toHaveBeenCalledTimes(1);
    expect(reconcileOrphanedRuns).toHaveBeenCalledTimes(1);
    expect(runSetupMaintenance).toHaveBeenCalledTimes(1);
  });
});
