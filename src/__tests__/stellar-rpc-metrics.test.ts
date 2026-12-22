import {
  register,
  stellarRpcDuration,
  stellarRpcTotal,
  STELLAR_RPC_OPERATIONS,
} from "../lib/prometheus";
import { indexer } from "../lib/indexer";
import { signAndSubmit } from "../lib/stellar";
import { config } from "../config";
import { Keypair, rpc } from "@stellar/stellar-sdk";

const mockClient = {
  getLatestLedger: jest.fn(),
  getEvents: jest.fn(),
  getTransaction: jest.fn(),
  getLedgerEntries: jest.fn(),
  sendTransaction: jest.fn(),
};

jest.mock("../lib/stellar", () => {
  const actual = jest.requireActual("../lib/stellar");
  return {
    ...actual,
    withRpcConnection: jest
      .fn()
      .mockImplementation((fn: (client: unknown) => Promise<unknown>) => fn(mockClient)),
  };
});

async function getHistogramCount(operation: string): Promise<number> {
  const metric = await stellarRpcDuration.get();
  const sample = metric.values.find(
    (v) =>
      v.metricName === "stellar_rpc_call_duration_seconds_count" &&
      v.labels.operation === operation,
  );
  return sample?.value ?? 0;
}

async function getCounterValue(operation: string, result: "success" | "failure"): Promise<number> {
  const metric = await stellarRpcTotal.get();
  const sample = metric.values.find(
    (v) => v.labels.operation === operation && v.labels.result === result,
  );
  return sample?.value ?? 0;
}

describe("Per-method Stellar RPC latency metrics (#1229)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    register.resetMetrics();
    (indexer as any).store = { events: [], cursor: 0, lastUpdated: Date.now() };
    (indexer as any).isIndexing = false;
  });

  it("emits getLatestLedger, getEvents, and getTransaction latency metrics via indexer.poll()", async () => {
    const txHash = "a".repeat(64);
    mockClient.getLatestLedger.mockResolvedValue({ sequence: 5 });
    mockClient.getEvents.mockResolvedValue({
      events: [{ txHash, ledger: 3 }],
    });
    mockClient.getTransaction.mockResolvedValue({
      source: `G${"A".repeat(55)}`,
      events: [{ type: "deposit", amount: 100, shares: 5 }],
    });

    await indexer.poll();

    expect(await getHistogramCount("getLatestLedger")).toBe(1);
    expect(await getHistogramCount("getEvents")).toBe(1);
    expect(await getHistogramCount("getTransaction")).toBe(1);

    expect(await getCounterValue("getLatestLedger", "success")).toBe(1);
    expect(await getCounterValue("getEvents", "success")).toBe(1);
    expect(await getCounterValue("getTransaction", "success")).toBe(1);
  });

  it("records latency and failure count when indexer getEvents fails", async () => {
    mockClient.getLatestLedger.mockResolvedValue({ sequence: 5 });
    mockClient.getEvents.mockRejectedValue(new Error("rpc timeout"));

    await indexer.poll();

    expect(await getHistogramCount("getLatestLedger")).toBe(1);
    expect(await getHistogramCount("getEvents")).toBe(1);
    expect(await getCounterValue("getEvents", "failure")).toBe(1);
    expect(await getHistogramCount("getTransaction")).toBe(0);
  });

  it("emits getLedgerEntries, sendTransaction, getTransaction, and signAndSubmit metrics via signAndSubmit()", async () => {
    const keypair = Keypair.random();
    const fakeTx = {
      sign: jest.fn(),
      sequence: "1",
    };

    // Mock TransactionBuilder.fromXDR only for this test
    const stellarSdk = await import("@stellar/stellar-sdk");
    const fromXdrSpy = jest
      .spyOn(stellarSdk.TransactionBuilder, "fromXDR")
      .mockReturnValue(fakeTx as any);

    try {
      const submitClient = {
        getLedgerEntries: jest.fn().mockResolvedValue({ entries: [] }),
        sendTransaction: jest.fn().mockResolvedValue({ status: "PENDING", hash: "tx-hash-1" }),
        getTransaction: jest
          .fn()
          .mockResolvedValue({ status: rpc.Api.GetTransactionStatus.SUCCESS }),
      };

      const hash = await signAndSubmit(submitClient as any, "AAAA", keypair);
      expect(hash).toBe("tx-hash-1");

      expect(await getHistogramCount("getLedgerEntries")).toBe(1);
      expect(await getHistogramCount("sendTransaction")).toBe(1);
      expect(await getHistogramCount("getTransaction")).toBe(1);
      expect(await getHistogramCount("signAndSubmit")).toBe(1);

      expect(await getCounterValue("getLedgerEntries", "success")).toBe(1);
      expect(await getCounterValue("sendTransaction", "success")).toBe(1);
      expect(await getCounterValue("getTransaction", "success")).toBe(1);
      expect(await getCounterValue("signAndSubmit", "success")).toBe(1);
    } finally {
      fromXdrSpy.mockRestore();
    }
  });

  it("records a failed send attempt and a successful retry separately", async () => {
    const stellarSdk = await import("@stellar/stellar-sdk");
    const fromXdr = jest.spyOn(stellarSdk.TransactionBuilder, "fromXDR").mockReturnValue({
      sign: jest.fn(),
      sequence: "1",
    } as never);
    const retryDelay = jest.replaceProperty(config, "RPC_RETRY_BASE_MS", 1);
    const pollInterval = jest.replaceProperty(config, "POLL_INTERVAL_MS", 1);
    try {
      const sendTransaction = jest
        .fn()
        .mockRejectedValueOnce(new Error("RPC timeout"))
        .mockResolvedValueOnce({ status: "PENDING", hash: "retried-tx" });
      const client = {
        getLedgerEntries: jest.fn().mockResolvedValue({ entries: [] }),
        sendTransaction,
        getTransaction: jest
          .fn()
          .mockResolvedValue({ status: rpc.Api.GetTransactionStatus.SUCCESS }),
      };

      await expect(
        signAndSubmit(client as unknown as rpc.Server, "AAAA", Keypair.random()),
      ).resolves.toBe("retried-tx");
      expect(sendTransaction).toHaveBeenCalledTimes(2);
      expect(await getHistogramCount("sendTransaction")).toBe(2);
      expect(await getCounterValue("sendTransaction", "failure")).toBe(1);
      expect(await getCounterValue("sendTransaction", "success")).toBe(1);
    } finally {
      fromXdr.mockRestore();
      retryDelay.restore();
      pollInterval.restore();
    }
  });

  it("keeps all observed operation labels within the bounded STELLAR_RPC_OPERATIONS set", async () => {
    const txHash = "b".repeat(64);
    mockClient.getLatestLedger.mockResolvedValue({ sequence: 2 });
    mockClient.getEvents.mockResolvedValue({
      events: [{ txHash, ledger: 2 }],
    });
    mockClient.getTransaction.mockResolvedValue({
      source: `G${"B".repeat(55)}`,
      events: [{ type: "deposit", amount: 50, shares: 2 }],
    });

    await indexer.poll();

    const allowed = new Set<string>(STELLAR_RPC_OPERATIONS);
    const histogram = await stellarRpcDuration.get();
    const observedOps = new Set(
      histogram.values
        .map((v) => v.labels.operation)
        .filter((op): op is string => typeof op === "string"),
    );

    expect(observedOps.size).toBeGreaterThan(0);
    for (const op of observedOps) {
      expect(allowed.has(op)).toBe(true);
    }
  });
});
