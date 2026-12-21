import { Client } from "pg";
import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { EventIndexer, indexer } from "../lib/indexer";
import { pool } from "../lib/db";
import { config } from "../config";

jest.mock("../lib/db", () => ({ pool: { query: jest.fn() } }));
jest.mock("../lib/stellar", () => ({
  withRpcConnection: jest
    .fn()
    .mockImplementation((fn: (client: unknown) => Promise<unknown>) => fn(mockClient)),
}));
jest.mock("../config", () => {
  const actual = jest.requireActual("../config");
  return { ...actual, config: { ...actual.config } };
});

const mockClient = { getLatestLedger: jest.fn(), getEvents: jest.fn(), getTransaction: jest.fn() };
const query = pool.query as jest.Mock;
const cfg = config as unknown as Record<string, unknown>;
const SOURCE = "vault:testnet:vault-a";
const ADDRESS = `G${"A".repeat(55)}`;

const txWith = (type: string, extra: Record<string, unknown> = {}) => ({
  getTransaction: jest.fn().mockResolvedValue({
    source: ADDRESS,
    events: [{ type, amount: 100, shares: 7, ...extra }],
  }),
});

beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [] });
  cfg.VAULT_EVENT_INDEXER_ENABLED = "true";
  cfg.VAULT_EVENT_INDEXER_START_LEDGER = 0;
  cfg.STELLAR_NETWORK = "testnet";
  cfg.INVESTMENT_VAULT_CONTRACT_ID = "vault-a";
  (indexer as any).store = { events: [], cursor: 0, lastUpdated: Date.now() };
  (indexer as any).isIndexing = false;
});

describe("event persistence", () => {
  it("upserts with one placeholder per column, in column order", async () => {
    await (indexer as any).processTransaction(txWith("deposit"), "tx1", 42);
    const [sql, params] = query.mock.calls[0];
    const placeholders = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    expect(placeholders).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(params).toEqual([
      42,
      "tx1",
      0,
      "deposit",
      ADDRESS,
      "100",
      "7",
      expect.any(Number),
      SOURCE,
    ]);
    expect(sql).toContain("ON CONFLICT (source_key, tx_hash, event_index) DO NOTHING");
  });

  it.each([
    ["WithdrawQueued", "WithdrawQueued"],
    ["withdraw_claimed", "WithdrawClaimed"],
    ["YieldClaimed", "YieldClaimed"],
  ])(
    "classifies %s as %s, persists it, and keeps it out of the in-memory store",
    async (raw, expected) => {
      await (indexer as any).processTransaction(txWith(raw), "tx2", 9);
      expect(query.mock.calls[0][1][3]).toBe(expected);
      expect(indexer.getStore().events).toHaveLength(0);
    },
  );

  it("records a yield claim that carries no shares as 0 shares", async () => {
    const client = {
      getTransaction: jest.fn().mockResolvedValue({
        source: ADDRESS,
        events: [{ type: "YieldClaimed", amount: 55 }],
      }),
    };
    await (indexer as any).processTransaction(client, "tx3", 9);
    expect(query.mock.calls[0][1].slice(5, 7)).toEqual(["55", "0"]);
  });

  it("preserves digits above the safe integer limit in the persisted activity", async () => {
    const exact = "170141183460469231731687303715884105727";
    const client = txWith("deposit", { amount: exact, shares: exact });
    await (indexer as any).processTransaction(client, "large", 9);
    const [, params] = query.mock.calls[0];
    expect(params.slice(5, 7)).toEqual([exact, exact]);
    query.mockResolvedValueOnce({
      rows: [
        {
          ledger: 9,
          tx_hash: "large",
          event_index: 0,
          type: "deposit",
          address: ADDRESS,
          usdc: params[5],
          shares: params[6],
          ts: 77,
        },
      ],
    });
    const page = await indexer.getActivity(ADDRESS, null, 1);
    expect(page.events[0]).toMatchObject({ usdc: exact, shares: exact });
  });

  it("does not touch the database when persistence is disabled", async () => {
    cfg.VAULT_EVENT_INDEXER_ENABLED = "false";
    await (indexer as any).processTransaction(txWith("deposit"), "tx4", 1);
    expect(query).not.toHaveBeenCalled();
    expect(indexer.getStore().events).toHaveLength(1);
  });
});

it("persists each vault XDR event with its position, owner and exact amounts", async () => {
  const vault = Buffer.alloc(32, 1);
  const investor = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
  cfg.INVESTMENT_VAULT_CONTRACT_ID = StrKey.encodeContract(vault);
  const makeEvent = (name: string, data: Record<string, bigint>, contract = vault) =>
    new xdr.ContractEvent({
      ext: new xdr.ExtensionPointV0(),
      contractId: new xdr.ContractId(contract),
      type: xdr.ContractEventType.contract,
      body: new xdr.ContractEventBodyV0(
        new xdr.ContractEventV0({
          topics: [nativeToScVal(name, { type: "symbol" }), Address.fromString(investor).toScVal()],
          data: nativeToScVal(data, { type: "i128" }),
        }),
      ),
    });
  const first = makeEvent("withdraw_queued", { usdc_owed: 9007199254740993n, shares_burned: 7n });
  const second = makeEvent("withdraw_queued", { usdc_owed: 8n, shares_burned: 7n });
  const claim = makeEvent("withdraw_claimed", { usdc_paid: 8n, claim_index: 1n });
  const foreign = makeEvent(
    "withdraw_queued",
    { usdc_owed: 2n, shares_burned: 1n },
    Buffer.alloc(32, 3),
  );
  const client = {
    getTransaction: jest.fn().mockResolvedValue({
      createdAt: 123,
      source: ADDRESS,
      events: {
        contractEventsXdr: [
          [first, foreign],
          [second, claim],
        ],
      },
      diagnosticEvents: [first, second, claim],
    }),
  };

  await (indexer as any).processTransaction(client, "tx", 9);
  expect(query.mock.calls.map(([, params]) => params.slice(0, 8))).toEqual([
    [9, "tx", 0, "WithdrawQueued", investor, "9007199254740993", "7", 123000],
    [9, "tx", 2, "WithdrawQueued", investor, "8", "7", 123000],
    [9, "tx", 3, "WithdrawClaimed", investor, "8", "0", 123000],
  ]);
});

it("retains exact large vault amounts in the portfolio event cache", async () => {
  const amount = 9007199254740993n;
  const client = txWith("deposit", { amount, shares: amount + 2n });

  await (indexer as any).processTransaction(client, "large-deposit", 9);
  expect(indexer.getEventsByAddress(ADDRESS)).toEqual([
    expect.objectContaining({ amount: "9007199254740993", shares: "9007199254740995" }),
  ]);
});

describe("poll() cursor", () => {
  beforeEach(() => {
    mockClient.getLatestLedger.mockResolvedValue({ sequence: 500 });
    mockClient.getEvents.mockResolvedValue({ events: [] });
  });

  it("resumes from the persisted ledger and saves the new one", async () => {
    query.mockResolvedValueOnce({ rows: [{ last_ledger: "300" }] });
    await indexer.poll();
    expect(mockClient.getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 301 }),
    );
    const save = query.mock.calls.find(([sql]) => sql.includes("INSERT INTO indexer_cursor"));
    expect(save?.[1]).toEqual([SOURCE, 500]);
  });

  it("consumes all event pages before persisting the indexed-through ledger", async () => {
    const event = { txHash: "tx1", ledger: 310, contractId: "vault-a" };
    mockClient.getEvents
      .mockResolvedValueOnce({ events: Array(200).fill(event), cursor: "rpc-next" })
      .mockResolvedValueOnce({ events: [{ ...event, txHash: "tx2" }], cursor: "rpc-last" });
    mockClient.getTransaction.mockImplementation(async () => ({
      source: ADDRESS,
      events: [{ type: "deposit", amount: "1", shares: "2" }],
    }));
    await indexer.poll();

    expect(mockClient.getEvents).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ cursor: "rpc-next" }),
    );
    expect(query.mock.calls.slice(1).map(([sql]) => sql.match(/INSERT INTO (\w+)/)?.[1])).toEqual([
      "vault_events",
      "vault_events",
      "indexer_cursor",
    ]);
    expect(query.mock.calls.at(-1)?.[1]).toEqual([SOURCE, 500]);
  });

  it("keeps the durable watermark unchanged if a vault event write fails", async () => {
    query
      .mockResolvedValueOnce({ rows: [{ last_ledger: "300" }] })
      .mockRejectedValueOnce(new Error("write unavailable"));
    mockClient.getEvents.mockResolvedValueOnce({
      events: [{ txHash: "tx1", ledger: 310, contractId: "vault-a" }],
    });
    mockClient.getTransaction.mockResolvedValueOnce({
      source: ADDRESS,
      events: [{ type: "deposit", amount: "1", shares: "2" }],
    });

    await indexer.poll();
    expect(indexer.getStore().cursor).toBe(300);
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO indexer_cursor"))).toBe(
      false,
    );
    query.mockResolvedValueOnce({ rows: [{ last_ledger: "300" }] });
    await expect(indexer.getIndexedThroughLedger()).resolves.toBe(300);
    expect(query.mock.calls.at(-1)?.[1]).toEqual([SOURCE]);
  });

  it("retries an unavailable transaction in the only new ledger before advancing", async () => {
    query.mockResolvedValue({ rows: [{ last_ledger: "499" }] });
    mockClient.getEvents.mockResolvedValue({
      events: [{ txHash: "tx1", ledger: 500, contractId: "vault-a" }],
    });
    mockClient.getTransaction.mockResolvedValueOnce(null).mockResolvedValueOnce({
      source: ADDRESS,
      events: [{ type: "deposit", amount: "1", shares: "2" }],
    });

    await indexer.poll();
    expect(indexer.getStore().cursor).toBe(499);
    expect(query.mock.calls.some(([sql]) => sql.includes("INSERT INTO indexer_cursor"))).toBe(
      false,
    );
    await indexer.poll();
    expect(mockClient.getEvents).toHaveBeenCalledTimes(2);
    expect(mockClient.getEvents).toHaveBeenLastCalledWith(
      expect.objectContaining({ startLedger: 500 }),
    );
    expect(indexer.getStore().cursor).toBe(500);
  });

  it("backfills from the configured start ledger when nothing is persisted", async () => {
    cfg.VAULT_EVENT_INDEXER_START_LEDGER = 120;
    await indexer.poll();
    expect(mockClient.getEvents).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 120 }),
    );
  });
});

describe("getActivity()", () => {
  const row = (n: number) => ({
    ledger: "1",
    tx_hash: `t${n}`,
    event_index: "0",
    type: "deposit",
    address: ADDRESS,
    usdc: "1",
    shares: "1",
    ts: String(1000 - n),
  });

  it("returns a next_cursor that, when passed back, continues after the last row", async () => {
    query.mockResolvedValueOnce({ rows: [row(1), row(2), row(3)] });
    const page = await indexer.getActivity(ADDRESS, null, 2);
    expect(page.events.map((e) => e.tx_hash)).toEqual(["t1", "t2"]);
    expect(page.next_cursor).not.toBeNull();
    expect(query.mock.calls[0][1]).toEqual([ADDRESS, SOURCE, 3]);

    query.mockResolvedValueOnce({ rows: [] });
    await indexer.getActivity(ADDRESS, page.next_cursor, 2);
    const [sql, params] = query.mock.calls[1];
    expect(params).toEqual([ADDRESS, SOURCE, 998, "t2", 0, 3]);
    expect(sql).toContain("(ts, tx_hash, event_index) < ($3, $4, $5)");
    expect(sql).toMatch(/LIMIT \$6\s*$/);
  });

  it("has no next_cursor on the last page", async () => {
    query.mockResolvedValueOnce({ rows: [row(1)] });
    expect((await indexer.getActivity(ADDRESS, null, 2)).next_cursor).toBeNull();
  });

  it("ignores a malformed cursor instead of failing", async () => {
    await indexer.getActivity(ADDRESS, "not-base64-json!", 10);
    expect(query.mock.calls[0][1]).toEqual([ADDRESS, SOURCE, 11]);
  });

  it("rejects with 503 when persistence is disabled", async () => {
    cfg.VAULT_EVENT_INDEXER_ENABLED = "false";
    await expect(indexer.getActivity(ADDRESS, null, 10)).rejects.toMatchObject({ status: 503 });
    await expect(indexer.getPendingWithdrawals(ADDRESS)).rejects.toMatchObject({ status: 503 });
  });
});

describe("getPendingWithdrawals()", () => {
  it("maps rows to numbers, scopes the query, and applies FIFO reconciliation before limiting", async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          ledger: "9",
          tx_hash: "q1",
          address: ADDRESS,
          usdc: "12.5",
          shares: "5",
          ts: "77",
          event_index: 0,
        },
      ],
    });
    expect(await indexer.getPendingWithdrawals(` ${ADDRESS} `, null, 10)).toEqual({
      withdrawals: [
        {
          ledger: 9,
          tx_hash: "q1",
          event_index: 0,
          address: ADDRESS,
          usdc: "12.5",
          shares: "5",
          ts: 77,
        },
      ],
      next_cursor: null,
    });
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([ADDRESS, SOURCE, 11]);
    expect(sql).toContain(
      "ROW_NUMBER() OVER (PARTITION BY shares ORDER BY ledger, ts, tx_hash, event_index)",
    );
    expect(sql).toContain("WHERE q.rn > COALESCE(c.n, 0)");
    expect(sql).toContain("FROM pending");
    expect(sql).toMatch(
      /ORDER BY pending\.ts DESC, pending\.tx_hash DESC, pending\.event_index DESC\s+LIMIT \$3/,
    );
  });

  it("continues after a pending withdrawal sharing its transaction with another row", async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          ledger: "9",
          tx_hash: "q1",
          address: ADDRESS,
          usdc: "12",
          shares: "5",
          ts: "78",
          event_index: 2,
        },
        {
          ledger: "9",
          tx_hash: "q1",
          address: ADDRESS,
          usdc: "10",
          shares: "5",
          ts: "78",
          event_index: 1,
        },
      ],
    });
    const first = await indexer.getPendingWithdrawals(ADDRESS, null, 1);
    expect(first.withdrawals).toEqual([expect.objectContaining({ usdc: "12", event_index: 2 })]);
    expect(first.next_cursor).not.toBeNull();

    query.mockResolvedValueOnce({
      rows: [
        {
          ledger: "9",
          tx_hash: "q1",
          address: ADDRESS,
          usdc: "10",
          shares: "5",
          ts: "78",
          event_index: 1,
        },
      ],
    });
    const second = await indexer.getPendingWithdrawals(ADDRESS, first.next_cursor, 1);
    expect(second.withdrawals).toEqual([expect.objectContaining({ usdc: "10", event_index: 1 })]);
    expect(second.next_cursor).toBeNull();
    expect(query.mock.calls[1][1]).toEqual([ADDRESS, SOURCE, 78, "q1", 2, 2]);
    expect(query.mock.calls[1][0]).toContain(
      "(pending.ts, pending.tx_hash, pending.event_index) < ($3, $4, $5)",
    );
  });

  it("rejects a cursor whose event index cannot be stored in PostgreSQL", async () => {
    const cursor = Buffer.from(
      JSON.stringify({ source: SOURCE, ts: 78, txHash: "q1", eventIndex: 2 ** 31 }),
    ).toString("base64");
    await expect(indexer.getPendingWithdrawals(ADDRESS, cursor)).rejects.toMatchObject({
      status: 400,
    });
    expect(query).not.toHaveBeenCalled();
  });
});

const testWithPostgres = process.env.TEST_INDEXER_DATABASE_URL ? it : it.skip;

testWithPostgres("reconciles equal-share rows in event order on PostgreSQL", async () => {
  const database = new Client({ connectionString: process.env.TEST_INDEXER_DATABASE_URL });
  await database.connect();
  try {
    await database.query(`
      CREATE TEMP TABLE vault_events (
        ledger bigint, tx_hash text, event_index integer, type text,
        address text, usdc numeric, shares numeric, ts bigint, source_key text
      )
    `);
    await database.query(
      `
      INSERT INTO vault_events VALUES
        (5, 'queued', 2, 'WithdrawQueued', $1, 10, 7, 100, $2),
        (5, 'queued', 1, 'WithdrawQueued', $1, 10, 7, 100, $2),
        (5, 'queued', 0, 'WithdrawQueued', $1, 10, 7, 100, $2),
        (6, 'claimed', 0, 'WithdrawClaimed', $1, 10, 0, 200, $2)
    `,
      [ADDRESS, SOURCE],
    );
    query.mockImplementation((sql, params) => database.query(sql, params));
    for (const switchValue of ["on", "off"]) {
      await database.query(
        switchValue === "on" ? "SET enable_sort TO on" : "SET enable_sort TO off",
      );
      const first = await indexer.getPendingWithdrawals(ADDRESS, null, 1);
      expect(first.withdrawals.map(({ event_index }) => event_index)).toEqual([2]);
      expect(first.next_cursor).not.toBeNull();
      const second = await indexer.getPendingWithdrawals(ADDRESS, first.next_cursor, 1);
      expect(second.withdrawals.map(({ event_index }) => event_index)).toEqual([1]);
      expect(second.next_cursor).toBeNull();
    }
  } finally {
    await database.end();
  }
});

it("isolates persisted cursors, event reads, and pagination across configured sources", async () => {
  const first = new EventIndexer();
  const event = {
    ledger: 9,
    tx_hash: "same",
    event_index: 0,
    type: "deposit",
    address: ADDRESS,
    usdc: "1",
    shares: "2",
    ts: 77,
  };
  query.mockResolvedValueOnce({ rows: [event, { ...event, tx_hash: "earlier" }] });
  const firstPage = await first.getActivity(ADDRESS, null, 1);
  expect(firstPage.next_cursor).not.toBeNull();
  expect(query.mock.calls[0][1]).toEqual([ADDRESS, SOURCE, 2]);
  expect(query.mock.calls[0][0]).toContain("source_key = $2");

  cfg.STELLAR_NETWORK = "mainnet";
  cfg.INVESTMENT_VAULT_CONTRACT_ID = "vault-b";
  const second = new EventIndexer();
  await expect(second.getActivity(ADDRESS, firstPage.next_cursor, 1)).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    second.getPendingWithdrawals(ADDRESS, firstPage.next_cursor, 1),
  ).rejects.toMatchObject({ status: 400 });
  expect(query).toHaveBeenCalledTimes(1);

  await expect(second.getActivity(ADDRESS, null, 1)).resolves.toEqual({
    events: [],
    next_cursor: null,
  });
  expect(query.mock.calls[1][1]).toEqual([ADDRESS, "vault:mainnet:vault-b", 2]);
  mockClient.getLatestLedger.mockResolvedValue({ sequence: 500 });
  mockClient.getEvents.mockResolvedValue({ events: [] });
  await second.poll();
  expect(query.mock.calls[2][1]).toEqual(["vault:mainnet:vault-b"]);
  expect(mockClient.getEvents).toHaveBeenCalledWith(expect.objectContaining({ startLedger: 1 }));
  expect(query.mock.calls[3][1]).toEqual(["vault:mainnet:vault-b", 500]);
});
