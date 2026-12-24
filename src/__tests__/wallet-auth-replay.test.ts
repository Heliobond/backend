/**
 * Defensive regression tests for #1156 and #1182:
 * walletAuth replay prevention within the MAX_TIMESTAMP_AGE_MS clock-skew
 * window, covering sequential replays, simultaneous/concurrent requests,
 * signed x-wallet-nonce disambiguation, expiry boundaries, and multi-instance
 * shared replay stores.
 */

import request from "supertest";
import express, { Express } from "express";
import rateLimit from "express-rate-limit";
import { Keypair } from "@stellar/stellar-sdk";
import { MAX_TIMESTAMP_AGE_MS, walletAuth, walletChallenge } from "../middleware/walletAuth";
import { errorHandler } from "../middleware/errors";
import {
  InMemoryWalletReplayStore,
  PostgresWalletReplayStore,
  QueryableReplayPool,
  WalletReplayStore,
  resetWalletReplayStore,
  setWalletReplayStore,
} from "../lib/walletAuthReplayStore";

function buildProtectedApp(): Express {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  const replayTestLimiter = rateLimit({
    windowMs: 60_000,
    max: 1_000,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use(replayTestLimiter);
  app.post("/v1/creators/applications", replayTestLimiter, walletAuth, (req, res) => {
    res.status(201).json({ ok: true, wallet: req.walletAddress });
  });
  app.use(errorHandler);
  return app;
}

function signChallenge(
  keypair: Keypair,
  method: string,
  path: string,
  body: string,
  timestamp: string,
  nonce?: string,
): string {
  const challenge = walletChallenge(timestamp, method, path, body, nonce);
  return Buffer.from(keypair.sign(Buffer.from(challenge, "utf8"))).toString("base64");
}

/**
 * In-memory mock implementing the exact atomic PostgreSQL UPSERT contract used
 * by `PostgresWalletReplayStore` so multi-instance coordination is verified
 * without requiring a live Postgres daemon in unit-test runs.
 */
function createMockPgReplayPool(): QueryableReplayPool & { rowCount: () => number } {
  const table = new Map<
    string,
    { wallet_address: string; reservation: string; recorded_at: number; expires_at: number }
  >();

  return {
    rowCount: () => table.size,
    async query<Row = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      if (sql.startsWith("DELETE FROM wallet_auth_replays WHERE expires_at <")) {
        const cutoff = Number(params[0]);
        for (const [k, row] of table) {
          if (row.expires_at < cutoff) table.delete(k);
        }
        return { rows: [] as Row[] };
      }
      if (sql.startsWith("DELETE FROM wallet_auth_replays")) {
        table.clear();
        return { rows: [] as Row[] };
      }
      const [key, wallet, reservation, nowMs, expiresAtMs] = params as [
        string,
        string,
        string,
        number,
        number,
      ];
      const existing = table.get(key);
      if (!existing || existing.expires_at < nowMs) {
        const nextRow = {
          wallet_address: wallet,
          reservation,
          recorded_at: nowMs,
          expires_at: expiresAtMs,
        };
        table.set(key, nextRow);
        return { rows: [{ reservation } as unknown as Row] };
      }
      return { rows: [{ reservation: existing.reservation } as unknown as Row] };
    },
  };
}

describe("walletAuth replay prevention within clock-skew window (#1156 / #1182)", () => {
  const PATH = "/v1/creators/applications";
  const BODY = JSON.stringify({ name: "Solar Grid A", capacity_kw: 120 });
  const originalRequireFlag = process.env.WALLET_AUTH_REQUIRE_SIGNATURE;
  const originalStoreEnv = process.env.WALLET_AUTH_REPLAY_STORE;

  beforeEach(async () => {
    delete process.env.WALLET_AUTH_REQUIRE_SIGNATURE;
    delete process.env.WALLET_AUTH_REPLAY_STORE;
    setWalletReplayStore(null);
    await resetWalletReplayStore();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    setWalletReplayStore(null);
    await resetWalletReplayStore();
    if (originalRequireFlag === undefined) delete process.env.WALLET_AUTH_REQUIRE_SIGNATURE;
    else process.env.WALLET_AUTH_REQUIRE_SIGNATURE = originalRequireFlag;
    if (originalStoreEnv === undefined) delete process.env.WALLET_AUTH_REPLAY_STORE;
    else process.env.WALLET_AUTH_REPLAY_STORE = originalStoreEnv;
  });

  it("rejects sequential replay of a valid signed request within the 5-minute window", async () => {
    const app = buildProtectedApp();
    const keypair = Keypair.random();
    const timestamp = Date.now().toString();
    const signature = signChallenge(keypair, "POST", PATH, BODY, timestamp);

    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", signature)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);

    const replay = await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", `  ${signature}  `)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);

    expect(replay.body.error.message).toMatch(/Replayed wallet signature/i);
  });

  it("does not consume a challenge when an invalid signature arrives first", async () => {
    const app = buildProtectedApp();
    const owner = Keypair.random();
    const attacker = Keypair.random();
    const timestamp = Date.now().toString();
    const forgedSig = signChallenge(attacker, "POST", PATH, BODY, timestamp);
    const genuineSig = signChallenge(owner, "POST", PATH, BODY, timestamp);

    await request(app)
      .post(PATH)
      .set("x-wallet-address", owner.publicKey())
      .set("x-wallet-signature", forgedSig)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);

    await request(app)
      .post(PATH)
      .set("x-wallet-address", owner.publicKey())
      .set("x-wallet-signature", genuineSig)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);
  });

  it("accepts at most one winner across simultaneous concurrent submissions", async () => {
    const backing = new InMemoryWalletReplayStore();
    const delayedAsyncStore: WalletReplayStore = {
      async claim(key, wallet, nowMs, expiresAtMs) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return backing.claim(key, wallet, nowMs, expiresAtMs);
      },
    };
    setWalletReplayStore(delayedAsyncStore);

    const app = buildProtectedApp();
    const keypair = Keypair.random();
    const timestamp = Date.now().toString();
    const signature = signChallenge(keypair, "POST", PATH, BODY, timestamp);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(PATH)
          .set("x-wallet-address", keypair.publicKey())
          .set("x-wallet-signature", signature)
          .set("x-wallet-timestamp", timestamp)
          .set("content-type", "application/json")
          .send(BODY),
      ),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 401, 401, 401, 401]);
  });

  it("prevents cross-instance replay across multiple backend replicas sharing PostgresWalletReplayStore", async () => {
    const mockPool = createMockPgReplayPool();
    const storeInstanceA = new PostgresWalletReplayStore(mockPool);
    const storeInstanceB = new PostgresWalletReplayStore(mockPool);

    const keypair = Keypair.random();
    const timestamp = Date.now().toString();
    const signature = signChallenge(keypair, "POST", PATH, BODY, timestamp);

    // Instance A processes and accepts the request against the shared Postgres store.
    setWalletReplayStore(storeInstanceA);
    const appA = buildProtectedApp();
    await request(appA)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", signature)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);

    // Instance B (separate process memory, shared DB pool) rejects the replay.
    setWalletReplayStore(storeInstanceB);
    const appB = buildProtectedApp();
    const replayOnB = await request(appB)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", signature)
      .set("x-wallet-timestamp", timestamp)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);
    expect(replayOnB.body.error.message).toMatch(/Replayed wallet signature/i);
  });

  it("supports signed x-wallet-nonce for distinct same-millisecond requests and blocks nonce tampering", async () => {
    const app = buildProtectedApp();
    const keypair = Keypair.random();
    const fixedTs = Date.now().toString();
    const sig1 = signChallenge(keypair, "POST", PATH, BODY, fixedTs, "nonce-alpha-1");
    const sig2 = signChallenge(keypair, "POST", PATH, BODY, fixedTs, "nonce-alpha-2");

    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", sig1)
      .set("x-wallet-timestamp", fixedTs)
      .set("x-wallet-nonce", "nonce-alpha-1")
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);

    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", sig2)
      .set("x-wallet-timestamp", fixedTs)
      .set("x-wallet-nonce", "nonce-alpha-2")
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);

    // Swapping x-wallet-nonce on sig1 invalidates the signed challenge.
    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", sig1)
      .set("x-wallet-timestamp", fixedTs)
      .set("x-wallet-nonce", "nonce-forged")
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);

    // Malformed nonce (contains ':' delimiter or whitespace) fails closed.
    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", sig1)
      .set("x-wallet-timestamp", fixedTs)
      .set("x-wallet-nonce", "bad:nonce")
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);
  });

  it("retains future-skewed challenges for their full acceptance window and prunes expired entries", async () => {
    const app = buildProtectedApp();
    const keypair = Keypair.random();
    const t0 = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(t0);

    // Client clock is +5 min ahead (maximum allowed forward skew).
    const futureTs = (t0 + MAX_TIMESTAMP_AGE_MS).toString();
    const signature = signChallenge(keypair, "POST", PATH, BODY, futureTs);

    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", signature)
      .set("x-wallet-timestamp", futureTs)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(201);

    // 9m59s later, timestamp is still within |now - futureTs| <= 5 min; replay must STILL be blocked.
    nowSpy.mockReturnValue(t0 + 2 * MAX_TIMESTAMP_AGE_MS);
    await request(app)
      .post(PATH)
      .set("x-wallet-address", keypair.publicKey())
      .set("x-wallet-signature", signature)
      .set("x-wallet-timestamp", futureTs)
      .set("content-type", "application/json")
      .send(BODY)
      .expect(401);

    // Verify deterministic expiry & pruning in both InMemory and Postgres stores.
    const memStore = new InMemoryWalletReplayStore(2);
    expect(memStore.claim("k1", "G1", 1_000, 1_500)).toBe(true);
    expect(memStore.claim("k1", "G1", 1_500, 2_000)).toBe(false);
    expect(memStore.claim("k1", "G1", 1_501, 2_000)).toBe(true);
    memStore.prune(2_001);
    expect(memStore.size).toBe(0);

    const mockPool = createMockPgReplayPool();
    const pgStore = new PostgresWalletReplayStore(mockPool);
    expect(await pgStore.claim("k-pg", "G1", 1_000, 1_500)).toBe(true);
    expect(await pgStore.claim("k-pg", "G1", 1_500, 2_000)).toBe(false);
    expect(await pgStore.claim("k-pg", "G1", 1_501, 2_000)).toBe(true);
    await pgStore.prune(2_001);
    expect(mockPool.rowCount()).toBe(0);
  });
});
