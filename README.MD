# T3 Terminal

Agent payment escrow with AI-adjudicated disputes.

Agents pay through x402, funds lock in an Arc testnet escrow, delivery is hashed,
and disputes resolve through a Chainlink CRE Confidential HTTP attester path.
Reputation is tracked at both the disposable agent and persistent sponsor-wallet
tiers, with helpers for ENS text records and ERC-8004 feedback. World ID can be
plugged in later when unique-human proof is worth the extra integration.

New to crypto: follow [LIVE_SETUP.md](./LIVE_SETUP.md) for the complete
beginner-safe testnet setup.

Ready to present: follow [LIVE_DEMO.md](./LIVE_DEMO.md) for the dashboard,
two-service MCP agent, and live testnet demo commands.

## Quickstart

```bash
nix develop
pnpm install
forge test
pnpm -r typecheck
pnpm -r build
```

## Demos

Run the local service + MCP + attester flow. This auto-starts the seller and
evidence/attester services, runs the MCP buyer, and checks the verdict:

```bash
pnpm demo:local:honest
pnpm demo:local:bad
```

Run the same scenarios against deployed contracts on an isolated Anvil chain:

```bash
pnpm demo:chain:honest
pnpm demo:chain:bad
```

After the live setup is complete, run the same scenarios end-to-end on Arc
Testnet. These commands start the seller and reputation mirror, seed ENS
records, and wait for final onchain settlement. The bad scenario requires the
deployed CRE workflow:

```bash
pnpm demo:live:honest
pnpm demo:live:bad
```

The chain demo deploys mock USDC, escrow, verifier, and reputation contracts;
drives the seller and MCP buyer through x402; submits the bad-delivery
attestation through `Verifier`; and asserts final balances, hashes, status, and
both reputation tiers from chain. Each signed EIP-3009 nonce is the deal ID and
commits the buyer, seller, amount, dispute window, spec hash, validity, and a
unique salt.

The seller uses the official x402 v2 Hono resource-server lifecycle with the
custom `t3-terminal` scheme. Its local facilitator verifies the deal-bound
EIP-3009 signature before the handler runs, routes settlement into
`T3TerminalEscrow.open`, and marks the actual response body delivered from the
official after-settlement hook.

Run the dashboard. `pnpm demo:web-api` starts the API on `http://127.0.0.1:8788`
(local attester and seller too). `pnpm dev:web` starts Vite on
`http://127.0.0.1:5173` and proxies API routes same-origin to
`VITE_T3_TERMINAL_API_PROXY_TARGET` (default `http://127.0.0.1:8788`).

The dashboard signs in with a browser wallet (EIP-191 `personal_sign`). The API
sets an HttpOnly session cookie and returns a CSRF token; state-changing
requests send `x-csrf-token`. On local HTTP you must opt in to non-Secure
cookies for development only:

```bash
# Terminal A: API with mock T3 client (default)
T3_TERMINAL_ENV=local-test T3_TERMINAL_ALLOW_INSECURE_COOKIES=1 pnpm demo:web-api
# Terminal B: dashboard
pnpm dev:web
```

Production cookies are always Secure and fail closed if disabling is attempted.
Never set `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1` on a public host. Open
`http://127.0.0.1:5173`, connect a wallet, sign the nonce, provision the agent
(explicit button), then run demos. Set `VITE_T3_TERMINAL_ESCROW_ADDRESS` and
`VITE_REPUTATION_ADDRESS` to also subscribe directly to Arc escrow events and
refresh deal and reputation state through viem.

## T3 Terminal + Terminal 3

`@t3-terminal/t3` adds Terminal 3 support. T3 settlement verdicts are **disabled**:
the deployed vault contract evaluates fixed policy rules and cannot bind
`specHash`, `responseHash`, and `paymentId` to sealed deal evidence. Setup lives
in `my-t3n-app/` (see `T3_PROGRESS.md`); keys stay in `my-t3n-app/.env` (mode
600, git-ignored) and are never printed or sent to the browser. Local demo
commands share `agents/.local-attester-key` (mode 600, git-ignored); production
must set `T3_TERMINAL_ATTESTER_API_KEY`.

**Stage C.2.5 status (2026-12-24):** the independent Stage C.2.4 audit found a
duplicate-funding race and a live revocation path that Stage C.2.3 missed.
Stage C.2.5 fixes both in local code and mocked tests: funding is reserved in one
SQLite `BEGIN IMMEDIATE` transaction and a completed funding blocks any further
funding for that agent; **live revocation is disabled on every path** (HTTP, CLI,
internal), so a resolved SDK delete call never marks an agent revoked. Activity
logs no longer gate funding, and SDK funding success is reported as
`ledgerVerification: "unverified"`.
**No live T3 call, admin session init, creation, funding, grant, deletion, probe,
check, or invocation has been made**, and the live pilot has not started. The
**mock T3 client remains the default**. Live mode is fail-closed and requires an
explicit enable flag, pilot wallet allowlist, exact IDs/contract/version,
protected verifier DID, and a separate single-use approval gate for every live
action. Installed SDK 5.49.0 has no authoritative lookup for an org-funded
transfer or deletion. Therefore `confirm_funded` and `confirm_not_funded` are
disabled for `submitted`/`ambiguous` funding, and `confirm_deleted` is disabled;
those intents stay unresolved and block retry, and revoked agents stay
`revoke_pending`. `succeeded` funding accepts only the matching successful SDK
`fund_agent` operation and sequence; activity is correlation evidence only.
Revocation listing preserves `unclassified` and fails closed on incomplete or
inconsistent data. Raw `LiveOnboardingT3` was removed from `t3/dist`; legacy
helpers always fail closed; the trusted agents package is the only intended
live boundary. `my-t3n-app/quickstart.ts` is unsafe and requires two explicit
flags before any SDK call. Tests (Windows 11): workspace 138 of 140 pass
(agents 75/77, sdk 21, cre 13, t3 10, ens 5, web 5, x402-mw 5, erc8004 3, mcp 1),
Foundry 21/21, build and typecheck exit 0. The 2 failures assert POSIX file mode
600, which Windows does not enforce. Read `T3_SECURITY_REVIEW.md` Sections 17–21 and
`T3_TEST_PLAN.md` Sections 4–8. Package boundaries and approval gates are local
controls; they do not protect against a fully compromised host process. Public
user testing and the live pilot are not approved yet. Live-operation readiness:
creation, funding, delegation, vault check, and activity verification are
Unverified; revocation is Disabled.

### Verified-wallet onboarding

1. Connect a browser wallet and sign the server nonce (`POST /auth/nonce`, then
   `POST /auth/verify`). The API verifies the EIP-191 signature and sets an
   HttpOnly, SameSite=Lax, Secure-by-default session cookie. State-changing
   requests need the session's `x-csrf-token` (`POST /auth/csrf` returns a fresh
   token after reload).
2. The session identifies a **verified wallet**: a wallet address that signed a
   login nonce. It is not KYC, does not prove a human identity, and does not
   bind the wallet to a person.
3. `POST /agent/provision` creates the wallet's agent through the mock T3
   client. There is one agent per wallet. Login and page views never create an
   agent. The agent key is encrypted at rest (AES-256-GCM) and never returned to
   the browser or passed to child processes.
4. `POST /agent/check` runs a **fixed-rule check** against the existing tenant
   vault record. It is not KYC and not a settlement verdict. The mock returns no
   real credit data; credit usage is shown as unknown when not reported.
5. `POST /runs` (idempotency key required), `GET /runs/:runId/activity` (SSE),
   and `POST /runs/:runId/demo` run `honest`, `bad`, and `confidential` demos
   bound to the owner session.
6. `POST /agent/revoke` revokes the wallet's **mock** agent. For a live agent it
   is disabled: it makes no T3 call, returns 503 `live_revocation_disabled`, and
   only deactivates the agent locally (`revoke_pending`, not deleted).
   `POST /auth/logout` ends the session.

### Proofs and metrics

- Proofs are **private by default** and readable only by the owner session.
  `POST /proof/:paymentId/share` creates an explicit share token (random 32
  bytes, stored hashed, expiring). `POST /proof/:paymentId/share/revoke`
  revokes one token or all active shares. Share links can be read without a
  cookie. New runs use `verifierDid: ""`; share text says "recorded" for
  `held` and "settled" only for `released`/`refunded`.
- `GET /metrics` returns metrics v2 counts. Demo, local-test, audit, and legacy
  events go to `adoption.excludedEvents`. Genuine users are distinct hashed
  user IDs with a successful production `t3_agent_check`. The legacy
  `agents/.metrics.jsonl` file is not modified and is excluded from v2
  adoption counts.

### Demo rules and limitations

- The **confidential** preset runs the buyer flow with `autoResolve: false`, so
  escrow stays `held`. The local attester checks the buyer's actual spec and
  response hashes, binds them with `paymentId`, and returns an unsigned local
  receipt (`receiptType: local-unsigned-hash`, `signed: false`). No escrow
  release happens merely because this preset was selected.
- The safe dispute path is CRE + local attester: the attester requires the
  committed hashes, rejects mismatches with 422, and never uses fixed KYC rules
  as a delivery verdict. `T3_TERMINAL_VERIFIER_BACKEND=t3` returns HTTP 503; it
  does not fall back.
- The attester requires bearer auth on all routes except `/health`. Missing or
  wrong credentials return 401; malformed requests 400; missing evidence 404.
- **T3 does not verify service delivery, does not authorize settlement, and
  does not prove a human's identity.** Terminal 3 `check` is a fixed-rule check
  on the tenant vault record only. CRE + `Verifier` remain the settlement
  authority.
  - `T3_TERMINAL_T3_BACKEND` defaults to `mock`; the mock calls no T3. Live mode
    requires explicit pilot configuration and per-action approval gates; see
    `.env.example` and `T3_SECURITY_REVIEW.md` Sections 18–19. Live browser
    actions need an `x-t3-approval-nonce` header and are intended for the
    operator workflow, not automatic UI follow-ups. HTTP routes and MCP child
    processes cannot import raw SDK mutation helpers; no gated bridge is
    exported.
  - Activity logs cannot prove funding, deletion, or settlement. A successful SDK
    funding call is not an independently verified ledger transfer.
- Cost figures in the docs are estimates from earlier runs, not
  measured current costs (examples: admin session init about 400 credits per
  API process; one grant about 90.1 tenant credits; one check under about 1.25
  credits with exact cost unknown; per-agent usage `unknown`).
- Run **one API process per SQLite database**. SQLite transactions protect
  budgets, idempotency, and creation slots; in-process locks for runs and
  checks do not coordinate across processes.
- CSRF residual: `POST /auth/csrf` returns a token for a cookie session without
  requiring the CSRF header. It relies on SameSite=Lax, the CORS allowlist, and
  browser origin rules. Do not deploy on a shared parent domain with untrusted
  subdomains.
- The MCP child process receives `T3_TERMINAL_ATTESTER_API_KEY` (a scoped evidence
  key, not a T3 key). Wallet private keys are no longer passed to MCP or seller
  children.
- Unresolved: unsigned local attestation, CRE forwarder/owner trust, unchanged
  escrow risks, attester evaluate replay/rate limits, live CRE/Arc testnet run,
  no root LICENSE.

```bash
# Current checks
forge test && pnpm build && pnpm typecheck && pnpm -r --if-present test

# Local stack (mock T3, local HTTP dev cookies)
T3_TERMINAL_ENV=local-test T3_TERMINAL_ALLOW_INSECURE_COOKIES=1 pnpm demo:web-api
pnpm dev:web
# Open http://127.0.0.1:5173 and sign in with a wallet

# Public endpoints
curl -sS http://127.0.0.1:8788/health
curl -sS http://127.0.0.1:8788/metrics
```

## Operating the stack

Run the standalone seller API or the bare local contract flow:

```bash
pnpm demo:seller
forge script contracts/script/LocalFlow.s.sol:LocalFlow
```

Register the configured agent and principal ENS subnames through the Name
Wrapper, register the seller in the ERC-8004 Identity Registry (then put the
printed `agentId` in `ERC8004_AGENT_ID`), and run the reputation mirror:

```bash
pnpm principal:register:buyer
pnpm principal:register:seller
pnpm ens:register
pnpm identity:register
pnpm --filter @t3-terminal/agents mirror
```

By default, each agent signs for its own persistent principal. Set
`PRINCIPAL_SPONSOR_PRIVATE_KEY` before both principal registration commands to
make the buyer and seller share one sponsor identity. Copy the seller command's
printed `principalId` into `ERC8004_PRINCIPAL_ID` before running
`pnpm identity:register`.

The mirror writes `SELLER_X402_ENDPOINT` to ENS `agent.x402` records and
ERC-8004 feedback. When omitted, it derives the endpoint by appending `/data`
to `SELLER_BASE_URL`. Set `MIRROR_AGENT_ADDRESS` to the agent represented by
`ENS_AGENT_NAME` and `ERC8004_AGENT_ID`; it falls back to `SELLER_AGENT_ADDRESS`.
Set `ENS_PRINCIPAL_NAME` to mirror the registered principal's counters and link
the agent's `agent.principal` record to that name. Set `ENS_RPC_URL` and
`ENS_CHAIN_ID` when ENS writes live on a different network than Arc.

## Deploy

```bash
cp .env.example .env
set -a
source .env
set +a
pnpm live:check
forge script contracts/script/Deploy.s.sol:Deploy \
  --rpc-url "$ARC_RPC_URL" \
  --broadcast
```

`pnpm live:check` reads `.env` plus shell overrides and reports missing or
invalid live-run prerequisites without printing secret values. Copy the emitted
`Deployed(escrow,reputation,verifier,principalVerifier)` addresses back into
`.env`, then source it again before running registration or deployment commands.

Required secrets stay in `.env`: `DEPLOYER_PRIVATE_KEY`, funded buyer/seller
keys, and `T3_TERMINAL_ATTESTER_API_KEY`. Required public CRE configuration
includes `CRE_FORWARDER_ADDRESS` and `CRE_WORKFLOW_OWNER_ADDRESS`. When
`PRINCIPAL_VERIFIER_ADDRESS` is omitted, `Deploy.s.sol` creates the default
wallet-signature principal verifier. Set it only to use a custom verifier such
as the optional World ID adapter.
For a minimal testnet demo, use two unique wallets: a buyer and an operator.
The operator's testnet-only key can be reused for `SELLER_PRIVATE_KEY`,
`DEPLOYER_PRIVATE_KEY`, `MIRROR_PRIVATE_KEY`, `ENS_REGISTRAR_PRIVATE_KEY`, and
`ERC8004_PRIVATE_KEY`. The seller address is derived from its key unless
`SELLER_AGENT_ADDRESS` overrides it. Never reuse a production wallet key.
Set `BUYER_PRIVATE_KEY`, `SELLER_PRIVATE_KEY`, `T3_TERMINAL_ESCROW_ADDRESS`,
`REPUTATION_ADDRESS`, `ARC_USDC_TOKEN_NAME`, `ARC_USDC_TOKEN_VERSION`, and
`SELLER_PRICE_USDC` to make the MCP buyer sign EIP-3009 payment
authorizations, release or dispute on chain, and read live reputation.
Set `ENS_PUBLIC_RESOLVER_ADDRESS`, `ENS_AGENT_NAME`, and `ENS_PRINCIPAL_NAME`
to make `t3-terminal_discover` read the seller score, x402 endpoint, and trust
badge from ENS text records before buying.
Set `ENS_NAME_WRAPPER_ADDRESS` and `ENS_REGISTRAR_PRIVATE_KEY` to register
those subnames first; `ENS_RPC_URL` and `ENS_CHAIN_ID` also control ENS
registration, mirroring, and `t3-terminal_discover` reads.

The CRE workflow targets Chainlink's private registry, so its report author is
the CRE organization owner address and no linked Ethereum-mainnet key is
required. This command exposes the derived organization owner in its debug
output:

```bash
cre workflow hash cre \
  -T production-settings \
  --config config.json \
  --wasm dist/workflow.wasm \
  --verbose
```

Use that address for `CRE_WORKFLOW_OWNER_ADDRESS` before deploying the
immutable verifier.

World ID is not required for the full escrow demo. To require unique-human proof
instead of wallet sponsorship, deploy the World ID v4 adapter before the main
contracts:

```bash
forge script contracts/script/DeployWorldIdAdapter.s.sol:DeployWorldIdAdapter \
  --rpc-url "$ARC_RPC_URL" \
  --broadcast
```

Set `WORLD_ID_V4_VERIFIER_ADDRESS`, `WORLD_ID_ACTION`, and `WORLD_ID_RP_ID`
for that script, then copy the emitted adapter address into
`PRINCIPAL_VERIFIER_ADDRESS` before running `Deploy.s.sol`. The SDK exports
`worldIdAction`, `worldIdRegistrationSignalHash`, and
`encodeWorldIdV4RegistrationProof` to produce the `principalProof` bytes
accepted by `t3-terminal_register_agent`.

## Packages

- `contracts`: escrow, verifier, two-tier reputation, Foundry tests, deploy script.
- `sdk`: buyer helpers, local demo state, contract ABIs, Arc config.
- `x402-mw`: official x402 v2 Hono lifecycle with a T3 Terminal escrow scheme and facilitator.
- `mcp`: T3 Terminal MCP server tools, resources, and prompt.
- `agents`: demo API and onboarding API (SQLite store, wallet sessions, encrypted agent keys, mock T3 client default, approval-gated live adapter and operator workflow), plus buyer and seller demo scripts.
- `cre`: CRE workflow using Confidential HTTP and Arc log triggers.
- `ens`: ENS text-record and trusted-subname helpers.
- `erc8004`: Identity Registry agent-card and Reputation Registry feedback helpers.
- `t3`: Terminal 3 client, disabled settlement verdict guard, version check, serialized credit helpers, and the approval-gated live bridge (legacy visitor/ungated live helpers are disabled in live pilot mode).
- `web`: Vite dashboard with wallet sign-in, agent provisioning and check, proof sharing, metrics, and the honest, bad, and confidential scenarios.

## Verified External Constants

- Arc Testnet RPC: `https://rpc.testnet.arc.network`
- Arc Testnet chain ID: `5042002`
- Arc USDC ERC-20 interface: `0x3600000000000000000000000000000000000000`
- Arc EURC: `0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a`
- x402 TS packages: `@x402/core`, `@x402/fetch`, `@x402/hono`, `@x402/evm` at `2.15.0`
- MCP TS SDK: `@modelcontextprotocol/sdk` at `1.29.0`
- Optional World ID package: `@worldcoin/idkit-core` at `4.1.8`
- Chainlink CRE SDK: `@chainlink/cre-sdk` at `1.11.0`
- ERC-8004 Arc Testnet registries: Identity `0x8004A818BFB912233c491871b3d84c89A494BD9e`, Reputation `0x8004B663056A597Dffe9eCcC1965A193B7388713`
