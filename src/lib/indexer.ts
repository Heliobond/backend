import { Contract, rpc, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { withRpcConnection } from "./stellar";
import { observeStellarRpcCall } from "./prometheus";
import { logger } from "./logger";
import { pool } from "./db";
import { config } from "../config";
import { ApiError, badRequest } from "../middleware/errors";
import { linkProjectToApplication, confirmWhitelistForWallet } from "./creatorOnboarding";

export type VaultEventType =
  "deposit" | "withdraw" | "WithdrawQueued" | "WithdrawClaimed" | "YieldClaimed";

export interface VaultEvent {
  id: string;
  type: VaultEventType;
  address: string;
  amount: number | string;
  shares: number | string;
  timestamp: number;
  ledger: number;
  txHash: string;
  eventIndex?: number;
}

export interface IndexerStore {
  events: VaultEvent[];
  cursor: number;
  lastUpdated: number;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function flattenEventCandidates(value: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) flattenEventCandidates(item, out);
    return out;
  }

  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.events)) {
      flattenEventCandidates(obj.events, out);
    }

    if (obj.contractEventsXdr !== undefined) {
      flattenEventCandidates(obj.contractEventsXdr, out);
    }

    if (obj.transactionEventsXdr !== undefined) {
      flattenEventCandidates(obj.transactionEventsXdr, out);
    }

    if (obj.data !== undefined && (typeof obj.data === "object" || typeof obj.data === "string")) {
      out.push(obj.data);
    }

    out.push(value);
  }

  return out;
}

function findFirstMatchingValue(
  obj: unknown,
  keys: string[],
  visited = new Set<unknown>(),
): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  if (visited.has(obj)) return undefined;
  visited.add(obj);

  const record = obj as Record<string, unknown>;

  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return record[key];
    }
  }

  for (const value of Object.values(record)) {
    const match = findFirstMatchingValue(value, keys, visited);
    if (match !== undefined) return match;
  }

  return undefined;
}

function extractSourceAccount(tx: unknown): string | null {
  const candidate = findFirstMatchingValue(tx, ["source", "sourceAccount", "account", "from"]);
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return null;
}

function classifyEventType(name: string): VaultEventType | null {
  const n = name.replace(/[^a-z]/g, "");
  if (n.includes("yield") && n.includes("claim")) return "YieldClaimed";
  if (n.includes("withdraw") && n.includes("queue")) return "WithdrawQueued";
  if (n.includes("withdraw") && n.includes("claim")) return "WithdrawClaimed";
  if (n.includes("deposit")) return "deposit";
  if (n.includes("withdraw")) return "withdraw";
  return null;
}

type ExactVaultEvent = Pick<VaultEvent, "type" | "address"> & { amount: string; shares: string };

function toExactAmount(value: unknown): string | null {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number") {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? String(value)
      : null;
  }
  if (typeof value !== "string") return null;
  const decimal = value.trim();
  return /^-?\d+(?:\.\d+)?$/.test(decimal) ? decimal : null;
}

function toPortfolioAmount(value: string): number | string {
  const amount = Number(value);
  return Math.abs(amount) <= Number.MAX_SAFE_INTEGER && String(amount) === value ? amount : value;
}

function parseVaultEvent(rawEvent: unknown, sourceAccount: string | null): ExactVaultEvent | null {
  if (!rawEvent || typeof rawEvent !== "object") return null;

  const event = rawEvent as Record<string, unknown>;
  const candidateType =
    findFirstMatchingValue(rawEvent, ["type", "eventType", "kind", "action", "method", "name"]) ??
    (typeof event.value === "string" ? event.value : undefined);

  const normalizedType = typeof candidateType === "string" ? candidateType.toLowerCase() : "";
  const type = classifyEventType(normalizedType);
  if (!type) return null;

  const eventAddress =
    typeof findFirstMatchingValue(rawEvent, [
      "address",
      "owner",
      "user",
      "account",
      "accountId",
      "sourceAccount",
    ]) === "string"
      ? String(
          findFirstMatchingValue(rawEvent, [
            "address",
            "owner",
            "user",
            "account",
            "accountId",
            "sourceAccount",
          ]),
        )
      : null;

  const amountValue =
    findFirstMatchingValue(rawEvent, ["amount", "value", "total", "quantity"]) ??
    findFirstMatchingValue(rawEvent, ["amounts", "amount_value"]);
  const sharesValue = findFirstMatchingValue(rawEvent, [
    "shares",
    "shareAmount",
    "share_amount",
    "shareCount",
  ]);

  const address =
    typeof sourceAccount === "string" && sourceAccount.trim()
      ? sourceAccount.trim()
      : typeof eventAddress === "string" && eventAddress.trim()
        ? eventAddress.trim()
        : null;
  const amount = toExactAmount(amountValue);
  const shares = toExactAmount(sharesValue) ?? (type === "YieldClaimed" ? "0" : null);

  if (!address || amount === null || shares === null) {
    return null;
  }

  return {
    type,
    address,
    amount,
    shares,
  };
}

function decodeVaultContractEvent(event: xdr.ContractEvent): ExactVaultEvent | null {
  const contractId = event.contractId;
  const vaultId = config.INVESTMENT_VAULT_CONTRACT_ID;
  if (!vaultId || !contractId || StrKey.encodeContract(contractId.toBytes()) !== vaultId)
    return null;

  const body = event.body.v0;
  const [name, address] = body.topics.map(scValToNative);
  if (typeof name !== "string" || typeof address !== "string") return null;
  const data = scValToNative(body.data);
  const fields = {
    deposit: ["usdc_amount", "shares_minted"],
    withdraw: ["usdc_returned", "shares_burned"],
    withdraw_queued: ["usdc_owed", "shares_burned"],
    withdraw_claimed: ["usdc_paid", null],
    yield_claimed: ["amount", null],
  } as const;
  if (!Object.hasOwn(fields, name)) return null;

  const [amountField, sharesField] = fields[name as keyof typeof fields];
  const amount = toExactAmount(data?.[amountField]);
  const shares = sharesField ? toExactAmount(data?.[sharesField]) : "0";
  const type = classifyEventType(name);
  if (!type || amount === null || shares === null) {
    throw new Error(`Invalid vault event payload for ${name}`);
  }
  return { type, address, amount, shares };
}

function extractVaultEvents(tx: unknown): (ExactVaultEvent & { eventIndex: number })[] {
  const record = tx as {
    events?: { contractEventsXdr?: unknown[][] } | unknown[];
    resultMetaXdr?: xdr.TransactionMeta | { v1?: () => { events?: unknown[] } };
    diagnosticEvents?: unknown[];
  };
  const meta = record.resultMetaXdr;
  const events = record.events;
  const contractEvents = Array.isArray(events) ? events : events?.contractEventsXdr?.flat();
  let metadataEvents: unknown[] | undefined;
  if (meta instanceof xdr.TransactionMeta) {
    if (meta.type === "v3") metadataEvents = meta.v3.sorobanMeta?.events;
    if (meta.type === "v4") metadataEvents = meta.v4.operations.flatMap((op) => op.events);
  } else {
    metadataEvents = meta?.v1?.().events;
  }

  const sourceAccount = extractSourceAccount(tx);
  const sources = [contractEvents, metadataEvents, record.diagnosticEvents];
  for (const source of sources) {
    if (!source?.length) continue;
    const results = source.flatMap((candidate, eventIndex) => {
      const parsed =
        candidate instanceof xdr.ContractEvent
          ? decodeVaultContractEvent(candidate)
          : parseVaultEvent(candidate, sourceAccount);
      return parsed ? [{ ...parsed, eventIndex }] : [];
    });
    // RPC metadata and diagnostics may contain copies of the same events.
    if (results.length || source.some((candidate) => candidate instanceof xdr.ContractEvent)) {
      return results;
    }
  }

  return [];
}

interface IndexedProjectCreated {
  projectId: number;
  metadataHash: string;
  /** `owner` topic of the registry's `ProjectCreated` event (the creator). */
  creator: string;
}

/**
 * Extract a `ProjectCreated` contract event (#771) emitted by `create_project`.
 * Linking needs both `metadata_hash` and the creator (`owner`): identical
 * metadata from different wallets hashes equally (#998). Returns null for
 * non-matching txs or events without a creator.
 */
function extractProjectCreatedEvent(tx: unknown): IndexedProjectCreated | null {
  const candidates: unknown[] = [];
  flattenEventCandidates(tx, candidates);

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const name = findFirstMatchingValue(candidate, [
      "type",
      "eventType",
      "kind",
      "action",
      "method",
      "name",
    ]);
    const normalized = typeof name === "string" ? name.replace(/[^a-z]/gi, "").toLowerCase() : "";
    if (!normalized.includes("projectcreated")) continue;

    const projectId = toNumber(
      findFirstMatchingValue(candidate, ["project_id", "projectId", "created_project_id"]),
    );
    const hashValue = findFirstMatchingValue(candidate, [
      "metadata_hash",
      "metadataHash",
      "meta_hash",
    ]);
    const metadataHash = typeof hashValue === "string" ? hashValue : null;
    const ownerValue = findFirstMatchingValue(candidate, ["owner", "creator"]);
    const creator = typeof ownerValue === "string" ? ownerValue : null;
    if (projectId === null || !metadataHash || !creator) continue;
    return { projectId, metadataHash, creator };
  }
  return null;
}

interface IndexedWhitelistEvent {
  account: string;
  whitelisted: boolean;
}

/**
 * Extract a whitelist event or `set_whitelist` invocation emitted by the registry contract (#1004).
 */
function extractWhitelistEvent(tx: unknown): IndexedWhitelistEvent | null {
  const candidates: unknown[] = [];
  flattenEventCandidates(tx, candidates);

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const name = findFirstMatchingValue(candidate, [
      "type",
      "eventType",
      "kind",
      "action",
      "method",
      "name",
    ]);
    const normalized = typeof name === "string" ? name.replace(/[^a-z]/gi, "").toLowerCase() : "";
    if (
      normalized.includes("whitelist") ||
      normalized.includes("setwhitelist") ||
      normalized.includes("creatorwhitelisted")
    ) {
      const account = findFirstMatchingValue(candidate, [
        "account",
        "creator",
        "address",
        "wallet",
      ]);
      if (typeof account === "string" && StrKey.isValidEd25519PublicKey(account)) {
        const whitelistedVal = findFirstMatchingValue(candidate, [
          "whitelisted",
          "is_whitelisted",
          "status",
          "enabled",
        ]);
        const whitelisted =
          whitelistedVal === undefined ||
          whitelistedVal === true ||
          whitelistedVal === "true" ||
          whitelistedVal === 1;
        return { account, whitelisted };
      }
    }
  }

  return null;
}

/** Persisted event row from the vault_events table.
 * `usdc` and `shares` are decimal strings to preserve i128 precision across
 * the JavaScript number boundary (> Number.MAX_SAFE_INTEGER). */
export interface PersistedVaultEvent {
  ledger: number;
  tx_hash: string;
  event_index: number;
  type: string;
  address: string;
  usdc: string;
  shares: string;
  ts: number;
}

export interface ActivityPage {
  events: PersistedVaultEvent[];
  next_cursor: string | null;
}

export interface PendingWithdrawal {
  ledger: number;
  tx_hash: string;
  event_index: number;
  address: string;
  /** Decimal string to preserve i128 precision. */
  usdc: string;
  /** Decimal string to preserve i128 precision. */
  shares: string;
  ts: number;
}

export interface PendingWithdrawalPage {
  withdrawals: PendingWithdrawal[];
  next_cursor: string | null;
}

function decodeCursor(
  cursor: string | null,
  sourceKey: string,
): { ts: number; txHash: string; eventIndex: number } | null {
  if (!cursor) return null;
  try {
    const decoded = Buffer.from(cursor, "base64").toString("utf-8");
    const parsed = JSON.parse(decoded);
    if (typeof parsed?.source === "string" && parsed.source !== sourceKey) {
      throw badRequest("Vault event cursor belongs to a different source");
    }
    if (
      parsed?.source === sourceKey &&
      typeof parsed.ts === "number" &&
      typeof parsed.txHash === "string" &&
      typeof parsed.eventIndex === "number"
    ) {
      return { ts: parsed.ts, txHash: parsed.txHash, eventIndex: parsed.eventIndex };
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return null;
  }
  return null;
}

function encodeCursorPosition(
  source: string,
  ts: number,
  txHash: string,
  eventIndex: number,
): string {
  return Buffer.from(JSON.stringify({ source, ts, txHash, eventIndex })).toString("base64");
}

export class EventIndexer {
  private store: IndexerStore = {
    events: [],
    cursor: 0,
    lastUpdated: Date.now(),
  };

  private isIndexing = false;

  private get sourceKey(): string {
    const contract = config.INVESTMENT_VAULT_CONTRACT_ID;
    if (!contract) {
      throw new ApiError(
        503,
        "indexer_source_unconfigured",
        "Configure the investment vault for persisted indexing",
      );
    }
    return `vault:${config.STELLAR_NETWORK}:${contract}`;
  }

  /** Persistence needs a configured database, so it is opt-in. */
  private get persistenceEnabled(): boolean {
    return config.VAULT_EVENT_INDEXER_ENABLED === "true";
  }

  /** Configured cap on the number of events retained in the in-memory store. */
  private get maxEvents(): number {
    return config.VAULT_EVENT_INDEXER_MAX_EVENTS;
  }

  /**
   * Bound the in-memory event store. The store is a cache (the database is the
   * system of record when persistence is enabled), so once the configured
   * maximum is exceeded the oldest events are dropped FIFO.
   *
   * Duplicate detection at the push sites only scans the retained window; an
   * event that has already been evicted may therefore be re-appended if it is
   * seen again. That is acceptable for a bounded cache.
   */
  private evictIfNeeded(): void {
    const overflow = this.store.events.length - this.maxEvents;
    if (overflow > 0) {
      this.store.events.splice(0, overflow);
    }
  }

  private requirePersistence(): void {
    if (!this.persistenceEnabled) {
      throw new ApiError(
        503,
        "indexer_disabled",
        "Vault event persistence is disabled (set VAULT_EVENT_INDEXER_ENABLED=true)",
      );
    }
  }

  /** Read the last processed ledger from the DB. */
  private async loadCursor(): Promise<number> {
    const res = await pool.query("SELECT last_ledger FROM indexer_cursor WHERE name = $1", [
      this.sourceKey,
    ]);
    if (res.rows.length === 0) return 0;
    return Number(res.rows[0].last_ledger);
  }

  /** Read the durable progress for the same source used by investor queries. */
  async getIndexedThroughLedger(): Promise<number | null> {
    this.requirePersistence();
    return (await this.loadCursor()) || null;
  }

  /** Persist the last processed ledger. */
  private async saveCursor(ledger: number): Promise<void> {
    await pool.query(
      `INSERT INTO indexer_cursor (name, last_ledger) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET last_ledger = EXCLUDED.last_ledger, updated_at = now()`,
      [this.sourceKey, ledger],
    );
  }

  /** Idempotent upsert of a single indexed event. */
  private async upsertEvent(event: PersistedVaultEvent): Promise<void> {
    await pool.query(
      `INSERT INTO vault_events (ledger, tx_hash, event_index, type, address, usdc, shares, ts, source_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (source_key, tx_hash, event_index) DO NOTHING`,
      [
        event.ledger,
        event.tx_hash,
        event.event_index,
        event.type,
        event.address,
        event.usdc,
        event.shares,
        event.ts,
        this.sourceKey,
      ],
    );
  }

  async poll(): Promise<void> {
    if (this.isIndexing) return;
    this.isIndexing = true;

    try {
      if (this.persistenceEnabled) {
        const persistedCursor = await this.loadCursor();
        if (persistedCursor > 0) this.store.cursor = persistedCursor;
      }

      await withRpcConnection(async (client) => {
        // First run: backfill from the configured start ledger.
        const startLedger = this.store.cursor
          ? this.store.cursor + 1
          : Math.max(config.VAULT_EVENT_INDEXER_START_LEDGER, 1);
        const ledger = await observeStellarRpcCall("getLatestLedger", () =>
          client.getLatestLedger(),
        );
        const endLedger = ledger.sequence;

        if (endLedger < startLedger) return;

        // Use getEvents() to enumerate real contract events in the ledger range.
        // getTransaction() requires a 64-char hex transaction hash — passing a
        // ledger sequence number (e.g. "12345678") is not a valid hash and will
        // never match a real transaction, so the old loop silently discovered
        // nothing. getEvents() is the correct RPC surface for this use-case.
        const vaultContract = config.INVESTMENT_VAULT_CONTRACT_ID;
        const registryContract = config.PROJECT_REGISTRY_CONTRACT_ID;
        const contractIds = [vaultContract, registryContract].filter(Boolean);
        const filters: rpc.Api.EventFilter[] = [
          { type: "contract", ...(contractIds.length ? { contractIds } : {}) },
        ];
        const limit = 200;
        let cursor: string | undefined;
        while (true) {
          const page: rpc.Api.GetEventsResponse = await observeStellarRpcCall("getEvents", () =>
            client.getEvents(cursor ? { cursor, filters, limit } : { startLedger, filters, limit }),
          );
          const rawEvents: unknown[] = Array.isArray(page?.events) ? page.events : [];

          // Collect unique (txHash, ledger) pairs so we call processTransaction
          // once per transaction, not once per event inside that transaction.
          const seen = new Map<string, { ledger: number; fromVault: boolean }>();
          for (const event of rawEvents) {
            const e = event as Record<string, unknown>;
            const txHash =
              typeof e.txHash === "string" && e.txHash.trim()
                ? e.txHash.trim()
                : typeof e.transactionHash === "string" && e.transactionHash.trim()
                  ? e.transactionHash.trim()
                  : null;
            const eventLedger =
              typeof e.ledger === "number"
                ? e.ledger
                : typeof e.ledgerSequence === "number"
                  ? e.ledgerSequence
                  : null;

            if (txHash && eventLedger !== null && eventLedger <= endLedger) {
              const contract =
                e.contractId instanceof Contract ? e.contractId.contractId() : e.contractId;
              const fromVault = !vaultContract || contract === vaultContract;
              const previous = seen.get(txHash);
              seen.set(txHash, {
                ledger: eventLedger,
                fromVault: fromVault || previous?.fromVault === true,
              });
            }
          }

          for (const [txHash, event] of seen) {
            await this.processTransaction(client, txHash, event.ledger, event.fromVault);
          }

          const lastLedger = page?.events?.at(-1)?.ledger;
          if (rawEvents.length < limit || (lastLedger !== undefined && lastLedger > endLedger))
            break;
          if (!page.cursor || cursor === page.cursor)
            throw new Error("Vault event pagination did not advance");
          cursor = page.cursor;
        }

        if (this.persistenceEnabled) await this.saveCursor(endLedger);
        this.store.cursor = endLedger;
        this.store.lastUpdated = Date.now();
      });
    } catch (err) {
      logger.error("[indexer] poll failed", logger.formatError(err));
    } finally {
      this.isIndexing = false;
    }
  }

  private async processTransaction(
    client: rpc.Server,
    txHash: string,
    ledger: number,
    fromVault = true,
  ): Promise<void> {
    try {
      const tx = await observeStellarRpcCall("getTransaction", () => client.getTransaction(txHash));
      if (!tx || tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        throw new Error("Indexed transaction is unavailable");
      }
      if (tx.status === rpc.Api.GetTransactionStatus.FAILED) return;

      // Creator-onboarding: a confirmed create_project links the on-chain
      // project id back to the approved application (#771).
      const projectCreated = extractProjectCreatedEvent(tx);
      if (projectCreated) {
        try {
          const linked = linkProjectToApplication({
            metadataHash: projectCreated.metadataHash,
            creator: projectCreated.creator,
            projectId: projectCreated.projectId,
            txHash,
            ledger,
          });
          if (linked) {
            logger.info(
              `[indexer] linked ProjectCreated ${projectCreated.projectId} to application ${linked.id}`,
            );
          }
        } catch (err) {
          logger.debug("[indexer] project link failed", logger.formatError(err));
        }
      }

      // Creator-onboarding: confirmed whitelisting updates application readiness (#1004).
      const whitelistEvent = extractWhitelistEvent(tx);
      if (whitelistEvent && whitelistEvent.whitelisted) {
        try {
          const confirmedApps = confirmWhitelistForWallet(whitelistEvent.account, {
            txHash,
            ledger,
            actor: "indexer",
          });
          if (confirmedApps.length > 0) {
            logger.info(
              `[indexer] confirmed whitelist for wallet ${whitelistEvent.account} on ${confirmedApps.length} application(s)`,
            );
          }
        } catch (err) {
          logger.debug("[indexer] whitelist confirmation failed", logger.formatError(err));
        }
      }

      if (!fromVault) return;
      const timestamp = typeof tx.createdAt === "number" ? tx.createdAt * 1000 : Date.now();
      for (const parsed of extractVaultEvents(tx)) {
        const eventId =
          parsed.eventIndex === 0
            ? `${ledger}-${txHash}`
            : `${ledger}-${txHash}-${parsed.eventIndex}`;
        if (this.persistenceEnabled) {
          await this.upsertEvent({
            ledger,
            tx_hash: txHash,
            event_index: parsed.eventIndex,
            type: parsed.type,
            address: parsed.address,
            usdc: parsed.amount,
            shares: parsed.shares,
            ts: timestamp,
          });
        }

        if (
          (parsed.type === "deposit" || parsed.type === "withdraw") &&
          !this.store.events.some(
            (event) => event.txHash === txHash && (event.eventIndex ?? 0) === parsed.eventIndex,
          )
        ) {
          this.store.events.push({
            id: eventId,
            type: parsed.type,
            address: parsed.address,
            amount: toPortfolioAmount(parsed.amount),
            shares: toPortfolioAmount(parsed.shares),
            timestamp,
            ledger,
            txHash,
            eventIndex: parsed.eventIndex,
          });
          this.evictIfNeeded();
        }
      }
    } catch (err) {
      logger.error(`[indexer] could not index transaction ${txHash}`, logger.formatError(err));
      throw err;
    }
  }

  async getActivity(address: string, cursor: string | null, limit: number): Promise<ActivityPage> {
    this.requirePersistence();
    const normalized = address.trim();
    const source = this.sourceKey;
    const decoded = decodeCursor(cursor, source);
    const params: unknown[] = [normalized, source];
    let where = "address = $1 AND source_key = $2";
    if (decoded) {
      params.push(decoded.ts, decoded.txHash, decoded.eventIndex);
      where += ` AND (ts, tx_hash, event_index) < ($3, $4, $5)`;
    }
    params.push(limit + 1);
    const res = await pool.query(
      `SELECT ledger, tx_hash, event_index, type, address, usdc, shares, ts
       FROM vault_events WHERE ${where}
       ORDER BY ts DESC, tx_hash DESC, event_index DESC
       LIMIT $${params.length}`,
      params,
    );
    const rows = res.rows.map((r: Record<string, unknown>) => ({
      ledger: Number(r.ledger),
      tx_hash: String(r.tx_hash),
      event_index: Number(r.event_index),
      type: String(r.type),
      address: String(r.address),
      usdc: String(r.usdc),
      shares: String(r.shares),
      ts: Number(r.ts),
    }));
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursorPosition(source, last.ts, last.tx_hash, last.event_index)
        : null;
    return { events: page, next_cursor: nextCursor };
  }

  /**
   * Queued withdrawals not yet claimed. The vault gives a queue and its claim
   * no shared id, so they are paired first-in-first-out per (address, shares):
   * each WithdrawClaimed settles the oldest matching WithdrawQueued.
   */
  async getPendingWithdrawals(
    address: string,
    cursor: string | null = null,
    limit = 50,
  ): Promise<PendingWithdrawalPage> {
    this.requirePersistence();
    const source = this.sourceKey;
    const decoded = decodeCursor(cursor, source);
    if (
      cursor !== null &&
      (!decoded ||
        !Number.isSafeInteger(decoded.ts) ||
        decoded.ts < 0 ||
        !decoded.txHash ||
        decoded.txHash.length > 128 ||
        !Number.isInteger(decoded.eventIndex) ||
        decoded.eventIndex < 0 ||
        decoded.eventIndex > 2147483647)
    ) {
      throw badRequest("Invalid pending withdrawal cursor");
    }
    const params: unknown[] = [address.trim(), source];
    let cursorFilter = "";
    if (decoded) {
      params.push(decoded.ts, decoded.txHash, decoded.eventIndex);
      cursorFilter = `AND (pending.ts, pending.tx_hash, pending.event_index) < ($3, $4, $5)`;
    }
    params.push(limit + 1);
    const res = await pool.query(
      `WITH queued AS (
         SELECT ledger, tx_hash, event_index, address, usdc, shares, ts,
                ROW_NUMBER() OVER (PARTITION BY shares ORDER BY ledger, ts, tx_hash, event_index) AS rn
         FROM vault_events WHERE address = $1 AND source_key = $2 AND type = 'WithdrawQueued'
       ), claimed AS (
         SELECT shares, COUNT(*) AS n
         FROM vault_events WHERE address = $1 AND source_key = $2 AND type = 'WithdrawClaimed' AND shares <> 0
         GROUP BY shares
       ), remaining AS (
         SELECT q.*, ROW_NUMBER() OVER (PARTITION BY q.usdc ORDER BY q.ledger, q.ts, q.tx_hash, q.event_index) AS amount_rn
         FROM queued q LEFT JOIN claimed c ON c.shares = q.shares
         WHERE q.rn > COALESCE(c.n, 0)
       ), claimed_by_amount AS (
         SELECT usdc, COUNT(*) AS n
         FROM vault_events WHERE address = $1 AND source_key = $2 AND type = 'WithdrawClaimed' AND shares = 0
         GROUP BY usdc
       ), pending AS (
         SELECT r.* FROM remaining r LEFT JOIN claimed_by_amount c ON c.usdc = r.usdc
         WHERE r.amount_rn > COALESCE(c.n, 0)
       )
       SELECT pending.ledger, pending.tx_hash, pending.address, pending.usdc,
              pending.shares, pending.ts, pending.event_index
       FROM pending
       WHERE true ${cursorFilter}
       ORDER BY pending.ts DESC, pending.tx_hash DESC, pending.event_index DESC
       LIMIT $${params.length}`,
      params,
    );
    const rows = res.rows.map((r: Record<string, unknown>) => ({
      ledger: Number(r.ledger),
      tx_hash: String(r.tx_hash),
      address: String(r.address),
      usdc: String(r.usdc),
      shares: String(r.shares),
      ts: Number(r.ts),
      event_index: Number(r.event_index),
    }));
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      withdrawals: page.map((row) => ({
        ledger: row.ledger,
        tx_hash: row.tx_hash,
        event_index: row.event_index,
        address: row.address,
        usdc: row.usdc,
        shares: row.shares,
        ts: row.ts,
      })),
      next_cursor:
        hasMore && last
          ? encodeCursorPosition(source, last.ts, last.tx_hash, last.event_index)
          : null,
    };
  }

  getStore(): IndexerStore {
    return this.store;
  }

  getEventsByAddress(address: string): VaultEvent[] {
    const normalizedAddress = address.trim();
    return this.store.events.filter((e) => e.address === normalizedAddress);
  }

  addEvent(event: VaultEvent): void {
    const existing = this.store.events.find((e) => e.id === event.id);
    if (!existing) {
      this.store.events.push(event);
      this.evictIfNeeded();
    }
  }

  resetCursor(ledger: number): void {
    this.store.cursor = ledger;
  }
}

export const indexer = new EventIndexer();
