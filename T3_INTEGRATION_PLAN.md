# T3 Terminal T3 Integration Plan

Audit date: 2026-12-20. Scope: audit and design only. No integration code was written.

## 0. Repository baseline (evidence first)

| Item | Finding |
|---|---|
| Working directory | `/Users/admin/Downloads/T3 Terminal-main` |
| Git state | **Not a Git repository** (`git status` -> `fatal: not a git repository`). No branch, commit hash, or remote exists, so branch `t3-integration-audit` could not be created without initialising a new repo. No user work was touched. |
| Upstream | Source is the public project `github.com/EdwardJXLi/T3 Terminal` per the mission. No git metadata is present locally to confirm a clone/fork relationship. |
| Licence | **No `LICENSE`, `COPYING`, or `NOTICE` file exists.** Solidity files carry `SPDX-License-Identifier: MIT` headers only. Licence status is unresolved until the upstream author confirms. Do not redistribute or publish derivatives before permission is obtained. Keep existing author attribution (README, PLAN.MD). |
| Dependency install | `pnpm install --frozen-lockfile` added `node_modules/` only (ignored by `.gitignore`). No source files changed. |
| Missing pieces found | No `skills/` directory (referenced in `PLAN.MD`), no Dockerfile, no CI/CD workflows, no threat model, no LICENSE. |

## 1. Objectives

Preserve T3 Terminal's verified escrow and Chainlink CRE settlement path. Add Terminal 3 (T3) only where it gives real security value:

- T3 DID identity for buyer, seller, verifier, and principal/owner.
- T3 member delegation for scoped permissions and egress control.
- T3 secrets map for API credentials and verification inputs.
- T3 TEE contract for confidential delivery verification.
- T3 activity log and signed usage report for auditable records and genuine credit metrics.
- Keep CRE + `Verifier` as the on-chain settlement authority until an equally strong replacement is proven. T3 does **not** currently document a per-verdict signed receipt that a contract can verify on-chain (see `T3_SECURITY_REVIEW.md`).

## 2. Existing architecture (verified from source)

| Package | Responsibility | Entry points | Key dependencies | Evidence |
|---|---|---|---|---|
| `contracts/` | Escrow, CRE report verifier, two-tier reputation, principal verifiers | `src/T3TerminalEscrow.sol`, `src/Verifier.sol`, `src/Reputation.sol`, `src/WalletPrincipalVerifier.sol`, `src/WorldIdVerifierAdapter.sol` | Solidity 0.8.24, Foundry, no external libs (`contracts/lib` absent; tests use custom `TestBase.sol`) | `contracts/src/*.sol` |
| `sdk/` | Buyer client, EIP-3009 signing, hashing, chain reads, principal helpers | `src/index.ts` -> `client.ts`, `hash.ts`, `eip3009.ts`, `payment.ts`, `onchain.ts`, `config.ts` | viem, `@x402/core`, `@t3-terminal/ens` | `sdk/src/client.ts` (635 lines) |
| `x402-mw/` | x402 v2 Hono middleware with `t3-terminal` scheme and local facilitator | `src/index.ts` -> `t3Terminal402()`, `createEscrowSettlementHook()`, `createEscrowDeliveryHook()` | `@x402/core`, `@x402/hono`, viem | `x402-mw/src/index.ts` |
| `mcp/` | MCP server exposing 7 tools, 3 resources, 1 prompt over the SDK | `src/server.ts` (`createServer()`) | `@modelcontextprotocol/sdk` 1.29.0, zod, viem | `mcp/src/server.ts` |
| `agents/` | Demo buyer, seller, local services, web demo API, ENS/ERC-8004 mirror, deployment helpers | `src/runDemo.ts`, `runChainDemo.ts`, `runLiveDemo.ts`, `runTwoSellerLiveDemo.ts`, `demoApi.ts`, `seller.ts`, `buyer.ts`, `mirror.ts` | `@t3-terminal/*`, MCP SDK, Hono, viem | `agents/src/*.ts` |
| `cre/` | CRE dispute workflow, evidence/attester HTTP service, Confidential AI client | `src/workflow.ts`, `src/attester.ts`, `src/confidentialAi.ts`, `src/evidence.ts` | `@chainlink/cre-sdk` 1.11.0, Hono, zod, viem | `cre/src/*.ts` |
| `ens/` | ENS text records, wrapped subnames, trust badge helpers | `src/index.ts` | viem | `ens/src/index.ts` |
| `erc8004/` | Identity Registry card + Reputation Registry feedback helpers | `src/index.ts` | viem | `erc8004/src/index.ts` |
| `web/` | Vite/React dashboard for honest and bad scenarios + live Arc event watch | `src/App.tsx`, `src/chain.ts` | React 19, viem, lucide-react, `@t3-terminal/sdk` | `web/src/App.tsx` (482 lines) |

### Verified end-to-end flow (local/chain demos)

1. Buyer agent (`agents/src/buyer.ts`) connects to the MCP server and calls `t3-terminal_discover`, `t3-terminal_get_reputation`, `t3-terminal_purchase`, `t3-terminal_inspect_delivery`, then `t3-terminal_release` or `t3-terminal_dispute`.
2. `T3TerminalClient.purchase()` computes `paymentId` from buyer, seller, amount, window, `specHash`, validity, salt (`sdk/src/hash.ts:hashDealAuthorization`; `T3TerminalEscrow.sol:120 computeDealId`), signs an EIP-3009 `ReceiveWithAuthorization` with `nonce = paymentId` (`sdk/src/eip3009.ts`), and sends it to the seller.
3. Seller middleware (`x402-mw/src/index.ts:t3Terminal402`) verifies scheme/amount/terms/signature (`T3TerminalFacilitator.verify`, L231), calls `onSettle` -> `T3TerminalEscrow.open` (L76), and after the response calls `onDelivered` via `server.onAfterSettle` (L84) -> `markDelivered` (L135).
4. Buyer publishes spec and response evidence via HTTP PUT to the attester (`sdk/src/client.ts:publishEvidence`; `cre/src/attester.ts:65`).
5. Buyer releases early or disputes on-chain (`T3TerminalEscrow.sol:144`, `:156`).
6. On `Disputed`, the CRE workflow (`cre/src/workflow.ts:56 onDisputed`) reads `specHash`/`responseHash` from the escrow (`:112`), POSTs to `/t3-terminal/evaluate` with a vaulted bearer secret (`:76`, `:98`).
7. Attester loads evidence, recomputes hashes, rejects mismatch (422) (`attester.ts:84-95`), judges with keyword heuristic or optional Confidential AI (`:104`, `confidentialAi.ts`), and returns `{deliveredOk, attestation, ...}`. `attestation` is `keccak256(JSON)` (`attester.ts:248`), **not a signature**.
8. CRE encodes `(id, deliveredOk, attestation)` into a report and calls `Verifier.onReport` via the forwarder (`workflow.ts:63`). `Verifier.onReport` checks `msg.sender == forwarder` and the metadata workflow owner (`Verifier.sol:47-52`), requires non-empty attestation (`:66`), emits `ReportSubmitted`, and calls `escrow.resolve(id, deliveredOk)` (`:68`).
9. Escrow pays seller (if `deliveredOk`) or refunds buyer, and records reputation for agent and principal (`T3TerminalEscrow.sol:166-183`; `Reputation.sol:68`).
10. ENS mirror writes `t3-terminal.*` text records; ERC-8004 feedback uses `giveFeedback` (`ens/src/index.ts`, `erc8004/src/index.ts`). Live-only; not exercised in this audit.

## 3. T3 integration scope (short form; full evidence in `T3_SECURITY_REVIEW.md`)

| Capability | Status | Use in T3 Terminal |
|---|---|---|
| Wallet auth + encrypted session (`T3nClient.handshake()/authenticate()`, `@terminal3/t3n-sdk` 5.49.0) | VERIFIED | Backend service login, tenant setup |
| Agent DID `did:t3n:<40 hex>` (`t3n whoami`, org `agent create`) | VERIFIED | Buyer/seller/verifier/principal identity |
| DID resolution (public `GET /api/did/<did>`, `GET /api/agent-card/<did>`) | VERIFIED (read-only) | Deal-to-DID binding, display |
| Member delegation grants (function, scopes, `allowed_hosts`, `window`) | VERIFIED | Restrict verifier agent to one contract function; no direct data access |
| Secrets map `z:<tid>:secrets` + TEE contract reads + org secrets | VERIFIED | Attester API key, delivery spec/response evidence |
| TEE contract execution (WASM in Intel TDX, trust anchor verification) | VERIFIED | Host confidential delivery checker |
| Activity log (`getActivityLog`, `getAuditEvents`, `exportActivityLog`) | VERIFIED | Policy decisions, audit records |
| Credits/usage (`getBalance`, `getUsage`, signed `getOrgUsageReport`) | VERIFIED | Real T3 credit burn metric |
| Spending controls for USDC/x402 | UNSUPPORTED (only T3 credits are metered; no per-tx USDC cap in T3) | Enforce spend cap in T3 Terminal SDK/MCP |
| Policy mandates (`getMandate`/`setMandate`, `tee:flows`) | PARTIALLY VERIFIED (SDK types only) | Future approval rules |
| Signed per-verdict attestation consumable on-chain | PARTIALLY VERIFIED / NOT AVAILABLE | **Keep CRE for settlement**; T3 holds confidential inputs and returns verdict to attester/CRE |

## 4. Package-level changes (all proposed, not executed)

### New package: `t3/` (`@t3-terminal/t3`) — keep integration separate

| Module | Responsibility | Depends on | Required tests |
|---|---|---|---|
| `src/client.ts` | Build `T3nClient` with `resolveTrustAnchor("testnet")`, `loadWasmComponent()`, env key; never log secrets | `@terminal3/t3n-sdk` | unit: refuses missing trust anchor, redacts key |
| `src/identity.ts` | Resolve/verify `did:t3n`, bind DID to deal participant, expose owner | `t3n` client, `sdk` | DID format, mismatch rejection |
| `src/delegation.ts` | Create/read grants (`updateMemberDelegation`, `fanOutGrant`, `readOnlyScopes`) | `t3n` client | grant shape, revoke, host allowlist |
| `src/secrets.ts` | Seed `z:<tid>:secrets` via `tenant.executeControl("map-entry-set", ...)`; no plaintext return | `TenantClient` | no secret in logs/errors |
| `src/verification.ts` | Invoke T3 TEE verification contract with `paymentId`, `specHash`, `responseHash`; parse verdict | `@t3-terminal/t3` + TEE contract | same verdict contract as local attester |
| `src/audit.ts` | Read `getActivityLog` / `getAuditEvents`; append policy record | `t3n` client | paging, org scoping |
| `src/metrics.ts` | Persist counters and read `getBalance`/`getUsage` deltas | local store | idempotency, no double count |

### Existing packages

- `contracts/`: **no change in Phases 1-3.** Phase 4 only after T3 provides a verifiable receipt; otherwise no change. Keep `Verifier.sol` and `T3TerminalEscrow.sol` interfaces unchanged.
- `cre/`: add optional T3 adapter behind `T3_TERMINAL_VERIFIER_BACKEND=local|t3`. Keep `/t3-terminal/evaluate` contract. Add optional `verifierIdentity` field. CRE stays the only caller of `Verifier.onReport`.
- `sdk/`: add optional `t3` identity fields to `DealSnapshot`/`DiscoveryResult`; add client-side spend cap check (`maxPrice`, daily budget) before signing EIP-3009. Do not change existing method signatures.
- `x402-mw/`: attach buyer/seller DID headers (`x-t3-terminal-buyer-did`, `x-t3-terminal-seller-did`) and verify DID matches configured identity when enabled. Keep offer fields unchanged.
- `mcp/`: add `t3-terminal_policy_status` and `t3-terminal_verification_receipt` read tools; existing 7 tools remain stable.
- `agents/`: add presets and metrics recorder (see Section 8). `demoApi.ts` routes stay compatible.
- `web/`: add third preset button, metrics panel, and Share Proof button (Section 8). No redesign.
- `ens/` and `erc8004/`: mirror `did:t3n` as optional text record / metadata; existing keys unchanged.

## 5. New API contracts

- `POST /demo/preset/:preset` where preset in `honest | bad | confidential`. Returns current `LocalDemoResponse` shape plus `identity: { buyerDid, sellerDid, verifierDid, ownerDid }`, `verification: { backend, result, receiptHash }`, `metricsEventId`.
- `GET /metrics` returns JSON:
  `{ generatedAt, uniqueDids, confidentialVerificationsRun, escrowsReleased, escrowsRefunded, t3CreditsConsumed, source: "persisted-demo-store" }`.
- `GET /proof/:paymentId` returns a zero-leak receipt:
  `{ paymentId, verdict, status, specHash, responseHash, buyerDid, sellerDid, verifierDid, timestamp, shareText }`.
- `@t3-terminal/t3` TS exports: `createT3Client`, `resolveAgentDid`, `bindDealIdentity`, `grantVerifierAccess`, `seedSecret`, `runT3Verification`, `readAuditPage`, `readCreditUsage`.
- TEE contract function (Rust/WASM, Phase 3): `verify_delivery(input: { payment_id, spec_hash, response_hash, evidence_ref }) -> { delivered_ok, spec_hash, response_hash, reason_code }`.

## 6. Implementation phases (proposed; do not execute yet)

| Phase | Work | Complexity | Dependencies | Risks | Acceptance criteria |
|---|---|---|---|---|---|
| 0 — Baseline | Fix build-order typecheck script; verify licence; record commit | Low | Upstream author | No Git metadata; licence unknown | Clean typecheck from fresh install; licence written or documented as blocked |
| 1 — T3 identity | Auth client, DID create/resolve, bind buyer/seller/verifier/owner DID to deal record | Medium | T3 claim key + org | Testnet credits; DID cannot be derived locally | Each deal shows four DIDs; DID resolver/agent card returns matching owner |
| 2 — Permissions + secrets | Grants for verifier function + allowed hosts; seed attester key in `z:<tid>:secrets`; client spend cap | Medium-High | Phase 1, TEE/tenant setup | Grant replaces whole policy; only `read` scope enforced | Unauthorized function/host denied (`function_not_delegated`, `egress_denied`); key never in logs/prompts/bundles |
| 3 — Confidential verification | TEE contract compares spec/response; CRE attester calls T3 backend; hashes bound; no silent heuristic fallback by default | High | Phase 2, Rust/WASM toolchain | T3 verdict not signed for chain; AI still not proof | Same verdict in honest/bad; wrong hash rejected; T3 receipt stored off-chain |
| 4 — Escrow integration | Keep CRE -> `Verifier`; require report includes `specHash`/`responseHash`; add dispute timeout/escape design review; adversarial tests | High | Phase 3, contract review | Changing contract risks existing security | No regression in 21 Foundry tests; forged report tests pass; no way to resolve with wrong hashes |
| 5 — Dashboard + traction | Presets, `/metrics`, Share Proof on X, DID/audit visibility | Medium | Phases 1-3 | Fake traction risk; credits cost | Real unique `did:t3n` per visitor; counters from persisted events; no secrets in share text |

## 7. Environment variables (additions; never commit values)

| Name | Secret | Used by | Required | Placeholder |
|---|---|---|---|---|
| `T3N_API_KEY` | Yes | `t3/` tenant/organisation admin | Phase 1+ | `0x<dev_key_from_claim_page>` |
| `T3N_ENV` | No | `t3/` | Optional (`testnet`) | `testnet` |
| `T3N_ORG_DID` | No | `t3/` | Phase 1+ | `did:t3n:<40hex>` |
| `T3N_OWNER_DID` | No | identity binding | Optional | `did:t3n:<40hex>` |
| `T3N_BUYER_AGENT_DID` / `T3N_SELLER_AGENT_DID` | No | identity | Optional | `did:t3n:<40hex>` |
| `T3N_VERIFIER_AGENT_DID` | No | verifier | Phase 2+ | `did:t3n:<40hex>` |
| `T3N_VERIFIER_API_KEY` | Yes | verifier `invoke()` | Phase 2+ | `t3n_key_<id>.<secret>` |
| `T3N_VERIFY_CONTRACT_ID` | No | verifier | Phase 3+ | `z:<tid>:verify` |
| `T3N_VERIFY_CONTRACT_VERSION` | No | verifier | Phase 3+ | `0.1.0` |
| `T3_TERMINAL_VERIFIER_BACKEND` | No | `cre/` | Optional (`local`) | `t3` |
| `T3_TERMINAL_METRICS_PATH` | No | metrics store | Optional | `agents/.metrics.json` (gitignore) |
| `VITE_T3_ENABLED` | No | web | Optional | `false` |

Existing `.env.example` already covers `T3_TERMINAL_ATTESTER_API_KEY`, `CONFIDENTIAL_AI_API_KEY`, wallet keys, contract addresses. Do not add T3 vars until implementation starts.

## 8. Terminal 3 Build+Scale grant rubric (minimal surface area)

### 80% Traction: unique DIDs + real T3 credit burn

**Where to add 3 one-click presets**

- UI buttons: `web/src/App.tsx` header `.actions` block (currently lines 145-151 with `Honest` and `Bad`). Add `Confidential` using the same `run()` handler; rename handler to `runPreset(preset)` while keeping `run("honest"|"bad")` working.
- API: `agents/src/demoApi.ts` add `POST /demo/preset/:preset` next to existing `POST /demo/:mode` (line 52). Presets:
  1. `honest` — existing good seller + release (keep `POST /demo/honest`).
  2. `bad` — existing bad seller + t3-terminal (keep `POST /demo/bad`).
  3. `confidential` — confidential spec/API check: run a T3 TEE verification contract on a demo spec + API response using a sealed credential and return verdict + hashes; no secrets in response.
- Visitor identity without a wallet: on first preset click, backend creates a unique org-owned T3 agent (`createAgent(orgDid, name, { initialCredits })` or `t3n agent create`), reads its DID via `t3n whoami` / `discoverWhoami`, and keeps the agent API key server-side only. The visitor gets a public `did:t3n:...` and no wallet. Prerequisite: the T3 Terminal org must already hold test credits (the docs state a new org starts at zero and only a cluster operator can top it up, so claim developer credits first). This is a design requirement, not an implemented feature.
- Each preset run must finish under 20 seconds. Reuse local services; add a timeout and return partial state on timeout.
- Persist one event per run in `agents/src/metricsStore.ts` (file path from `T3_TERMINAL_METRICS_PATH`, gitignored, JSONL or SQLite): `{ runId, preset, did, verdict, escrowStatus, creditChargeDelta, timestamp }`. Credit burn comes from `T3nClient.getUsage({ kinds: ["charge"] })` before/after, or `SessionUsageReportClient.getOrgUsageReport` for aggregate org burn. Do not count failed or synthetic runs as real traction.

**`/metrics` dashboard**

- Add `GET /metrics` to `agents/src/demoApi.ts` (JSON) and a small section in `web/src/App.tsx` (or `/metrics` route) that polls it every few seconds. Counters from persisted store only:
  - `uniqueDids` = distinct `did:t3n:*` values that completed a preset;
  - `confidentialVerificationsRun` = runs where preset `confidential` completed a T3 verification contract call;
  - `escrowsReleased` / `escrowsRefunded` = terminal escrow statuses observed;
  - `t3CreditsConsumed` = summed charge deltas from T3 usage feed (label unit: base units, 1 credit = 1,000,000).
- Show `source` and `generatedAt` so the panel is provably backed by stored records, not static numbers.

### 20% Visibility: Share Proof on X

- Add button `Share Proof on X` in `web/src/App.tsx` inside the escrow/receipt area, enabled only when `state.status` is `released` or `refunded`. It opens `https://twitter.com/intent/tweet?text=<encoded>`.
- `shareText` is built from public fields only: short `paymentId`, verdict, status, short `specHash`/`responseHash`, public buyer/seller/verifier `did:t3n` values, and `@terminal3io`. Never include spec text, response text, API keys, attestation secrets, or private env values.
- Backend helper: `GET /proof/:paymentId` returns the sanitized summary; the web button uses it when T3 fields exist, otherwise falls back to current local state fields only.

## 9. Migration strategy

1. Land `t3/` as an independent workspace package with feature flag off by default.
2. Keep all existing scripts, env vars, contract ABIs, MCP tool names, and x402 offer fields unchanged.
3. Additive fields only; no data migration for local demo state.
4. CRE remains the settlement caller of `Verifier.onReport` through Phases 1-3.
5. Any Phase 4 contract change needs a new security review and must keep a working CRE fallback.
6. Preserve README attribution and add a "T3 integration" section that links these documents.

## 10. Acceptance criteria (overall)

- Existing baseline remains green: `forge test` 21/21, `pnpm -r typecheck`, `pnpm -r build`, `pnpm -r --if-present test`, local and chain demos return expected statuses.
- No secret appears in logs, frontend bundle, MCP tool output, or blockchain calldata.
- A forged/unauthenticated verification result cannot resolve a deal.
- T3 integration can be turned off without breaking the original CRE path.
- `/metrics` shows real persisted counts and T3 credit deltas; every count traces to a stored event.
- Licence clarifications resolved before any public redistribution.
