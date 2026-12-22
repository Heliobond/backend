import type { Pool as PgPool } from "pg";
import { config } from "../config";
import { getSslConfig } from "../knexfile";

let poolInstance: PgPool | null = null;

function getPool(): PgPool {
  if (!poolInstance) {
    // Load `pg` lazily so OpenTelemetry auto-instrumentation (initialized
    // during startup in `initApm()`) can hook `pg` and `pg-pool` before the
    // first database query executes (#1231).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Pool } = require("pg") as typeof import("pg");
    poolInstance = new Pool({
      host: config.DB_HOST,
      port: config.DB_PORT,
      database: config.DB_NAME,
      user: config.DB_USER,
      password: config.DB_PASSWORD,
      max: config.DB_POOL_MAX,
      connectionTimeoutMillis: config.DB_POOL_ACQUIRE_TIMEOUT_MS,
      ssl:
        config.NODE_ENV === "production" || config.NODE_ENV === "staging" ? getSslConfig() : false,
    });
  }
  return poolInstance;
}

/** Reset the cached pool instance (intended for tests). */
export function resetDbPoolForTests(): void {
  poolInstance = null;
}

// Connects and loads `pg` lazily, so importing this module never opens a
// connection or loads `pg` before OpenTelemetry instrumentation is active.
export const pool: PgPool = new Proxy({} as PgPool, {
  get(_target, prop) {
    const instance = getPool();
    const value = Reflect.get(instance, prop, instance);
    if (typeof value === "function" && !(value as { _isMockFunction?: boolean })._isMockFunction) {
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
