# Multi-chain configuration

The chain registry lives in `src/lib/multichain.ts` and is exposed through
`src/routes/chains.ts`. Three chain ids exist today: `stellar`, `ethereum`
and `polygon`. Only Stellar has a real submission path. Ethereum and
Polygon can be configured and listed, but a broadcast that targets either
one is refused instead of returning a made-up transaction hash.

## Configured networks

Defaults are read from the environment once, when the process starts:

| Chain | Enabled when | RPC setting | Default RPC | Contract setting |
| --- | --- | --- | --- | --- |
| `stellar` | enabled by default | `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | none in the registry |
| `ethereum` | `ETH_RPC_URL` is set | `ETH_RPC_URL` | empty | `ETH_CONTRACT_ADDRESS` |
| `polygon` | `POLYGON_RPC_URL` is set | `POLYGON_RPC_URL` | empty | `POLYGON_CONTRACT_ADDRESS` |

Use credential-free URLs for the registry. The public chain endpoints return
registry URLs verbatim, including values supplied via environment variables or
PATCH. Configure the Stellar submission client separately through `RPC_URL`.
`STELLAR_RPC_URL` controls the registry entry.

```bash
STELLAR_RPC_URL=https://soroban-testnet.stellar.org
# Setting either of these also enables that chain in the registry.
ETH_RPC_URL=https://ethereum-rpc.example.com
ETH_CONTRACT_ADDRESS=0x0000000000000000000000000000000000000000
POLYGON_RPC_URL=https://polygon-rpc.example.com
POLYGON_CONTRACT_ADDRESS=0x0000000000000000000000000000000000000000
```

Which source wins when a variable is set in both the process environment
and `.env` is covered in [CONFIG.md](CONFIG.md).

## Reading and changing the registry

- `GET /v1/chains` lists every configured chain plus the ids currently
  enabled. `GET /v1/chains/:id` returns one chain, or 404 for an unknown
  id. Both reads are public and include the configured `rpcUrl`.
- `PATCH /v1/chains/:id` updates `enabled`, `rpcUrl`, `contractAddress`
  or `name`. Only fields present in the body change; omitted fields keep
  their current values, and `contractAddress: null` clears the address.
  The route sits behind the admin stack: whitelisted IP, admin bearer
  token and HMAC request signing. `rpcUrl` must pass the public-URL check,
  so loopback, private and metadata addresses are rejected, and
  `contractAddress` must be a valid Stellar contract strkey or `null`.
- Runtime changes are in memory only. A restart rebuilds the registry
  from the environment defaults above, so anything that must survive a
  deploy belongs in the environment, not in a PATCH call.

## Broadcast targets and failure behavior

`POST /v1/chains/broadcast/:projectId` is admin-gated the same way. The
body may carry `{ "chains": ["stellar"] }`; with no list it targets every
enabled chain.

- A target list containing `ethereum` or `polygon` gets a 501
  `not_implemented` response before anything is submitted. Enabling an
  EVM chain in the registry therefore also blocks the default broadcast,
  because the default target list is every enabled chain. Pass an
  explicit `["stellar"]` list while EVM submission is unimplemented.
- A Stellar submission that fails is reported per chain in the response
  `results` array with `status: "failed"`, an empty `txHash` and the
  error message. One chain failing does not hide the outcome of the
  others, and no hash is ever synthesized for a submission that did not
  happen.
- An empty target list falls back to every enabled chain.

Adding a new chain id means extending the `ChainId` type, the default
registry and the submission switch in `src/lib/multichain.ts`, plus a
real submission implementation. Until that exists for a chain, keep it
disabled or target Stellar explicitly.
