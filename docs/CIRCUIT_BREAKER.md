# Stellar RPC Pool Circuit Breaker Configuration

This guide documents the circuit breaker protecting outbound Stellar / Soroban RPC calls, including default values, recovery timing, environment-variable alias precedence, observability signals, and operator tuning examples.

## Overview

Every pooled Stellar RPC request routed through [`withRpcConnection`](../src/lib/stellar.ts) is guarded by a shared [`CircuitBreaker`](../src/lib/circuit-breaker.ts) instance (`rpcBreaker`, named `"StellarRPC"`) sitting in front of [`RpcConnectionPool`](../src/lib/db-pool.ts).

### State machine

1. **`CLOSED`** (`0`): Normal operation. All calls pass through to the RPC pool. Each consecutive failure increments `consecutiveFailures`; any success resets `consecutiveFailures` to `0`. Once `consecutiveFailures >= failureThreshold`, the breaker transitions to `OPEN` and records `openedAt`.
2. **`OPEN`** (`2`): Fail-fast protection. Calls are immediately rejected with `RpcDegradedError` without acquiring a pool connection or hitting the RPC endpoint. This prevents retry storms and lets callers (such as the score-update cron) defer work cleanly to the transaction queue.
3. **`HALF_OPEN`** (`1`): Recovery probe. Once `Date.now() - openedAt >= recoveryTimeoutMs`, the next caller moves the breaker to `HALF_OPEN` and executes a **single trial request** (`halfOpenTrialInFlight = true`).
   - Concurrent callers arriving while the single trial is in flight are rejected immediately with `RpcDegradedError` (preventing a thundering herd against a recovering RPC node).
   - If the trial succeeds, the breaker resets `consecutiveFailures = 0` and transitions back to `CLOSED`.
   - If the trial fails, `openedAt` is refreshed and the breaker immediately re-opens for another full `recoveryTimeoutMs` cooldown window.

## Parameter reference & alias precedence

Configuration is resolved in [`src/config.ts`](../src/config.ts) using `numEnv(...)` (base-10 integer parsing; non-numeric values throw at startup):

| Config property (`config.*`) | Primary env var (highest precedence) | Fallback alias | Default | Units | Meaning |
| --- | --- | --- | --- | --- | --- |
| `RPC_BREAKER_FAILURE_THRESHOLD` | `CIRCUIT_BREAKER_THRESHOLD` | `RPC_BREAKER_FAILURE_THRESHOLD` | `5` | consecutive failures | Consecutive failures in `CLOSED` state required to trip the breaker to `OPEN`. |
| `RPC_BREAKER_RECOVERY_TIMEOUT_MS` | `CIRCUIT_BREAKER_COOLDOWN_MS` | `RPC_BREAKER_RECOVERY_TIMEOUT_MS` | `30000` | milliseconds (`30s`) | Cooldown duration spent in `OPEN` before admitting a single `HALF_OPEN` probe request. |

### Alias precedence rules

For both parameters, the shorter `CIRCUIT_BREAKER_*` name always wins over the legacy `RPC_BREAKER_*` alias when both are set:

1. **Failure threshold**: `CIRCUIT_BREAKER_THRESHOLD` → `RPC_BREAKER_FAILURE_THRESHOLD` → `5`
2. **Recovery cooldown**: `CIRCUIT_BREAKER_COOLDOWN_MS` → `RPC_BREAKER_RECOVERY_TIMEOUT_MS` → `30000`

> **Note:** Empty or unset environment variables fall through to the next alias in the chain. Setting a non-numeric value on either variable causes `numEnv` to throw an error on startup so misconfiguration fails fast rather than silently disabling the breaker.

### Precedence & behavior tests

The alias precedence rules, default fallbacks, cooldown timing, and single-trial `HALF_OPEN` guard are verified in [`src/__tests__/circuit-breaker.test.ts`](../src/__tests__/circuit-breaker.test.ts):

- `CIRCUIT_BREAKER_THRESHOLD env var` — verifies mapping, precedence over `RPC_BREAKER_FAILURE_THRESHOLD`, and default fallback (`5`).
- `CIRCUIT_BREAKER_COOLDOWN_MS env var` — verifies mapping, precedence over `RPC_BREAKER_RECOVERY_TIMEOUT_MS`, and default fallback (`30000`).
- `HALF_OPEN single-trial guard` — verifies only one canary request is admitted during recovery and concurrent callers are routed through the fallback.

## Related RPC pool & retry parameters

The circuit breaker interacts closely with the pool and retry settings in [`src/config.ts`](../src/config.ts):

| Env var | Default | Interaction with circuit breaker |
| --- | --- | --- |
| `RPC_MAX_RETRIES` | `3` | Transient retries happen *inside* an RPC operation before the error bubbles out to the circuit breaker. Higher retry counts delay tripping the breaker. |
| `RPC_RETRY_BASE_MS` | `1000` | Exponential backoff base delay for transient RPC errors. |
| `RPC_OUTAGE_THRESHOLD_MS` | `300000` (`5m`) | Duration of continuous RPC failures before the 5-minute cron logs an extended outage alert (`isRpcOutageExtended`). |
| `DB_POOL_MIN` / `DB_POOL_MAX` | `2` / `10` | Minimum and maximum pooled `rpc.Server` instances in `rpcPool`. |
| `DB_POOL_ACQUIRE_TIMEOUT_MS` | `5000` | Pool checkout timeout. Acquire timeouts count as failures toward the breaker threshold. |
| `DB_POOL_HEALTH_CHECK_INTERVAL_MS` | `30000` | Background `getLatestLedger()` health check cadence for idle pool connections. |

## Observability

- **Prometheus gauge**: `circuit_breaker_state{name="StellarRPC"}` and `circuit_breaker_state{name="PostgreSQL"}` (`0` = `CLOSED`, `1` = `HALF_OPEN`, `2` = `OPEN`), exposed at `GET /metrics`.
- **Liveness (`/health`)**: Includes `circuit_breaker` (`StellarRPC`) and `db_circuit_breaker` (`PostgreSQL`) metrics (`state`, `consecutiveFailures`, `totalFailures`, `totalSuccesses`, `openedAt`, `halfOpenTrialInFlight`) and marks top-level `status: "degraded"` while either circuit is `OPEN`.
- **Readiness (`/ready`)**: Returns `503` with `checks.rpc_circuit: false` or `checks.db_circuit: false` while the respective circuit is `OPEN`.
- **Structured logs**: Every transition logs a warning (`[StellarRPC] circuit state: CLOSED → OPEN`, `[PostgreSQL] circuit state: CLOSED → OPEN`, etc.) with `from`, `to`, and `consecutiveFailures`.

## PostgreSQL Pool Circuit Breaker

Database pool acquisition and queries through [`src/lib/db.ts`](../src/lib/db.ts) (`pool.query`, `pool.connect`, and `withDbConnection`) are guarded by `dbBreaker` (named `"PostgreSQL"`):

- **Bounded acquisition**: Pool checkout enforces `DB_POOL_ACQUIRE_TIMEOUT_MS` (default `5000` ms) and releases any late-resolving client if a timeout wins first.
- **Selective failure classification**: Connection, socket, and pool-acquisition failures trip `dbBreaker`, whereas SQL application errors (`22xxx` data exception, `23xxx` constraint violation, `42xxx` syntax/access rule, `P0xxx` PL/pgSQL raise) propagate without opening the circuit.
- **Fast-fail & single-canary recovery**: While `OPEN`, calls fail immediately with `DatabaseDegradedError` instead of blocking up to `DB_POOL_ACQUIRE_TIMEOUT_MS`. After `DB_BREAKER_RECOVERY_TIMEOUT_MS` (defaulting to `CIRCUIT_BREAKER_COOLDOWN_MS`, `30000` ms), a single `HALF_OPEN` probe is admitted while concurrent callers continue failing fast until recovery succeeds.
- **Env overrides**: `DB_BREAKER_FAILURE_THRESHOLD` (falls back to `CIRCUIT_BREAKER_THRESHOLD` → `5`) and `DB_BREAKER_RECOVERY_TIMEOUT_MS` (falls back to `CIRCUIT_BREAKER_COOLDOWN_MS` → `30000`).

## Operator tuning examples

### 1. Strict production failover (mainnet, dedicated RPC)

Trip quickly on sustained upstream failures and probe conservatively so a degraded RPC node has time to recover before traffic resumes:

```env
# Trip after 3 consecutive failed RPC calls (~3 failed operations)
CIRCUIT_BREAKER_THRESHOLD=3

# Hold OPEN for 45 seconds before sending a single HALF_OPEN canary
CIRCUIT_BREAKER_COOLDOWN_MS=45000

# Keep per-call retries tight so failing calls trip the breaker promptly
RPC_MAX_RETRIES=2
RPC_RETRY_BASE_MS=500

# Alert if outage persists past 3 minutes
RPC_OUTAGE_THRESHOLD_MS=180000
```

### 2. Tolerant profile (testnet or shared public RPC)

Public testnet endpoints occasionally drop single requests or experience brief latency spikes. Raising the threshold and shortening the cooldown avoids unnecessary fail-fast windows while still protecting against prolonged outages:

```env
# Allow up to 8 consecutive failures before opening
CIRCUIT_BREAKER_THRESHOLD=8

# Probe again after 15 seconds
CIRCUIT_BREAKER_COOLDOWN_MS=15000

# Standard retry budget for transient 429/5xx blips
RPC_MAX_RETRIES=3
RPC_RETRY_BASE_MS=1000
```

### Tuning checklist

- **Avoid setting `CIRCUIT_BREAKER_THRESHOLD=1` in production** unless you have a dedicated, low-jitter RPC node; a single transient network blip will reject all traffic for the entire cooldown window.
- **Align cooldown with health checks**: keeping `CIRCUIT_BREAKER_COOLDOWN_MS` close to `DB_POOL_HEALTH_CHECK_INTERVAL_MS` (default `30000`) ensures idle pool connections are re-validated around the same cadence as recovery probes.
- **Avoid mixing legacy and primary env vars** in deployment manifests; prefer `CIRCUIT_BREAKER_THRESHOLD` and `CIRCUIT_BREAKER_COOLDOWN_MS`, and remove any leftover `RPC_BREAKER_*` aliases to avoid confusion.
