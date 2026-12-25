import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, pendingMigrations, readSystem, withSystem } from "@/server/db";

const pg = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), release: vi.fn() }));

vi.mock("@/server/env", () => ({
  env: () => ({ NODE_ENV: "test", DATABASE_DRIVER: "postgres", DATABASE_URL: "postgresql://localhost/fixture" }),
}));
vi.mock("pg", () => ({
  Pool: class {
    connect = pg.connect;
    query = pg.query;
    on() {}
    end() {}
  },
}));

const saturated = Object.assign(new Error("MaxClientsInSessionMode"), { code: "53300" });

describe("Postgres checkout and query dispatch", () => {
  beforeEach(() => {
    pg.connect.mockResolvedValue({ query: pg.query, release: pg.release });
    pg.query.mockResolvedValue({ rows: [{ ok: true }], rowCount: 1 });
  });
  afterEach(async () => {
    await closeDb();
    vi.resetAllMocks();
  });

  it("retries a rejected checkout and sends the parameterized query once", async () => {
    pg.connect.mockRejectedValueOnce(saturated);
    const result = await readSystem((db) => db.query("select $1 as ok", [true]));
    expect(result.rows).toEqual([{ ok: true }]);
    expect(pg.connect).toHaveBeenCalledTimes(2);
    expect(pg.query).toHaveBeenCalledExactlyOnceWith("select $1 as ok", [true]);
    expect(pg.release).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "ledger setup"])("never replays a dispatched %s when the error resembles saturation", async (operation) => {
    pg.query.mockRejectedValueOnce(saturated);
    const request = operation === "read" ? readSystem((db) => db.query("select 1")) : pendingMigrations();
    await expect(request).rejects.toMatchObject({ operation: "database.postgres_query", cause: saturated });
    expect(pg.query).toHaveBeenCalledTimes(1);
    expect(pg.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("does not resubmit a transaction if the commit response is uncertain", async () => {
    pg.query.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(saturated);
    await expect(withSystem((db) => db.query("select 1"))).rejects.toMatchObject({ operation: "database.transaction_commit" });
    expect(pg.connect).toHaveBeenCalledTimes(1);
    expect(pg.query.mock.calls.map(([sql]) => sql)).toEqual(["begin", "select 1", "commit", "rollback"]);
    expect(pg.release).toHaveBeenCalledTimes(1);
  });
});
