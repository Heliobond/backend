import { randomUUID } from "node:crypto";
import { pool } from "./db";

export interface WalletReplayStore {
  /**
   * Atomically claim a verified wallet challenge key until `expiresAtMs`.
   * Returns `true` for the single winning request and `false` for any
   * concurrent or subsequent replay while `nowMs <= expiresAtMs`.
   */
  claim(
    challengeKey: string,
    walletAddress: string,
    nowMs: number,
    expiresAtMs: number,
  ): boolean | Promise<boolean>;
  prune?(nowMs: number): void | Promise<void>;
  reset?(): void | Promise<void>;
}

export interface QueryableReplayPool {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}

const DEFAULT_MAX_IN_MEMORY_ENTRIES = 50_000;
const PRUNE_INTERVAL = 256;

export class InMemoryWalletReplayStore implements WalletReplayStore {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;
  private opsSincePrune = 0;

  constructor(maxEntries = DEFAULT_MAX_IN_MEMORY_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  claim(challengeKey: string, _walletAddress: string, nowMs: number, expiresAtMs: number): boolean {
    if (++this.opsSincePrune >= PRUNE_INTERVAL) {
      this.prune(nowMs);
    }

    const existingExpiry = this.entries.get(challengeKey);
    if (existingExpiry !== undefined) {
      if (existingExpiry >= nowMs) {
        return false;
      }
      this.entries.delete(challengeKey);
    }

    if (this.entries.size >= this.maxEntries) {
      this.prune(nowMs);
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }

    this.entries.set(challengeKey, expiresAtMs);
    return true;
  }

  prune(nowMs: number): void {
    this.opsSincePrune = 0;
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt < nowMs) {
        this.entries.delete(key);
      }
    }
  }

  get size(): number {
    return this.entries.size;
  }

  reset(): void {
    this.entries.clear();
    this.opsSincePrune = 0;
  }
}

export class PostgresWalletReplayStore implements WalletReplayStore {
  private readonly dbPool: QueryableReplayPool;
  private opsSincePrune = 0;

  constructor(dbPool: QueryableReplayPool = pool) {
    this.dbPool = dbPool;
  }

  async claim(
    challengeKey: string,
    walletAddress: string,
    nowMs: number,
    expiresAtMs: number,
  ): Promise<boolean> {
    if (++this.opsSincePrune >= PRUNE_INTERVAL) {
      await this.prune(nowMs);
    }

    const reservation = randomUUID();
    const result = await this.dbPool.query<{ reservation: string }>(
      `INSERT INTO wallet_auth_replays (challenge_key, wallet_address, reservation, recorded_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (challenge_key) DO UPDATE SET
         wallet_address = CASE WHEN wallet_auth_replays.expires_at < $4 THEN EXCLUDED.wallet_address
                               ELSE wallet_auth_replays.wallet_address END,
         reservation = CASE WHEN wallet_auth_replays.expires_at < $4 THEN EXCLUDED.reservation
                            ELSE wallet_auth_replays.reservation END,
         recorded_at = CASE WHEN wallet_auth_replays.expires_at < $4 THEN EXCLUDED.recorded_at
                            ELSE wallet_auth_replays.recorded_at END,
         expires_at = CASE WHEN wallet_auth_replays.expires_at < $4 THEN EXCLUDED.expires_at
                           ELSE wallet_auth_replays.expires_at END
       RETURNING reservation`,
      [challengeKey, walletAddress, reservation, nowMs, expiresAtMs],
    );
    return result.rows[0]?.reservation === reservation;
  }

  async prune(nowMs: number): Promise<void> {
    this.opsSincePrune = 0;
    await this.dbPool.query("DELETE FROM wallet_auth_replays WHERE expires_at < $1", [nowMs]);
  }

  async reset(): Promise<void> {
    this.opsSincePrune = 0;
    await this.dbPool.query("DELETE FROM wallet_auth_replays");
  }
}

const defaultMemoryStore = new InMemoryWalletReplayStore();
let defaultPostgresStore: PostgresWalletReplayStore | null = null;
let customStore: WalletReplayStore | null = null;

export function setWalletReplayStore(store: WalletReplayStore | null): void {
  customStore = store;
}

export function getWalletReplayStore(): WalletReplayStore {
  if (customStore) return customStore;
  if ((process.env.WALLET_AUTH_REPLAY_STORE ?? "").toLowerCase() === "postgres") {
    defaultPostgresStore ??= new PostgresWalletReplayStore();
    return defaultPostgresStore;
  }
  return defaultMemoryStore;
}

export async function resetWalletReplayStore(): Promise<void> {
  defaultMemoryStore.reset();
  if (customStore?.reset) {
    await customStore.reset();
  }
}
