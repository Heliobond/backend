import type { Pool as PgPool, PoolClient } from "pg";
import { config } from "../config";
import { getSslConfig } from "../knexfile";
import { CircuitBreaker } from "./circuit-breaker";

export class DatabaseDegradedError extends Error {
  constructor(message = "Database circuit is open – request rejected") {
    super(message);
    this.name = "DatabaseDegradedError";
  }
}

/**
 * Distinguish connection/pool/outage failures from SQL application errors.
 * Postgres SQLSTATE classes 22 (data exception), 23 (constraint violation),
 * 42 (syntax/access rule) and P0 (PL/pgSQL raise) prove the server answered,
 * so they must not trip the connection outage circuit breaker.
 */
export function isDbConnectionFailure(err: unknown): boolean {
  if (err instanceof DatabaseDegradedError) return false;
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^(?:22|23|42|P0)[0-9A-Z]{3}$/.test(code)) {
      return false;
    }
  }
  return true;
}

export const dbBreaker = new CircuitBreaker({
  failureThreshold:
    config.DB_BREAKER_FAILURE_THRESHOLD ?? config.RPC_BREAKER_FAILURE_THRESHOLD ?? 5,
  recoveryTimeoutMs:
    config.DB_BREAKER_RECOVERY_TIMEOUT_MS ?? config.RPC_BREAKER_RECOVERY_TIMEOUT_MS ?? 30_000,
  name: "PostgreSQL",
  isFailure: isDbConnectionFailure,
});

export function isDbAvailable(): boolean {
  return dbBreaker.getState() !== "OPEN";
}

function rejectDegraded<T>(): Promise<T> {
  const state = dbBreaker.getState();
  return Promise.reject(
    new DatabaseDegradedError(`PostgreSQL circuit is ${state} – request rejected`),
  );
}

let poolInstance: PgPool | null = null;
let rawConnectFn: PgPool["connect"] | null = null;

function attachBreakerToPool(instance: PgPool): PgPool {
  const origConnect = instance.connect.bind(instance) as (...a: unknown[]) => unknown;
  const origQuery = instance.query.bind(instance) as (...a: unknown[]) => unknown;
  rawConnectFn = origConnect as PgPool["connect"];

  instance.connect = ((...args: unknown[]) => {
    if (args.length > 0 && typeof args[args.length - 1] === "function") {
      return origConnect(...args);
    }
    return dbBreaker.execute(
      () => acquirePoolClient(origConnect as () => Promise<PoolClient>),
      rejectDegraded,
    );
  }) as PgPool["connect"];

  instance.query = ((...args: unknown[]) => {
    if (args.length > 0 && typeof args[args.length - 1] === "function") {
      return origQuery(...args);
    }
    return dbBreaker.execute(() => origQuery(...args) as Promise<unknown>, rejectDegraded);
  }) as PgPool["query"];

  return instance;
}

function getPool(): PgPool {
  if (!poolInstance) {
    // Load `pg` lazily so OpenTelemetry auto-instrumentation (initialized
    // during startup in `initApm()`) can hook `pg` and `pg-pool` before the
    // first database query executes (#1231).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Pool } = require("pg") as typeof import("pg");
    poolInstance = attachBreakerToPool(
      new Pool({
        host: config.DB_HOST,
        port: config.DB_PORT,
        database: config.DB_NAME,
        user: config.DB_USER,
        password: config.DB_PASSWORD,
        max: config.DB_POOL_MAX,
        connectionTimeoutMillis: config.DB_POOL_ACQUIRE_TIMEOUT_MS,
        ssl:
          config.NODE_ENV === "production" || config.NODE_ENV === "staging" ? getSslConfig() : false,
      }),
    );
  }
  return poolInstance;
}

async function acquirePoolClient(
  connectFn: () => Promise<PoolClient>,
  acquireTimeoutMs = config.DB_POOL_ACQUIRE_TIMEOUT_MS ?? 5_000,
): Promise<PoolClient> {
  const connectPromise = connectFn();
  if (!acquireTimeoutMs || acquireTimeoutMs <= 0) {
    return connectPromise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`db pool acquire timed out after ${acquireTimeoutMs}ms`));
    }, acquireTimeoutMs);
  });
  connectPromise.then(
    (client) => {
      if (timedOut) client.release();
    },
    () => undefined,
  );
  try {
    return await Promise.race([connectPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Acquire a database client through the circuit breaker and release it on exit. */
export async function withDbConnection<T>(
  fn: (client: PoolClient) => Promise<T>,
  acquireTimeoutMs?: number,
): Promise<T> {
  const client = await dbBreaker.execute<PoolClient>(() => {
    getPool();
    return acquirePoolClient(rawConnectFn as () => Promise<PoolClient>, acquireTimeoutMs);
  }, rejectDegraded);
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

/** Reset the cached pool instance and database circuit breaker (intended for tests). */
export function resetDbPoolForTests(): void {
  poolInstance = null;
  rawConnectFn = null;
  dbBreaker.reset();
}

/** Inject a custom/mock pool instance for unit tests. */
export function setDbPoolForTests(mockPool: PgPool | null): void {
  rawConnectFn = null;
  poolInstance = mockPool ? attachBreakerToPool(mockPool) : null;
}

// Connects and loads `pg` lazily, so importing this module never opens a
// connection or loads `pg` before OpenTelemetry instrumentation is active.
export const pool: PgPool = new Proxy({} as PgPool, {
  get(_target, prop) {
    const instance = getPool();
    const value = Reflect.get(instance, prop, instance);
    if (
      typeof value === "function" &&
      !(value as { _isMockFunction?: boolean; mock?: unknown })._isMockFunction &&
      !("mock" in value)
    ) {
      return value.bind(instance);
    }
    return value;
  },
  set(_target, prop, value) {
    return Reflect.set(getPool(), prop, value);
  },
  has(_target, prop) {
    return Reflect.has(getPool(), prop);
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(getPool(), prop);
  },
  defineProperty(_target, prop, descriptor) {
    return Reflect.defineProperty(getPool(), prop, descriptor);
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getPool(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(getPool());
  },
  getPrototypeOf() {
    return Reflect.getPrototypeOf(getPool());
  },
});
