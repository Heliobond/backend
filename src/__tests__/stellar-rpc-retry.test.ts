/**
 * Timing tests for withRpcRetry in src/lib/stellar.ts (#1226).
 *
 * The shared retry helper already has its own timing, cap and jitter tests
 * in retry.test.ts. What was missing is the wrapper: nothing proved the RPC
 * settings from config are the ones that reach the helper. These tests run
 * the real withRetry (only config and the Stellar plumbing are mocked),
 * with fake timers and a fixed Math.random, and read the delay off the
 * attempt timestamps.
 *
 * Config used here, chosen so each value is visible in the timings:
 *   RPC_MAX_RETRIES      4 attempts in total
 *   RPC_RETRY_BASE_MS    1000 ms before the first retry, doubling after
 *   retry cap            2500 ms, so the third wait is capped
 *   jitter               0.3, set in withRpcRetry itself
 *
 * The cap is currently read from TX_RETRY_MAX_DELAY_MS; #1222 tracks
 * giving RPC retries their own cap setting, so both names carry the same
 * value here and these timings hold either way.
 */

const mockConfig: Record<string, unknown> = {
  STELLAR_NETWORK: "testnet",
  ADMIN_SECRET_KEY: "",
  RPC_URL: "https://soroban-testnet.stellar.org",
  DB_POOL_MIN: 2,
  DB_POOL_MAX: 10,
  DB_POOL_ACQUIRE_TIMEOUT_MS: 5000,
  DB_POOL_HEALTH_CHECK_INTERVAL_MS: 30000,
  RPC_BREAKER_FAILURE_THRESHOLD: 5,
  RPC_BREAKER_RECOVERY_TIMEOUT_MS: 30000,
  TX_MAX_RETRIES: 10,
  TX_RETRY_BASE_DELAY_MS: 200,
  TX_RETRY_MAX_DELAY_MS: 2500,
  RPC_RETRY_MAX_DELAY_MS: 2500,
  POLL_INTERVAL_MS: 1500,
  POLL_MAX_ATTEMPTS: 20,
  MAX_POWER_KW: 1000,
  TX_TIMEOUT_SECONDS: 30,
  RPC_MAX_RETRIES: 4,
  RPC_RETRY_BASE_MS: 1000,
};

jest.mock("../config", () => ({
  get config() {
    return mockConfig;
  },
}));

jest.mock("../lib/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    formatError: jest.fn((err: unknown) =>
      err instanceof Error
        ? { error_name: err.name, error_message: err.message }
        : { error: String(err) },
    ),
  },
}));

jest.mock("@stellar/stellar-sdk", () => ({
  Keypair: {
    fromSecret: jest.fn(),
    random: jest.fn(),
  },
  rpc: {
    Server: jest.fn(),
    Api: { GetTransactionStatus: { NOT_FOUND: "NOT_FOUND", FAILED: "FAILED" } },
  },
  Networks: {
    TESTNET: "Test SDF Network ; September 2015",
    PUBLIC: "Public Global Stellar Network ; September 2015",
  },
  TransactionBuilder: { fromXDR: jest.fn() },
  Account: jest.fn(),
  xdr: {
    LedgerKey: { account: jest.fn() },
    LedgerKeyAccount: jest.fn(),
  },
}));

jest.mock("../lib/db-pool", () => ({
  RpcConnectionPool: jest.fn().mockImplementation(() => ({
    withConnection: jest.fn(),
    destroy: jest.fn(),
  })),
}));

jest.mock("../lib/circuit-breaker", () => ({
  CircuitBreaker: jest.fn().mockImplementation(() => ({
    execute: jest.fn().mockImplementation((fn: () => unknown) => fn()),
    getState: jest.fn().mockReturnValue("CLOSED"),
  })),
}));

jest.mock("../lib/prometheus", () => ({
  observeStellarRpcCall: jest.fn().mockImplementation((_op: string, fn: () => unknown) => fn()),
  stellarRpcDuration: { startTimer: jest.fn().mockReturnValue(jest.fn()) },
  stellarRpcTotal: { inc: jest.fn() },
  txSubmissionTotal: { inc: jest.fn() },
  oracleSubmitLatency: { observe: jest.fn() },
}));

import { withRpcRetry } from "../lib/stellar";

// Attempt timestamps relative to the first call, recorded inside fn.
function attemptOffsets(start: number, stamps: number[]): number[] {
  return stamps.map((t) => t - start);
}

describe("withRpcRetry timing", () => {
  let randomSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    // 0.5 sits in the middle of the jitter band, so the jitter factor is
    // exactly 1 and the waits are the plain exponential values.
    randomSpy = jest.spyOn(Math, "random").mockReturnValue(0.5);
  });

  afterEach(() => {
    randomSpy.mockRestore();
    jest.useRealTimers();
  });

  it("waits RPC_RETRY_BASE_MS, then double, before succeeding", async () => {
    const stamps: number[] = [];
    const fn = jest.fn().mockImplementation(() => {
      stamps.push(Date.now());
      return stamps.length < 3
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve("recovered");
    });

    const start = Date.now();
    const p = withRpcRetry(fn, "test:rpc");

    // First attempt runs straight away, then the 1000 ms base wait.
    await jest.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);

    // Second wait doubles to 2000 ms.
    await jest.advanceTimersByTimeAsync(1999);
    expect(fn).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(attemptOffsets(start, stamps)).toEqual([0, 1000, 3000]);
  });

  it("stops after RPC_MAX_RETRIES attempts and caps the last wait", async () => {
    const stamps: number[] = [];
    const fn = jest.fn().mockImplementation(() => {
      stamps.push(Date.now());
      return Promise.reject(new Error("ECONNRESET"));
    });

    const start = Date.now();
    const p = withRpcRetry(fn, "test:rpc");
    const assertion = expect(p).rejects.toThrow("ECONNRESET");

    // Waits: 1000, 2000, then 4000 capped to 2500. Four attempts in total,
    // which is RPC_MAX_RETRIES, not the transaction retry count.
    await jest.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(2000);
    expect(fn).toHaveBeenCalledTimes(3);

    await jest.advanceTimersByTimeAsync(2499);
    expect(fn).toHaveBeenCalledTimes(3);

    await jest.advanceTimersByTimeAsync(1);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(4);
    expect(attemptOffsets(start, stamps)).toEqual([0, 1000, 3000, 5500]);
  });

  it("applies the 0.3 jitter band at both ends", async () => {
    // Math.random at the bottom of the band: factor 1 - 0.3 = 0.7, so the
    // first wait is 700 ms instead of 1000 ms.
    randomSpy.mockReturnValue(0);
    const lowStamps: number[] = [];
    const lowFn = jest.fn().mockImplementation(() => {
      lowStamps.push(Date.now());
      return lowStamps.length < 2
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve("ok");
    });

    const lowStart = Date.now();
    const low = withRpcRetry(lowFn, "test:rpc");
    await jest.advanceTimersByTimeAsync(699);
    expect(lowFn).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(low).resolves.toBe("ok");
    expect(attemptOffsets(lowStart, lowStamps)).toEqual([0, 700]);

    // Near the top of the band: factor just under 1.3, first wait 1299 ms.
    randomSpy.mockReturnValue(0.999);
    const highStamps: number[] = [];
    const highFn = jest.fn().mockImplementation(() => {
      highStamps.push(Date.now());
      return highStamps.length < 2
        ? Promise.reject(new Error("timeout"))
        : Promise.resolve("ok");
    });

    const highStart = Date.now();
    const high = withRpcRetry(highFn, "test:rpc");
    await jest.advanceTimersByTimeAsync(1298);
    expect(highFn).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(high).resolves.toBe("ok");
    expect(attemptOffsets(highStart, highStamps)).toEqual([0, 1299]);
  });

  it("does not retry a permanent error", async () => {
    const fn = jest.fn().mockRejectedValue(new Error("tx_bad_auth"));
    const p = withRpcRetry(fn, "test:rpc");
    const assertion = expect(p).rejects.toThrow("tx_bad_auth");

    await jest.advanceTimersByTimeAsync(60_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
