# Configuration and environment variable precedence

How a setting gets its final value, in the order the code resolves it.
The loader is `dotenv.config()` at the top of
[`src/config.ts`](../src/config.ts), called with no options, and the
resolved values are exposed as `config.*`.

## Precedence

Highest first:

1. **Process environment** — variables already set when the process
   starts: your shell, the container runtime (`docker run -e` /
   `--env-file`), or your hosting platform's settings.
2. **`.env` file** — in the working directory the process starts from.
   `dotenv` only fills in variables that are not already set, so a
   value in `.env` never overrides the process environment. If the
   same variable is set in both places, the process value wins and the
   `.env` line is ignored.
3. **Code default** — the fallback in `src/config.ts` (for example
   `PORT` defaults to `3001`, `RPC_URL` to the testnet endpoint).
   [`.env.example`](../.env.example) lists the common variables with
   their defaults, but it is only a template: nothing reads it until
   you copy it to `.env`.

So to override a value for one run, set it in the process environment
instead of editing `.env`:

```bash
PORT=4000 bun run dev   # wins over PORT in .env
```

### Empty values

An empty value (`PORT=`) counts as unset for the helpers in
`src/config.ts`, so the code default applies. One trap: an empty
variable in the **process** environment still blocks the `.env` value,
because `dotenv` sees the variable as already set. The result is the
code default, not the `.env` value. Unset the variable completely if
you want `.env` to supply it.

Required variables (`ADMIN_SECRET_KEY`,
`PROJECT_REGISTRY_CONTRACT_ID`) have no default; startup fails with a
clear error if neither source provides them. Numeric variables throw
at startup if set to a non-numeric value, rather than silently falling
back.

Configuration is resolved when `src/config.ts` is imported, and
`initEnv()` rebuilds it at startup. Changing `.env` or the process
environment afterwards needs a restart to take effect.

## Aliases

A few settings accept two names. The RPC circuit breaker in
`src/config.ts` is the concrete example:

| Setting | Wins when both are set | Fallback alias | Default |
| --- | --- | --- | --- |
| Failure threshold | `CIRCUIT_BREAKER_THRESHOLD` | `RPC_BREAKER_FAILURE_THRESHOLD` | `5` consecutive failures |
| Recovery cooldown | `CIRCUIT_BREAKER_COOLDOWN_MS` | `RPC_BREAKER_RECOVERY_TIMEOUT_MS` | `30000` ms |

Resolution for the threshold, as an example:

| `CIRCUIT_BREAKER_THRESHOLD` | `RPC_BREAKER_FAILURE_THRESHOLD` | Effective value |
| --- | --- | --- |
| unset | unset | `5` (default) |
| unset | `8` | `8` |
| `3` | unset | `3` |
| `3` | `8` | `3` — the `CIRCUIT_BREAKER_*` name wins |

The same shape applies to the cooldown pair. Empty counts as unset, so
an empty `CIRCUIT_BREAKER_THRESHOLD=` falls through to
`RPC_BREAKER_FAILURE_THRESHOLD`. A non-numeric value on either name
throws at startup, even if the other name is valid, so remove stale
aliases instead of leaving them behind. Prefer the `CIRCUIT_BREAKER_*`
names in new deployments.

Note the two precedence layers combine: the alias rule picks which
**name** wins, and the process-over-`.env` rule above picks which
**source** supplies that name's value.

For what the breaker settings do and how to tune them for an
environment, see [CIRCUIT_BREAKER.md](CIRCUIT_BREAKER.md) and
[#1228](https://github.com/Heliobond/backend/issues/1228).
