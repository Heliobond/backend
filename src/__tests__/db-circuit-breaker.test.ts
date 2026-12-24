import type { Pool as PgPool, PoolClient } from "pg";
import {
  pool,
  dbBreaker,
  isDbAvailable,
  isDbConnectionFailure,
  withDbConnection,
  DatabaseDegradedError,
  resetDbPoolForTests,
  setDbPoolForTests,
} from "../lib/db";
import { circuitBreakerState } from "../lib/prometheus";
import { getHealth, getReadiness } from "../lib/health";

jest.mock("../lib/migrations", () => ({
  getMigrationHealth: jest.fn(async () => ({
    status: "healthy",
    pending_count: 0,
    applied_count: 5,
  })),
}));

function makeMockPool(overrides: Partial<PgPool> = {}): PgPool {
  return {
    query: jest.fn(async () => ({ rows: [{ "?column?": 1 }], rowCount: 1 })),
    connect: jest.fn(async () => ({
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
      release: jest.fn(),
    })),
    end: jest.fn(async () => undefined),
    ...overrides,
  } as unknown as PgPool;
}

describe("PostgreSQL Database Circuit Breaker (#1174)", () => {
  afterEach(() => {
    resetDbPoolForTests();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("opens after consecutive connection/acquisition failures and updates Prometheus gauge", async () => {
    const connErr = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    const mockPool = makeMockPool({
      query: jest.fn().mockRejectedValue(connErr) as unknown as PgPool["query"],
    });
    setDbPoolForTests(mockPool);

    for (let i = 0; i < 4; i++) {
      await expect(pool.query("SELECT 1")).rejects.toThrow("ECONNREFUSED");
    }
    await expect(pool.query("SELECT 1")).rejects.toThrow(DatabaseDegradedError);

    expect(dbBreaker.getState()).toBe("OPEN");
    expect(isDbAvailable()).toBe(false);
    const metric = await circuitBreakerState.get();
    expect(metric.values.find(({ labels }) => labels.name === "PostgreSQL")?.value).toBe(2);
  });

  it("fast-fails concurrent pool.query, pool.connect, and withDbConnection bursts while OPEN", async () => {
    const acquireErr = new Error("timeout exceeded when trying to connect");
    const mockQuery = jest.fn().mockRejectedValue(acquireErr);
    const mockConnect = jest.fn().mockRejectedValue(acquireErr);
    setDbPoolForTests(
      makeMockPool({
        query: mockQuery as unknown as PgPool["query"],
        connect: mockConnect as unknown as PgPool["connect"],
      }),
    );

    for (let i = 0; i < 4; i++) {
      await expect(pool.connect()).rejects.toThrow("timeout exceeded");
    }
    await expect(pool.connect()).rejects.toThrow(DatabaseDegradedError);
    expect(dbBreaker.getState()).toBe("OPEN");
    mockQuery.mockClear();
    mockConnect.mockClear();

    const burst = await Promise.allSettled([
      ...Array.from({ length: 10 }, () => pool.query("SELECT 1")),
      ...Array.from({ length: 10 }, () => pool.connect()),
      ...Array.from({ length: 5 }, () => withDbConnection(async () => "ok")),
    ]);

    expect(burst).toHaveLength(25);
    for (const outcome of burst) {
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") {
        expect(outcome.reason).toBeInstanceOf(DatabaseDegradedError);
        expect((outcome.reason as Error).message).toContain("PostgreSQL circuit is OPEN");
      }
    }
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("admits strictly one HALF_OPEN canary under concurrent recovery load and closes on success", async () => {
    let now = 1_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    let releaseCanary!: () => void;
    const canaryGate = new Promise<void>((resolve) => {
      releaseCanary = resolve;
    });

    let queryCalls = 0;
    const mockQuery = jest.fn().mockImplementation(async () => {
      queryCalls++;
      if (queryCalls <= 5) {
        throw new Error("connection terminated unexpectedly");
      }
      await canaryGate;
      return { rows: [{ ok: 1 }], rowCount: 1 };
    });
    setDbPoolForTests(makeMockPool({ query: mockQuery as unknown as PgPool["query"] }));

    for (let i = 0; i < 4; i++) {
      await expect(pool.query("SELECT 1")).rejects.toThrow("connection terminated");
    }
    await expect(pool.query("SELECT 1")).rejects.toThrow(DatabaseDegradedError);
    expect(dbBreaker.getState()).toBe("OPEN");

    now += 30_001;
    mockQuery.mockClear();

    const concurrentWave = Array.from({ length: 20 }, () => pool.query("SELECT 1"));
    await Promise.resolve();
    expect(dbBreaker.getState()).toBe("HALF_OPEN");
    expect(dbBreaker.getMetrics().halfOpenTrialInFlight).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    releaseCanary();
    const outcomes = await Promise.allSettled(concurrentWave);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    for (const r of rejected) {
      if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(DatabaseDegradedError);
        expect((r.reason as Error).message).toContain("HALF_OPEN");
      }
    }
    expect(dbBreaker.getState()).toBe("CLOSED");

    const postRecovery = await Promise.all(Array.from({ length: 5 }, () => pool.query("SELECT 1")));
    expect(postRecovery).toHaveLength(5);
  });

  it("does not trip on SQL application errors (22xxx, 23xxx, 42xxx, P0xxx)", async () => {
    const uniqueErr = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
    });
    expect(isDbConnectionFailure(uniqueErr)).toBe(false);
    expect(isDbConnectionFailure(Object.assign(new Error("invalid uuid"), { code: "22P02" }))).toBe(
      false,
    );
    expect(isDbConnectionFailure(Object.assign(new Error("syntax error"), { code: "42601" }))).toBe(
      false,
    );
    expect(
      isDbConnectionFailure(Object.assign(new Error("shutting down"), { code: "57P01" })),
    ).toBe(true);

    const mockPool = makeMockPool({
      query: jest.fn().mockRejectedValue(uniqueErr) as unknown as PgPool["query"],
    });
    setDbPoolForTests(mockPool);

    for (let i = 0; i < 10; i++) {
      await expect(pool.query("INSERT INTO t VALUES (1)")).rejects.toThrow("duplicate key");
    }

    expect(dbBreaker.getState()).toBe("CLOSED");
    expect(dbBreaker.getMetrics().consecutiveFailures).toBe(0);
  });

  it("enforces bounded acquire timeouts in withDbConnection and releases late-arriving clients", async () => {
    jest.useFakeTimers();
    const release = jest.fn();
    let resolveLateClient!: (client: PoolClient) => void;
    const mockConnect = jest.fn(
      () =>
        new Promise<PoolClient>((resolve) => {
          resolveLateClient = resolve;
        }),
    );
    setDbPoolForTests(makeMockPool({ connect: mockConnect as unknown as PgPool["connect"] }));

    const pending = withDbConnection(async () => "never", 250);
    jest.advanceTimersByTime(300);
    await expect(pending).rejects.toThrow("db pool acquire timed out after 250ms");

    resolveLateClient({ release } as unknown as PoolClient);
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("reports db_circuit_breaker and db_circuit across /health and /ready during outage and recovery", async () => {
    let now = 5_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    let healthy = false;
    const mockQuery = jest.fn(async () => {
      if (!healthy) throw new Error("connect ECONNREFUSED");
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    });
    setDbPoolForTests(makeMockPool({ query: mockQuery as unknown as PgPool["query"] }));

    for (let i = 0; i < 4; i++) {
      await expect(pool.query("SELECT 1")).rejects.toThrow("ECONNREFUSED");
    }
    await expect(pool.query("SELECT 1")).rejects.toThrow(DatabaseDegradedError);

    const degradedHealth = await getHealth();
    expect(degradedHealth.status).toBe("degraded");
    expect(degradedHealth.database.connected).toBe(false);
    expect(degradedHealth.db_circuit_breaker).toMatchObject({ state: "OPEN" });

    const notReady = await getReadiness();
    expect(notReady.status).toBe("not_ready");
    expect(notReady.checks.database).toBe(false);
    expect(notReady.checks.db_circuit).toBe(false);

    healthy = true;
    now += 30_001;

    const recoveredReadiness = await getReadiness();
    expect(recoveredReadiness.checks.database).toBe(true);
    expect(recoveredReadiness.checks.db_circuit).toBe(true);
    expect(dbBreaker.getState()).toBe("CLOSED");
  });

  it("preserves jest.spyOn(pool, 'query').mockResolvedValue compatibility across proxy traps", async () => {
    const spy = jest.spyOn(pool, "query").mockResolvedValue({ rows: [] } as never);
    await expect(pool.query("SELECT 1")).resolves.toEqual({ rows: [] });
    spy.mockRestore();
  });
});
