import { describe, expect, it, vi } from "vitest";
import { OperationFailure } from "@/server/diagnostics";
import {
  isSupabaseSessionPooler,
  isTransientPoolSaturationError,
  planPostgresPoolOptions,
  withPoolConnectRetry,
} from "@/server/db/pool-config";

describe("postgres pool configuration and transient saturation retry", () => {
  it("recognizes Supabase Supavisor session pooler URLs on port 5432", () => {
    expect(isSupabaseSessionPooler("postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres")).toBe(true);
    expect(isSupabaseSessionPooler("postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com/postgres")).toBe(true);
    expect(isSupabaseSessionPooler("postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:6543/postgres")).toBe(false);
    expect(isSupabaseSessionPooler("postgresql://postgres:pw@db.proj.supabase.co:5432/postgres")).toBe(false);
  });

  it("caps serverless session-pooler pools to 1 connection with fast idle release", () => {
    const session = planPostgresPoolOptions({
      connectionString: "postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
      isServerless: true,
    });
    expect(session).toEqual({
      max: 1,
      idleTimeoutMillis: 1500,
      connectionTimeoutMillis: 10000,
      allowExitOnIdle: true,
    });

    const transaction = planPostgresPoolOptions({
      connectionString: "postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:6543/postgres",
      isServerless: true,
    });
    expect(transaction.max).toBe(2);
    expect(transaction.allowExitOnIdle).toBe(true);

    const explicit = planPostgresPoolOptions({
      connectionString: "postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
      isServerless: true,
      envPoolMax: "3",
    });
    expect(explicit.max).toBe(3);

    const longLived = planPostgresPoolOptions({
      connectionString: "postgresql://postgres.proj:pw@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres",
      isServerless: false,
    });
    expect(longLived.max).toBe(4);
    expect(longLived.allowExitOnIdle).toBe(false);
  });

  it("detects Supavisor EMAXCONNSESSION and PostgreSQL connection-limit errors through OperationFailure causes", () => {
    const supavisor = Object.assign(
      new Error("(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15"),
      { code: "XX000" },
    );
    expect(isTransientPoolSaturationError(supavisor)).toBe(true);
    expect(isTransientPoolSaturationError(new OperationFailure("database.postgres_pool_connect", supavisor))).toBe(true);
    expect(isTransientPoolSaturationError(Object.assign(new Error("too many connections"), { code: "53300" }))).toBe(true);
    expect(isTransientPoolSaturationError(Object.assign(new Error("cannot connect now"), { code: "57P03" }))).toBe(true);

    // Non-saturation errors must never be classified as transient pool exhaustion.
    expect(isTransientPoolSaturationError(Object.assign(new Error("unique violation"), { code: "23505" }))).toBe(false);
    expect(isTransientPoolSaturationError(Object.assign(new Error("query canceled"), { code: "57014" }))).toBe(false);
    expect(isTransientPoolSaturationError(Object.assign(new Error("syntax error"), { code: "42601" }))).toBe(false);
  });

  it("retries transient pooler exhaustion with backoff and succeeds once a slot frees up", async () => {
    const delays: number[] = [];
    const supavisorError = Object.assign(
      new Error("(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15"),
      { code: "XX000" },
    );
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(supavisorError)
      .mockRejectedValueOnce(supavisorError)
      .mockResolvedValueOnce("connected");

    const result = await withPoolConnectRetry(run, {
      maxAttempts: 4,
      baseDelayMs: 100,
      jitter: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result).toBe("connected");
    expect(run).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([125, 225]);
  });

  it("fails immediately without retrying non-saturation database errors", async () => {
    const sleep = vi.fn(async () => undefined);
    const constraintError = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    const run = vi.fn<() => Promise<string>>().mockRejectedValue(constraintError);

    await expect(withPoolConnectRetry(run, { maxAttempts: 4, sleep })).rejects.toBe(constraintError);
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
