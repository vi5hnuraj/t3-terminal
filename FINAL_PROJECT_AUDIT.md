# T3 Terminal — Final Project Audit (DoraHacks Submission Prep)

Date: 2026-12-23
Scope: `/Users/admin/Downloads/T3 Terminal-main`
Mode: audit only. No rewrite, no new features, no T3 org/agent/contract creation, no deploy/push.
Evidence rule: only results actually executed in this audit are marked PASS. Anything else is marked NOT TESTED.

## 0. What changed in this audit

| File | Change | Reason |
|---|---|---|
| `.env.example` | Rewritten with grouped comments, accurate placeholders, and the active variables that were missing from the template. Removed the first line `[TEMPLATE]`. Removed `ARC_EXPLORER_URL`. | Template had no consumers for `ARC_EXPLORER_URL`, and it was missing demo API security limits, local key path, seller port/mode, chain demo ports, live demo timeouts, and the T3 variable names. |
| `.gitignore` | Added `agent-vault-starter/target/`, `*.tsbuildinfo`, `.freebuff/`, `.cloud-attachments/`. | Target folder is 325 MB of Rust build output. Tool state folders are local only. |
| `sdk/package.json` | Removed unused dependency `zod`. | No import in `sdk/src` or `sdk/test`. |
| `t3/package.json` | Removed unused dependency `viem`. | No import in `t3/src` or `t3/test`. |
| `x402-mw/package.json` | Removed unused dependency `@x402/evm`. | No import in `x402-mw/src` or `x402-mw/test`; `@x402/core` and `@x402/hono` do not require it at runtime. |
| `pnpm-lock.yaml` | Updated by `pnpm install --offline` after the dependency removal. | Keep lockfile in sync. |

No application logic was changed. Only `agents/.metrics.jsonl` (6 audit events appended) and `agents/.t3-visitors.json` (5 new visitor label DIDs from normal demo flows) changed as runtime state. Both are git-ignored.

---

## 1. Project architecture

### 1.1 Components

| # | Component | Directory | Entry point | Key env vars | Dependencies | Status |
|---|---|---|---|---|---|---|
| 1 | Dashboard (frontend) | `web/` | `web/src/main.tsx` → `web/src/App.tsx`, `web/src/chain.ts` | `VITE_T3_TERMINAL_DEMO_API_URL`, `VITE_ARC_RPC_URL`, `VITE_ARC_WS_URL`, `VITE_T3_TERMINAL_ESCROW_ADDRESS`, `VITE_REPUTATION_ADDRESS` | React 19, Vite 8, Tailwind 4, lucide-react, `@t3-terminal/sdk`, viem | Active. One page, no router. 3 preset buttons + reset, metrics panel, transaction firehose, proof share button, optional direct Arc event watcher. |
| 2 | Demo API (backend) | `agents/` | `agents/src/demoApi.ts` (`pnpm demo:web-api`) | `T3_TERMINAL_DEMO_API_PORT`, `T3_TERMINAL_ALLOWED_ORIGINS`, `T3_TERMINAL_SESSION_TTL_MS`, `T3_TERMINAL_RATE_LIMIT_*`, `T3_TERMINAL_SESSION_CREDIT_QUOTA_BASE_UNITS`, `T3_TERMINAL_IDEMPOTENCY_TTL_MS`, `T3_TERMINAL_METRICS_PATH`, `T3_TERMINAL_VISITORS_PATH` | Hono, `@hono/node-server`, `@t3-terminal/t3`, `@t3-terminal/sdk` | Active. Routes: `GET /health`, `POST /session`, `GET /activity` (SSE, auth), `POST /demo/preset/:preset` (auth + `X-Idempotency-Key`), `GET /metrics`, `GET /proof/:paymentId`. |
| 3 | Buyer agent | `agents/` | `agents/src/buyer.ts` (`runBuyer`) driven by `demoApi.ts` or `runDemo.ts` | `BUYER_PRIVATE_KEY`, `BUYER_AGENT_ADDRESS`, `ARC_*`, `SELLER_*`, `T3_TERMINAL_EVIDENCE_*`, `T3_TERMINAL_ATTESTER_API_KEY` (passed to MCP) | MCP SDK stdio client, `mcp/dist/server.js` | Active. Spawns the MCP server, calls `t3-terminal_discover`, `t3-terminal_purchase`, `t3-terminal_inspect_delivery`, then `t3-terminal_release` or `t3-terminal_dispute` unless `autoResolve: false`. |
| 4 | Seller agent | `agents/` | `agents/src/seller.ts` (`pnpm demo:seller`) | `SELLER_PORT`, `SELLER_MODE`, `SELLER_PRIVATE_KEY`, `SELLER_AGENT_ADDRESS`, `SELLER_PRICE_USDC`, `ARC_RPC_URL`, `T3_TERMINAL_ESCROW_ADDRESS`, `ARC_USDC_*` | Hono, viem, `@t3-terminal/x402-mw`, `@t3-terminal/sdk` | Active. `GET /health`, `GET /data` (good or bad response), `GET /data` wrapped by `t3Terminal402`. On-chain hooks start only when `SELLER_PRIVATE_KEY` and `T3_TERMINAL_ESCROW_ADDRESS` are set. |
| 5 | x402 middleware | `x402-mw/` | `x402-mw/src/index.ts` → `t3Terminal402()`, `createEscrowSettlementHook()`, `createEscrowDeliveryHook()` | None directly | `@x402/core`, `@x402/hono`, hono, viem, `@t3-terminal/sdk` | Active. Custom `t3-terminal` scheme with a local `T3TerminalFacilitator`; verifies the deal-bound EIP-3009 signature, opens escrow, marks response delivered after settlement. |
| 6 | SDK | `sdk/` | `sdk/src/index.ts` (client, payments, hashing, on-chain reads, ENS, World ID, principal) | `T3_TERMINAL_ESCROW_ADDRESS`, `REPUTATION_ADDRESS`, `VERIFIER_ADDRESS`, `ARC_USDC_ADDRESS`, `ARC_EURC_ADDRESS` (via `loadT3TerminalAddresses`) | viem, `@x402/core`, `@t3-terminal/ens` | Active. Local in-memory deal/reputation state for presets; `ChainT3TerminalClient` for on-chain deals. Also holds `evaluateDelivery`, `hashSpec`, `hashResponse`. |
| 7 | MCP server | `mcp/` | `mcp/src/server.ts` → `mcp/dist/server.js` | `BUYER_PRIVATE_KEY`, `BUYER_AGENT_ADDRESS`, `SELLER_PRIVATE_KEY`, `SELLER_AGENT_ADDRESS`, `SELLER_PRICE_USDC`, `SELLER_BASE_URL`, `T3_TERMINAL_EVIDENCE_BASE_URL`, `T3_TERMINAL_ATTESTER_API_KEY`, `ARC_*`, `ENS_*` | `@modelcontextprotocol/sdk`, `@t3-terminal/sdk`, viem, zod | Active. 8 tools: discover, purchase, inspect_delivery, dispute, release, get_status, get_reputation, register_agent. Resources: deal. |
| 8 | Attester + evidence store | `cre/` | `cre/src/attester.ts` (`pnpm demo:attester`) | `T3_TERMINAL_ATTESTER_PORT`, `T3_TERMINAL_ATTESTER_API_KEY`, `T3_TERMINAL_EVIDENCE_DIR`, `T3_TERMINAL_EVIDENCE_BASE_URL`, `T3_TERMINAL_AI_ATTESTER`, `CONFIDENTIAL_AI_*` | Hono, zod, viem, `@t3-terminal/sdk`, `@t3-terminal/t3` | Active locally. Routes: `GET /health` (no auth), `PUT/GET /:kind{spec|response}/:paymentId` (auth), `POST /t3-terminal/evaluate` (auth). Returns unsigned local hash receipt. `T3_TERMINAL_VERIFIER_BACKEND=t3` returns 503. |
| 9 | CRE workflow | `cre/` | `cre/src/workflow.ts` (compiled to `cre/dist/workflow.wasm`) | `cre/config.json`, `cre/secrets.yaml` (git-ignored), config fields `escrowAddress`, `verifierAddress`, `attesterUrl`, `evidenceBaseUrl`, `owner`, `secretNamespace` | `@chainlink/cre-sdk`, viem, zod | Implemented, compiles (`cre/dist/workflow.wasm` exists). NOT deployed or simulated live (no `cre` CLI). |
| 10 | Contracts | `contracts/` | `contracts/src/T3TerminalEscrow.sol`, `Verifier.sol`, `Reputation.sol`, `WalletPrincipalVerifier.sol`, `WorldIdVerifierAdapter.sol`; deploy scripts in `contracts/script/` | `DEPLOYER_PRIVATE_KEY`, `ARC_RPC_URL`, `CRE_FORWARDER_ADDRESS`, `CRE_WORKFLOW_OWNER_ADDRESS`, `PRINCIPAL_VERIFIER_ADDRESS`, `WORLD_ID_*` | Foundry, solc 0.8.24 | Active. 21 Foundry tests pass. Local Anvil chain demo deploys and uses them. No live Arc deployment in this environment. |
| 11 | Terminal 3 integration | `t3/` + `my-t3n-app/` | `t3/src/index.ts`; setup tool `my-t3n-app/quickstart.ts` | from `my-t3n-app/.env`: `T3N_API_KEY`, `TENANT_DID`, `ORG_DID`, `AGENT_DID`, `CONTRACT_NAME`, `CONTRACT_VERSION`; process env: `T3N_ENV`, `T3_TERMINAL_VERIFIER_BACKEND`, `T3_TERMINAL_VISITORS_PATH` | `@terminal3/t3n-sdk` | Active, limited. Reuses existing org/agent/vault. Creates visitor label DIDs only. Settlement verdicts disabled. |
| 12 | ENS integration | `ens/` + `agents/src/registerEns.ts` + `agents/src/mirror.ts` | `ens/src/index.ts` | `ENS_*`, `MIRROR_*`, `SELLER_X402_ENDPOINT` | viem | Optional. Used by `t3-terminal_discover` when ENS env is set, by `pnpm ens:register`, and by the reputation mirror. Not exercised in this audit (no env, no live network). |
| 13 | ERC-8004 integration | `erc8004/` + `agents/src/registerIdentity.ts` + `agents/src/mirror.ts` | `erc8004/src/index.ts` | `ERC8004_*`, `MIRROR_*` | viem | Optional. Not exercised live in this audit. |
| 14 | Principal identity (World ID optional) | `sdk/src/principal.ts`, `sdk/src/worldId.ts`, `contracts/src/WalletPrincipalVerifier.sol`, `contracts/src/WorldIdVerifierAdapter.sol` | SDK exports + deploy scripts | `PRINCIPAL_SPONSOR_PRIVATE_KEY`, `PRINCIPAL_VERIFIER_ADDRESS`, `WORLD_ID_*` | viem | Optional. Unit-tested only. |
| 15 | Local T3 vault WASM example | `agent-vault-starter/` | `agent-vault-starter/src/lib.rs` → `target/wasm32-wasip2/release/agent_vault_starter.wasm` | none | Rust, wit-bindgen | Used only by `my-t3n-app/quickstart.ts --register` to build the T3 vault contract. Has its own nested `.git` and Apache-2.0 LICENSE. Target dir is 325 MB build output. |
| 16 | Metrics / proof store | `agents/src/metricsStore.ts` | imported by `demoApi.ts` | `T3_TERMINAL_METRICS_PATH` | Node fs | Active. Append-only JSONL at `agents/.metrics.jsonl` (git-ignored), serialized with an in-process lock. |

### 1.2 How components communicate

```
Browser (web/src/App.tsx)
  ├─ POST /session, GET /activity (SSE), POST /demo/preset/:preset, GET /metrics, GET /proof/:id  → Demo API (:8788)
  └─ optional direct viem watch of Escrow events on Arc  → ARC_RPC_URL / ARC_WS_URL

Demo API (agents/src/demoApi.ts)
  ├─ @t3-terminal/t3 → existing T3 tenant session → getOrCreateVisitorDid / measureT3Credits (visitor label DID, credit meter)
  ├─ startLocalDemoServices() → spawns Attester (:8787) and Seller (:4021) if not healthy
  ├─ runBuyer() → MCP server over stdio (mcp/dist/server.js) → T3TerminalClient (sdk) 
  │     ├─ t3-terminal_discover → ENS text records (if configured) or local seller
  │     ├─ t3-terminal_purchase → x402 flow to Seller /data
  │     │     Seller (x402-mw t3Terminal402) → T3TerminalFacilitator verifies EIP-3009 deal-bound auth
  │     │        → escrow open (in-memory local state, or T3TerminalEscrow.open on chain)
  │     │        → handler returns data → after-settle hook marks delivered + writes response evidence
  │     ├─ t3-terminal_inspect_delivery → hashes spec/response, writes evidence to attester, evaluates spec diff
  │     └─ t3-terminal_release / t3-terminal_dispute (skipped when autoResolve=false)
  ├─ local.evaluate(paymentId, {specHash, responseHash}) → Attester POST /t3-terminal/evaluate (bearer auth)
  │     Attester recomputes hashes from stored evidence, rejects mismatch 422, runs heuristic or Confidential AI,
  │     returns deliveredOk + local-unsigned-hash attestation
  └─ appendMetricsEvent() → agents/.metrics.jsonl

Chain / CRE path (not run live in this audit):
  Disputed(bytes32) event on Arc → CRE workflow (cre/src/workflow.ts)
    → reads deals(id) hashes from T3TerminalEscrow
    → Confidential HTTP POST /t3-terminal/evaluate (bearer secret from CRE vault)
    → Attester verdict → CRE report → Verifier.onReport (forwarder + workflow owner check)
    → T3TerminalEscrow.resolve(id, deliveredOk) → payout + Reputation.record
  Mirror (agents/src/mirror.ts) → ENS text records + ERC-8004 feedback
```

---

## 2. Actual working user journey (executed in this audit)

Environment: Node v26.7.0, pnpm 11.5.2, forge 1.10.1, `cre` CLI not installed.
Servers started with existing scripts: `pnpm demo:web-api` (:8788, auto-starts attester :8787 and seller :4021) and `pnpm dev:web` (:5173).

Startup check:
- `GET http://localhost:8788/health` → `{"ok":true}` (after restart following rebuild).
- `GET http://localhost:5173/` → HTTP 200. `GET http://localhost:5173/src/main.tsx` → HTTP 200.
- The dashboard itself was NOT opened visually. Only HTTP 200 and API responses were checked.

### A. Honest delivery — PASS
Flow: `POST /session` → `POST /demo/preset/honest?runId=audit-honest-1` (bearer + `X-Idempotency-Key`) → HTTP 200.
- Buyer created deal: `paymentId 0x1e5465f04b793bd6dbb90e4889f408497edf987d14d4d93e7dbedec0dc9f8751`.
- Purchase opened in escrow (`purchase.status: held`), buyer inspected delivery, then released early (`t3-terminal_release`).
- Attester: `deliveredOk: true`, `engine: heuristic`, `receiptType: local-unsigned-hash`, `signed: false`, `specHash 0xbd81f628...8f37f9`, `responseHash 0xf703be95...1bf323`, `attestation 0xb1ef9a6e...a9c7f6e`.
- Outcome: `{"status":"released"}`. `ok: true`. Source: `local-mcp-attester`.
- Reputation: buyer 475, seller 475, seller principal `{won:1, lost:0, volume:"25000000"}`.
- Proof: `GET /proof/<paymentId>` → HTTP 200; `status: released`, `verdict: meets-spec`, `buyerDid did:t3n:05502f...`, `sellerDid did:t3n:eca1ee...`, `verifierDid: ""`, shareText "T3 Terminal settled a delivery on Arc: meets-spec (released)...".

### B. Bad delivery — PASS
`POST /demo/preset/bad?runId=audit-bad-1` → HTTP 200.
- `paymentId 0x3c7fc2d46a323ce41e32614d658f78b082f38842b12a9d230b5278dff29e5ae7`.
- Buyer disputed (`t3-terminal_dispute`). Outcome: `{"status":"refunded","deliveredOk":false,"reason":"Delivery failed spec: artifact, market, rows, least, requiredfields, borough, price"}`.
- Attester: `deliveredOk: false`, `engine: heuristic`, missing terms `artifact, market, rows, least, requiredfields, borough, price`, `receiptType: local-unsigned-hash`, `signed: false`.
- Reputation: buyer 475, seller 300, seller principal `{won:0, lost:1, volume:"25000000"}`.
- Proof: HTTP 200; `status: refunded`, `verdict: does-not-meet-spec`.

### C. Confidential verification — PASS
`POST /demo/preset/confidential?runId=audit-conf-1` → HTTP 200.
- `paymentId 0x9ee52572410d3c6551e57261e6dcd5edb784a0dc517acbd8920438f4206c0187`.
- Escrow status: `held`. Outcome: `{"paymentId":"0x9ee5...","status":"held"}`. Buyer activity has `escrow:hold`; it contains no `t3-terminal_release` and no `t3-terminal_dispute`.
- Source: `local-attester-hash-bound`. Attester: `deliveredOk: true`, `engine: heuristic`, `receiptType: local-unsigned-hash`, `signed: false`, `attestation 0x66e63720...1e57aeb`.
- Verification block: `{backend:"heuristic", result:"passed", receiptHash:"0x66e63720...", receiptType:"local-unsigned-hash", signed:false, verifierDid:""}`.
- Identity: `buyerDid did:t3n:05502f...`, `sellerDid did:t3n:eca1ee...`, `verifierDid: ""`, `ownerDid did:t3n:2151f9...`.
- Independent hash check: recomputed `hashSpec` and `hashResponse` from `cre/.evidence/spec/<id>.json` and `cre/.evidence/response/<id>.json` with the built SDK; both match the returned hashes (`true`, `true`).
- Proof: HTTP 200; `status: held`; shareText uses "recorded" (not "settled").
- After rebuild, repeated confidential run (`0xa3ccaf921e06a654e7f8d45f4be9cedf928028849c96eb30b02848ec5dae2bb4`) → HTTP 200, `held`, `local-unsigned-hash`, `signed: false`, `verifierDid: ""`.
- No T3 settlement-verification claim is displayed: `verifierDid` is empty, receipt labeled unsigned/local.

### D. T3 integration — PARTIAL PASS
Executed via `@t3-terminal/t3` and `my-t3n-app/quickstart.ts`:
- Existing configuration reused: `getT3Identity()` returned tenant `did:t3n:2151f968bd9a51e2823ded55b5740bd260e865a4`, org `did:t3n:cc2efd470f5415c50aac6cf6fcf98ce0c59018b2`, agent `did:t3n:eca1ee1a5bfaaf2772361b0ba01507af05d255f6`, contract `z:2151f968bd9a51e2823ded55b5740bd260e865a4:vault`, version `0.1.0`. No new org, agent or contract was created.
- DID creation/identity: demo runs created 5 new visitor label DIDs through the normal session flow (`agents/.t3-visitors.json` 5 → 10 entries, mode 600). `getOrCreateVisitorDid(<same session visitor>)` reused the existing DID (`same_as_mapping: true`). The agent list shows 10 "T3 Terminal Visitor ..." agents and the one "T3 Terminal Vault Agent".
- Contract version check: `verifyT3ContractVersion()` → `{expected:"0.1.0", actual:"0.1.0"}`.
- Permitted vault operation (`check` via the verifier agent grant): NOT executed in this audit. It would spend credits, and instructions say not to spend credits unnecessarily. Code inspection (`my-t3n-app/quickstart.ts`) shows the grant is check-only (`scopes: []`, `allowed_hosts: []`, `["check"]`). Prior documented status in `T3_PROGRESS.md`: grant unfunded and unused.
- Denied operations: `runConfidentialCheck(...)` threw "T3 settlement verdicts are disabled: the deployed vault contract evaluates fixed policy rules..." — verified. A separate attester instance with `T3_TERMINAL_VERIFIER_BACKEND=t3` returned HTTP 503 `t3_settlement_verdicts_disabled`; the same instance returned 401 without auth. `my-t3n-app/quickstart.ts --try-store` (agent API key) was refused by T3: "invoke request failed: server returned HTTP 403" — denied operation confirmed.
- Usage/activity reporting: `getCreditBalance()` before audit = `15775017683` base units; after audit = `15374317383` base units. Observed drop: `400700000` base units (400.7 credits). `agents/.metrics.jsonl` recorded 6 audit events, all with `creditChargeDelta: 0`, `creditMeasured: true`. Per-run credit meter therefore reported 0 while tenant balance dropped during the period in which 5 visitor label DIDs were created. Exact attribution to agent creation was not confirmed from a T3 ledger. This is recorded as a finding (see §10, S1). No other credits were spent deliberately; `--try-store` and balance/version reads are not credit operations.
- Errors without credentials: T3 session, balance read, version read, agent listing and 403 denial all completed; no key or secret was printed by the audit or the scripts. `agents/.metrics.jsonl` historical T3 credits total `120321792` base units and is unchanged by this audit.

### E. Failure cases

| # | Case | Expected | Actual | Result |
|---|---|---|---|---|
| 1 | Preset without auth | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 2 | Preset with wrong bearer | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 3 | `/activity` without auth | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 4 | `/activity` with wrong bearer | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 5 | Invalid preset (`/demo/preset/nope`) | 400 | 400 `{"error":"invalid preset"}` | PASS |
| 6 | Missing `X-Idempotency-Key` | 400 | 400 `{"error":"idempotency key required"}` | PASS |
| 7 | Duplicate request (same key, after completion) | 200 replay, same paymentId, header set | 200, `idempotency-replayed: true`, same paymentId | PASS |
| 8 | Duplicate request while first is running (same session, same key, 0.3 s apart) | No second run; second gets replay or 409 | Both 200, same paymentId `0x3babcff5...`; one run only | PASS |
| 9 | Allowed CORS origin (`http://127.0.0.1:5173`) | `access-control-allow-origin` present | present with that origin | PASS |
| 10 | Disallowed CORS origin (`https://evil.example`) | Header absent | 0 `access-control-allow-origin` headers | PASS |
| 11 | Attester `/health` without auth | 200 | 200 `{"ok":true}` | PASS |
| 12 | Attester `/spec/:id` without auth | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 13 | Attester `/spec/:id` wrong auth | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 14 | Attester `/spec/:id` valid auth | 200 | 200, returns stored spec | PASS |
| 15 | Attester missing evidence (`GET /spec/<random>`) | 404 | 404 `{"error":"evidence not found"}` | PASS |
| 16 | Attester invalid payment id | 400 | 400 `{"error":"invalid payment id"}` | PASS |
| 17 | Attester `/t3-terminal/evaluate` no auth | 401 | 401 `{"error":"unauthorized"}` | PASS |
| 18 | Attester `/t3-terminal/evaluate` malformed JSON | 400 | 400 `{"error":"malformed JSON"}` | PASS |
| 19 | Attester evaluate with wrong expected hashes | 422 | 422 `{"error":"evidence hash mismatch", specHash, responseHash}` | PASS |
| 20 | Attester evaluate with missing evidence | 404 | 404 `{"error":"evidence not found"}` | PASS |
| 21 | Attester evaluate with correct hashes | 200 unsigned local receipt | 200, `deliveredOk: true`, `local-unsigned-hash`, `signed: false`, same attestation as before | PASS |
| 22 | `T3_TERMINAL_VERIFIER_BACKEND=t3` | 503, no fallback | 503 `t3_settlement_verdicts_disabled` | PASS |
| 23 | `/proof/<unknown id>` | 404 | 404 `{"error":"proof not found"}` | PASS |
| 24 | Backend unavailable (attester killed, then preset) | 502 error, no fake result | 502 `{"error":"buyer run failed"}` | PASS |
| 25 | T3 unavailable (second API instance on :8790 with invalid `T3N_API_KEY`) | 502 error, no zero/fallback identity | 502 `{"error":"T3 identity or credit measurement failed"}` | PASS |
| 26 | RPC unavailable (viem read against `http://127.0.0.1:1`) | Error thrown | Error: "HTTP request failed." | PASS |
| 27 | Demo API unavailable from dashboard | UI shows "demo API unavailable" | Code path inspected in `web/src/App.tsx`; not clicked in a browser. API was stopped only briefly during restart. | NOT TESTED (UI) |
| 28 | T3 vault `store` denied for verifier agent key | Refused | Refused, HTTP 403 | PASS |
| 29 | Seller `GET /data` without payment | 402 | 402 `{"error":"payment required", paymentId, specHash}`; `GET /health` 200 | PASS |

---

## 3. Frontend and backend status

- Frontend: `web/` builds (`vite build`, `tsc`). Tests: 5 pass (`web/test/chain.test.ts`). Dev server on `http://localhost:5173` returned 200 for `/` and `/src/main.tsx`. `web/dist` has 5 files; a scan for key names (`PRIVATE_KEY`, `T3N_API_KEY`, `AGENT_API_KEY`, `T3_TERMINAL_ATTESTER_API_KEY`, `API_KEY`) found no matches. No `web/.env` exists; Vite reads env from the repo root (`envDir: ".."`), and there is no root `.env`. `VITE_*` variables are public values only. The dashboard was NOT visually inspected in this audit.
- Backend: Demo API (`:8788`), attester (`:8787`), seller (`:4021`) run and answered all tested cases. Demo API and attester routes, auth, CORS, idempotency, rate/quota code paths were exercised (quota/rate-limit exhaustion itself not forced in this audit; covered by `agents/test/demoApi.test.ts` 11 tests).
- Current live state at end of audit: demo API on `127.0.0.1:8788`, attester `:8787`, seller `:4021`, Vite dev server `:5173` are left running from the audit. Chain demo ports `8547/4121/8887` are stopped.

## 4. T3 integration status

- Existing org/agent/vault reused; no new T3 org, agent or contract created.
- T3 settlement verdicts disabled (`T3_SETTLEMENT_VERDICTS_ENABLED = false`, attester 503 on `t3` backend).
- Verification runs in the local attester (heuristic or Confidential AI), not in the T3 tenant/agent. `verifierDid` is empty in new results and proofs.
- Visitor label DIDs are created through the tenant admin key (`T3N_API_KEY`) for each new demo session. Visitor DIDs are labels, not verified human identity.
- Blocker/finding: the per-run credit meter reported `0` for all 6 audit events while tenant balance dropped by `400,700,000` base units during the period that 5 visitor DIDs were created. Treat per-run credit numbers as unreliable until T3 ledger behavior is understood.
- T3 admin key is still used for visitor creation; separation from runtime is unresolved.

## 5. Arc and CRE integration status

- Arc Testnet live run: NOT executed. `pnpm live:check` reports `1 ok, 32 missing, 0 invalid, 6 manual checks`. There is no root `.env`, no deployed address, no funded buyer/operator keys in this checkout.
- CRE live deployment/simulation: NOT executed. `cre` CLI not found. `cre/dist/workflow.wasm` exists (compiled). `cre/config.json` and `cre/secrets.yaml` are absent (git-ignored).
- Local chain E2E (Anvil, `pnpm demo:chain:honest` and `pnpm demo:chain:bad`): both produced full results, then hung after printing JSON and were killed at 150 s (pre-existing cleanup issue; ports cleared after).
  - Honest: `paymentId 0x5a4c2517b5de2f8b714db3aeecb08ee81843ad9b7f7723a11d309bc1a7374318`, `status: released`, escrow balance `0`, buyer/seller score `475`, `deliveredOk: true`.
  - Bad: `paymentId 0xeb2ffd031be2f76453b5b02baba0ee288af61f01f1b2f155fea57932e76e7ccf`, `status: refunded`, escrow balance `0`, seller score `300` (`lost: 1`), buyer score `475` (`won: 1`), `deliveredOk: false`.
- No claim is made that contracts are deployed on Arc or that the CRE workflow is live.

---

## 6. Environment-variable inventory

Legend: Required: LD = local dev; ARC = Arc Testnet; CRE = CRE deployment; T3 = Terminal 3; OPT = optional integration; TEST = test only. File column: `ex` = `.env.example`; `t3env` = `my-t3n-app/.env`; `code` = read from process env only (not in template unless stated). Presence (not values): `my-t3n-app/.env` has `T3N_API_KEY`, `AGENT_API_KEY`, `ORG_DID`, `AGENT_DID`, `AGENT_FUNDED`, `CONTRACT_ID`, `CONTRACT_TAIL`, `CONTRACT_VERSION`, `CONTRACT_NAME`, `TENANT_DID`, `VERIFIER_FUNDED` set. No root `.env` exists.

### 6.1 Arc, ENS, wallets, contracts

| VARIABLE | FILE | CONSUMER | PURPOSE | REQUIRED/OPTIONAL | SECRET/PUBLIC | ACTIVE/UNUSED |
|---|---|---|---|---|---|---|
| `ARC_RPC_URL` | ex | sdk, seller, mcp, register*, live demos, checkLiveEnv, project.yaml | Arc RPC endpoint | LD (defaults), ARC | Public | Active |
| `ARC_WS_URL` | ex | sdk (`arcTestnet`), web chain fallback | Arc websocket endpoint | OPT (default) | Public | Active (constant; env not directly read) |
| `ARC_CHAIN_ID` | ex | seller, mcp, register*, checkLiveEnv | Arc chain id | LD/ARC | Public | Active |
| `ARC_USDC_ADDRESS` | ex | sdk `loadT3TerminalAddresses`, seller, checkLiveEnv | USDC token address | LD/ARC | Public | Active |
| `ARC_USDC_TOKEN_NAME` | ex | seller, mcp, checkLiveEnv | EIP-712 token name | ARC | Public | Active |
| `ARC_USDC_TOKEN_VERSION` | ex | seller, mcp, checkLiveEnv | EIP-712 token version | ARC | Public | Active |
| `ARC_EURC_ADDRESS` | ex | sdk `loadT3TerminalAddresses` (live demos, mcp) | EURC address | OPT | Public | Active (optional) |
| `ARC_EXPLORER_URL` | REMOVED from ex | none (sdk hardcodes constant) | Explorer URL | — | Public | **Unused** (removed from template) |
| `ENS_RPC_URL` | ex | mcp, ens, checkLiveEnv | ENS chain RPC | OPT (default) | Public | Active |
| `ENS_CHAIN_ID` | ex | mcp, ens, register*, checkLiveEnv | ENS chain id | OPT (default) | Public | Active |
| `ENS_CHAIN_NAME` | ex | mcp | ENS chain name label | OPT (default) | Public | Active |
| `BUYER_PRIVATE_KEY` | ex | mcp client, checkLiveEnv, live demos | Buyer wallet signing key | ARC | **Secret** | Active |
| `BUYER_AGENT_ADDRESS` | ex | mcp client, checkLiveEnv | Optional buyer address override | OPT | Public | Active |
| `SELLER_PRIVATE_KEY` | ex | seller, mcp, register*, live demos, checkLiveEnv | Seller wallet key + fallbacks | ARC | **Secret** | Active |
| `SELLER_AGENT_ADDRESS` | ex | seller, mcp, mirrorConfig, checkLiveEnv | Seller address override | OPT | Public | Active |
| `DEPLOYER_PRIVATE_KEY` | ex | Foundry scripts, runChainDemo, checkLiveEnv | Contract deploy key | ARC | **Secret** | Active |
| `CRE_FORWARDER_ADDRESS` | ex | Deploy.s.sol, checkLiveEnv | Chainlink forwarder allowed in Verifier | CRE | Public | Active |
| `CRE_WORKFLOW_OWNER_ADDRESS` | ex | Deploy.s.sol, checkLiveEnv | Expected CRE workflow owner in Verifier | CRE | Public | Active |
| `T3_TERMINAL_ESCROW_ADDRESS` | ex | sdk, seller, mcp, live demos, checkLiveEnv, runChainDemo | Deployed escrow | ARC | Public | Active |
| `REPUTATION_ADDRESS` | ex | sdk, checkLiveEnv | Deployed reputation | ARC | Public | Active |
| `VERIFIER_ADDRESS` | ex | sdk, checkLiveEnv, runChainDemo, Deploy scripts | Deployed verifier | ARC | Public | Active |
| `WORLD_ID_V4_VERIFIER_ADDRESS` | ex | DeployWorldIdAdapter.s.sol, checkLiveEnv | Upstream World ID verifier | OPT | Public | Optional |
| `WORLD_ID_ACTION` | ex | DeployWorldIdAdapter.s.sol, checkLiveEnv | World ID action | OPT | Public | Optional |
| `WORLD_ID_RP_ID` | ex | DeployWorldIdAdapter.s.sol, checkLiveEnv | World ID RP id | OPT | Public | Optional |
| `PRINCIPAL_SPONSOR_PRIVATE_KEY` | ex | registerPrincipal.ts, checkLiveEnv | Shared sponsor key for principals | OPT | **Secret** | Optional |
| `PRINCIPAL_VERIFIER_ADDRESS` | ex | Deploy.s.sol, checkLiveEnv | Custom principal verifier | OPT | Public | Optional |

### 6.2 Attester, evidence, Confidential AI

| VARIABLE | FILE | CONSUMER | PURPOSE | REQUIRED/OPTIONAL | SECRET/PUBLIC | ACTIVE/UNUSED |
|---|---|---|---|---|---|---|
| `T3_TERMINAL_ATTESTER_PORT` | ex | cre/src/attester.ts | Attester listen port | LD (default 8787) | Public | Active |
| `T3_TERMINAL_ATTESTER_API_KEY` | ex | attester, localServices, mcp, tests, checkLiveEnv | Bearer auth for attester/evidence | LD (local key file fallback), CRE/ARC | **Secret** | Active |
| `T3_TERMINAL_EVIDENCE_DIR` | ex | attester | Evidence storage dir | LD (default `cre/.evidence`) | Public | Active |
| `T3_TERMINAL_EVIDENCE_BASE_URL` | ex | localServices, mcp, live demos, checkLiveEnv | Attester base URL | LD/CRE | Public | Active |
| `T3_TERMINAL_LOCAL_ATTESTER_KEY_PATH` | ex (added) | localServices | Override local key file path | OPT | Public | Active |
| `T3_TERMINAL_AI_ATTESTER` | ex | attester | Enable Confidential AI judge (`1`) | OPT | Public | Optional |
| `CONFIDENTIAL_AI_API_KEY` | ex | attester | Confidential AI key | OPT | **Secret** | Optional |
| `CONFIDENTIAL_AI_URL` | ex | attester | Confidential AI endpoint | OPT | Public | Optional |
| `CONFIDENTIAL_AI_MODEL` | ex | attester | Model name | OPT | Public | Optional |
| `CONFIDENTIAL_AI_TIMEOUT_MS` | ex | attester | Request timeout | OPT | Public | Optional |
| `CONFIDENTIAL_AI_FALLBACK` | ex | attester | Fall back to heuristic (`0` disables) | OPT | Public | Optional |

### 6.3 Demo API, dashboard, seller, x402

| VARIABLE | FILE | CONSUMER | PURPOSE | REQUIRED/OPTIONAL | SECRET/PUBLIC | ACTIVE/UNUSED |
|---|---|---|---|---|---|---|
| `T3_TERMINAL_DEMO_API_PORT` | ex | demoApi | Demo API port | LD (default 8788) | Public | Active |
| `T3_TERMINAL_ALLOWED_ORIGINS` | ex (added) | demoApi | CORS allowlist | OPT | Public | Active |
| `T3_TERMINAL_SESSION_TTL_MS` | ex (added) | demoApi | Session lifetime | OPT | Public | Active |
| `T3_TERMINAL_RATE_LIMIT_WINDOW_MS` | ex (added) | demoApi | Rate window | OPT | Public | Active |
| `T3_TERMINAL_RATE_LIMIT_SESSION_MAX` | ex (added) | demoApi | Presets per session per window | OPT | Public | Active |
| `T3_TERMINAL_RATE_LIMIT_IP_MAX` | ex (added) | demoApi | Presets per IP per window | OPT | Public | Active |
| `T3_TERMINAL_RATE_LIMIT_SESSIONS_MAX` | ex (added) | demoApi | Sessions per IP per window | OPT | Public | Active |
| `T3_TERMINAL_SESSION_CREDIT_QUOTA_BASE_UNITS` | ex (added) | demoApi | Per-session credit quota | OPT | Public | Active |
| `T3_TERMINAL_IDEMPOTENCY_TTL_MS` | ex (added) | demoApi | Idempotency replay TTL | OPT | Public | Active |
| `VITE_T3_TERMINAL_DEMO_API_URL` | ex | web/src/App.tsx (via `import.meta.env`) | Demo API URL baked into frontend | LD | Public | Active |
| `VITE_ARC_RPC_URL` | ex | web/src/chain.ts, checkLiveEnv | Dashboard RPC override | OPT | Public | Active |
| `VITE_ARC_WS_URL` | ex | web/src/chain.ts, checkLiveEnv | Dashboard WS override | OPT | Public | Active |
| `VITE_T3_TERMINAL_ESCROW_ADDRESS` | ex | web/src/chain.ts, checkLiveEnv | Enables dashboard chain watcher | OPT | Public | Active |
| `VITE_REPUTATION_ADDRESS` | ex | web/src/chain.ts, checkLiveEnv | Reputation reads in dashboard | OPT | Public | Active |
| `SELLER_PORT` | ex (added) | seller | Seller port (default 4021) | LD | Public | Active |
| `SELLER_MODE` | ex (added) | seller | Default good/bad response | LD | Public | Active |
| `SELLER_BASE_URL` | ex | localServices, mcp, live demos, checkLiveEnv | Seller base URL | LD/ARC | Public | Active |
| `SELLER_X402_ENDPOINT` | ex | live demos, mirrorConfig, registerIdentity | Public seller endpoint | ARC/OPT | Public | Active |
| `SELLER_PRICE_USDC` | ex | seller, mcp, checkLiveEnv | Price in USDC | LD/ARC | Public | Active |
| `X402_FACILITATOR_URL` | ex | checkLiveEnv only | Legacy external facilitator URL; seller uses local facilitator | OPT (check only) | Public | **Legacy** (retained; validated only) |

### 6.4 ENS / ERC-8004 / mirror

| VARIABLE | FILE | CONSUMER | PURPOSE | REQUIRED/OPTIONAL | SECRET/PUBLIC | ACTIVE/UNUSED |
|---|---|---|---|---|---|---|
| `ENS_PARENT_NAME` | ex | registerEns, checkLiveEnv | Wrapped parent ENS name | OPT | Public | Optional |
| `ENS_AGENT_NAME` | ex | registerEns, registerIdentity, mcp, checkLiveEnv | Seller agent ENS subname | OPT | Public | Optional |
| `ENS_PRINCIPAL_NAME` | ex | registerEns, mirror, checkLiveEnv | Principal ENS subname | OPT | Public | Optional |
| `ENS_AGENT_OWNER_ADDRESS` | ex | registerEns | Owner of agent subname | OPT | Public | Optional |
| `ENS_PRINCIPAL_OWNER_ADDRESS` | ex | registerEns | Owner of principal subname | OPT | Public | Optional |
| `ENS_PUBLIC_RESOLVER_ADDRESS` | ex | sdk, mcp, registerEns, live demos, checkLiveEnv | ENS resolver | OPT | Public | Optional |
| `ENS_NAME_WRAPPER_ADDRESS` | ex | registerEns, checkLiveEnv | ENS Name Wrapper | OPT | Public | Optional |
| `ENS_REGISTRAR_PRIVATE_KEY` | ex | registerEns, checkLiveEnv | Subname registrar key | OPT | **Secret** | Optional |
| `ENS_SUBNAME_TTL` | ex | registerEns | Subname TTL | OPT | Public | Optional |
| `ENS_SUBNAME_FUSES` | ex | registerEns | Subname fuses | OPT | Public | Optional |
| `ENS_SUBNAME_EXPIRY` | ex | registerEns | Subname expiry | OPT | Public | Optional |
| `ENS_TRUST_BADGE_THRESHOLD` | ex | mirror | Reward threshold | OPT | Public | Optional |
| `ENS_TRUST_BADGE_EXPIRY` | ex | mirror | Badge expiry | OPT | Public | Optional |
| `ERC8004_IDENTITY_REGISTRY` | ex | registerIdentity, checkLiveEnv | ERC-8004 Identity Registry | OPT | Public | Optional |
| `ERC8004_REPUTATION_REGISTRY` | ex | mirror, checkLiveEnv | ERC-8004 Reputation Registry | OPT | Public | Optional |
| `ERC8004_AGENT_ID` | ex | mirror, checkLiveEnv | Registered agent NFT id | OPT | Public | Optional |
| `ERC8004_PRIVATE_KEY` | ex | registerIdentity, checkLiveEnv | Registration key | OPT | **Secret** | Optional |
| `ERC8004_PRINCIPAL_ID` | ex | registerIdentity, checkLiveEnv | Persistent principal id | OPT | Public | Optional |
| `ERC8004_AGENT_IMAGE` | ex | registerIdentity | Agent card image | OPT | Public | Optional |
| `MIRROR_PRIVATE_KEY` | ex | mirror, registerEns, checkLiveEnv | Mirror/feedback signer key | OPT | **Secret** | Optional |
| `MIRROR_AGENT_ADDRESS` | ex | mirrorConfig | Agent address represented by ENS/ERC-8004 | OPT | Public | Optional |

### 6.5 Demo overrides, T3, test-only, setup-only

| VARIABLE | FILE | CONSUMER | PURPOSE | REQUIRED/OPTIONAL | SECRET/PUBLIC | ACTIVE/UNUSED |
|---|---|---|---|---|---|---|
| `T3_TERMINAL_CHAIN_DEMO_RPC_PORT` | ex (added) | runChainDemo | Anvil port (8547) | OPT | Public | Active (demo) |
| `T3_TERMINAL_CHAIN_DEMO_SELLER_PORT` | ex (added) | runChainDemo | Chain demo seller port | OPT | Public | Active (demo) |
| `T3_TERMINAL_CHAIN_DEMO_ATTESTER_PORT` | ex (added) | runChainDemo | Chain demo attester port | OPT | Public | Active (demo) |
| `T3_TERMINAL_GOOD_SELLER_BASE_URL` | ex (added) | runTwoSellerLiveDemo | Good seller URL | OPT | Public | Active (demo) |
| `T3_TERMINAL_BAD_SELLER_BASE_URL` | ex (added) | runTwoSellerLiveDemo | Bad seller URL | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_RESOLUTION_TIMEOUT_MS` | ex (added) | runLiveDemo, runTwoSellerLiveDemo | Live resolution wait | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_REFUND_TIMEOUT_MS` | ex (added) | runTwoSellerLiveDemo | Refund wait | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_MIRROR_SETTLE_MS` | ex (added) | runLiveDemo, runTwoSellerLiveDemo | Mirror delay | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_MIRROR_READY_TIMEOUT_MS` | ex (added) | runLiveDemo, runTwoSellerLiveDemo | Mirror wait | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_SKIP_MIRROR` | ex (added) | runLiveDemo, runTwoSellerLiveDemo | Skip mirror (`1`) | OPT | Public | Active (demo) |
| `T3_TERMINAL_LIVE_KEEP_SERVICES_ALIVE` | ex (added) | runTwoSellerLiveDemo | Keep services after run | OPT | Public | Active (demo) |
| `T3N_ENV` | ex (commented) | t3/src/index.ts | T3 environment (`testnet`) | T3 | Public | Active |
| `T3_TERMINAL_VERIFIER_BACKEND` | ex (commented) | t3/src/index.ts, attester test | `local` (default) or `t3` (503) | T3 | Public | Active |
| `T3_TERMINAL_METRICS_PATH` | ex (commented) | metricsStore, test | Metrics JSONL path | OPT | Public | Active |
| `T3_TERMINAL_VISITORS_PATH` | ex (commented) | t3/src/index.ts | Visitor DID map path | T3 | Public | Active |
| `NODE_ENV` | code (not in ex) | attester, test | `test` relaxes attester key requirement | TEST | Public | Test only (documented in ex comment) |
| `T3N_API_KEY` | t3env | t3, quickstart | T3 tenant admin key | T3 | **Secret** (present) | Active |
| `AGENT_API_KEY` | t3env | quickstart | Verifier agent API key | T3 | **Secret** (present) | Setup tool only |
| `TENANT_DID` / `T3N_TENANT_DID` | t3env | t3 (`TENANT_DID` fallback), quickstart | Tenant DID | T3 | Public (present) | Active |
| `ORG_DID` / `T3N_ORG_DID` | t3env | t3, quickstart | Org DID | T3 | Public (present) | Active |
| `AGENT_DID` / `T3N_AGENT_DID` | t3env | t3, quickstart | Verifier agent DID | T3 | Public (present) | Active |
| `CONTRACT_NAME` / `T3N_VERIFY_CONTRACT_ID` | t3env | t3, quickstart | Vault contract id (`z:<tid>:vault`) | T3 | Public (present) | Active |
| `CONTRACT_VERSION` / `T3N_VERIFY_CONTRACT_VERSION` | t3env | t3, quickstart | Contract version (`0.1.0`) | T3 | Public (present) | Active |
| `CONTRACT_ID` | t3env | quickstart | Numeric T3 contract id | T3 setup | Public (present) | Setup tool only |
| `CONTRACT_TAIL` | t3env | quickstart | Contract tail name | T3 setup | Public (present) | Setup tool only |
| `AGENT_FUNDED` | t3env | quickstart | Skip funding flag | T3 setup | Public (present) | Setup tool only |
| `VERIFIER_FUNDED` | t3env | none found in code | Funding record flag | Unknown | Public (present) | **Unknown / state record** |

Notes:
- No duplicate variable names with conflicting defaults were found.
- No secret `VITE_*` variable exists. Frontend build contains no key names.
- Variables referenced in code but previously missing from `.env.example`: `T3_TERMINAL_ALLOWED_ORIGINS`, `T3_TERMINAL_SESSION_TTL_MS`, `T3_TERMINAL_RATE_LIMIT_WINDOW_MS`, `T3_TERMINAL_RATE_LIMIT_SESSION_MAX`, `T3_TERMINAL_RATE_LIMIT_IP_MAX`, `T3_TERMINAL_RATE_LIMIT_SESSIONS_MAX`, `T3_TERMINAL_SESSION_CREDIT_QUOTA_BASE_UNITS`, `T3_TERMINAL_IDEMPOTENCY_TTL_MS`, `T3_TERMINAL_LOCAL_ATTESTER_KEY_PATH`, `SELLER_PORT`, `SELLER_MODE`, chain demo and live demo overrides. All were added to `.env.example` in this audit.
- `T3N_*` aliases and `CONTRACT_ID`, `CONTRACT_TAIL`, `AGENT_FUNDED`, `VERIFIER_FUNDED` belong to `my-t3n-app/.env` and are documented by name only in `.env.example`.

---

## 7. Variables removed and reasons

| Variable | Where | Reason |
|---|---|---|
| `ARC_EXPLORER_URL` | `.env.example` | No code reads it from env; `sdk/src/config.ts` exports the constant `ARC_EXPLORER_URL = "https://testnet.arcscan.app"`. |
| `zod` dependency (not env var) | `sdk/package.json` | Confirmed unused in `sdk/src` and `sdk/test`. |
| `viem` dependency (not env var) | `t3/package.json` | Confirmed unused in `t3/src` and `t3/test`. |
| `@x402/evm` dependency (not env var) | `x402-mw/package.json` | Confirmed unused in `x402-mw/src` and `x402-mw/test`. |

No other environment variable was removed. No existing credential or local key was deleted.

## 8. Variables retained and reasons

| Variable | Reason retained |
|---|---|
| `X402_FACILITATOR_URL` | Still validated by `pnpm live:check` (`checkLiveEnv.ts`) and its test; removing it would need a code/test change. Documented as legacy/check-only in `.env.example`. |
| All `ARC_*`, `ENS_*`, `ERC8004_*`, `MIRROR_*`, `PRINCIPAL_*`, `WORLD_ID_*` | Active or optional integrations. ENS, ERC-8004 and World ID were not removed because their consumers exist and were not proven dead. |
| `T3_TERMINAL_ATTESTER_API_KEY`, `CONFIDENTIAL_AI_API_KEY`, private key variables | Active secret inputs. Kept as empty placeholders in `.env.example`; real values remain only in `my-t3n-app/.env` / `agents/.local-attester-key`. |
| T3 names / `T3N_ENV`, `T3_TERMINAL_VERIFIER_BACKEND`, `T3_TERMINAL_METRICS_PATH`, `T3_TERMINAL_VISITORS_PATH` | Active or safety switches. Kept; T3 credentials stay in `my-t3n-app/.env`. |
| Demo/live timing variables | Active in existing demo scripts; now documented in `.env.example`. |
| `ARC_EURC_ADDRESS` | Read by `loadT3TerminalAddresses()`; used by live demos and MCP. |

---

## 9. Security findings

Previously reported (see `T3_SECURITY_REVIEW.md`): H1–H3 fixed and tested; several partial/unresolved items remain. Status after this audit:

| ID | Finding | Status |
|---|---|---|
| H1 | T3 settlement verdict misuse | Fixed. `T3_SETTLEMENT_VERDICTS_ENABLED=false`; `runConfidentialCheck` throws; attester `t3` backend 503; confidential preset keeps escrow `held`; receipt labeled local unsigned. Verified live. |
| H2 | Attester unauthenticated routes / fail-open | Fixed. Auth on all routes except `/health`; 400/401/404/422/503 verified live. |
| H3 | Demo API auth/abuse controls | Fixed. Session auth, idempotency, CORS, rate/quota, metrics lock, held-safe defaults, 502 on failure. Verified live (rate/quota exhaustion only in unit tests). |
| M1 | Attestation signature/report hash binding | Partially fixed. Local hash-bound unsigned receipt only; `Verifier` still trusts CRE forwarder/workflow owner without binding report to deal hashes. NOT changed. |
| M2 | Execution/verifier claims, tenant admin key | Partially fixed. `verifierDid` empty; tenant admin key still creates visitor labels. |
| M3 | Credit meter | Serialized meter, no silent zero on balance failure; **new finding S1 below** on visitor creation cost not being counted by the meter. |
| M4 | Replay/rate limits | Partially fixed. Demo API idempotency works; attester `/t3-terminal/evaluate` has no nonce/rate limit. |
| M5 | T3 contract version check | Helper exists and verified (`0.1.0` = `0.1.0`). |
| L1 | Input/CORS/SSE | Partially fixed; SSE auth works via fetch stream. |
| L2 | Secret/Git hygiene | Improved. `.env*` ignored, key files mode 600, no secrets in source/build. No root LICENSE; no root Git repo. |
| L3 | Escrow/CRE contract risks | Unresolved, unchanged: `markDelivered` overwrite, release after deadline without delivery, dispute liveness, no report hash binding. |

New findings from this audit:

| ID | Finding | Evidence | Impact |
|---|---|---|---|
| S1 | Per-run credit meter reports `creditChargeDelta: 0` (`creditMeasured: true`) while the T3 tenant balance dropped `400,700,000` base units (400.7 credits) during the audit, when 5 new visitor label DIDs were created. | `getCreditBalance()` 15775017683 → 15374317383; 6 audit metrics events all show delta 0; visitors 5 → 10. | Demo metrics/traction numbers understate T3 credit consumption. Public "T3 Credits Consumed" panel is not a reliable usage measure for visitor creation. |
| S2 | Historical metrics in `agents/.metrics.jsonl` mix pre-fix and audit data (15 historical + 6 audit events; historical `t3CreditsConsumed` 120321792; historical statuses released 10 / refunded 2 / held 3). | Backup at `/tmp/metrics.before-audit.jsonl`; diff computed. | `/metrics` is not clean adoption evidence. Archive/reset before any public demo; then keep only real user events. |
| S3 | `agents/.metrics.jsonl` mode is 644 (contains DID/payment data, no secrets). | `ls -la` output. | Low; set 600 if shared host. |
| S4 | Dashboard UI not visually verified; localStorage/sessionStorage session token handling not browser-tested. | Only HTTP 200 + API checked. | UI regressions could be missed. |
| S5 | No root Git repository; nested `agent-vault-starter/.git` exists. | `git status` fatal; `find` found nested `.git`. | If submitted as-is, an embedded repo can appear as an empty submodule on GitHub and omit files. Must be handled before submission. |
| S6 | No root LICENSE file (agent-vault-starter has Apache-2.0 only). | `find` for license files. | Submission/reuse rights unclear. |

## 10. Known limitations

- Live Arc Testnet and live Chainlink CRE were not executed (no `.env`, no deploy/CRE credentials, no `cre` CLI). No live deployment is claimed.
- Local chain demos hang after printing JSON until killed (pre-existing cleanup issue). Results were captured before kill; ports were cleared.
- Demo API session/rate/quota/idempotency state and SSE subscribers are in memory in one process; they reset on restart and do not scale horizontally.
- Attester is a local heuristic (or optional Confidential AI) service returning an unsigned local hash; not a T3 settlement oracle.
- `T3_TERMINAL_ATTESTER_API_KEY` is required outside `NODE_ENV=test`, but local demos auto-generate/read `agents/.local-attester-key`; production must set the env key.
- Amount/credits are tracked per session in base units; the default quota is 300,000,000 base units, which is larger than the 400.7 credits observed for 5 visitor DIDs.
- `agents/.metrics.jsonl` and `agents/.t3-visitors.json` are runtime state in the working folder (ignored), not part of source.
- No CI workflow exists (`.github/` absent).
- The dashboard has no router; it is one page with three buttons.
- Seller `GET /data` requires x402 payment: an unpaid request returns HTTP 402 (`{"error":"payment required",...}`) — verified live; `GET /health` returns 200.

## 11. Final build and test results

Run from `/Users/admin/Downloads/T3 Terminal-main` after the edits above:

| Command | Exit | Result |
|---|---|---|
| `pnpm install --offline` | 0 | Resolved 256, reused 196, added 0 |
| `pnpm build` | 0 | All workspace packages + CRE workflow compile (`cre/dist/workflow.wasm` built) |
| `pnpm typecheck` | 0 | All workspace packages pass |
| `forge test` | 0 | 3 suites, 21 tests passed, 0 failed, 0 skipped |
| `pnpm -r --if-present test` | 0 | 82 tests passed, 0 failed (ens 5, t3 5, erc8004 3, sdk 21, cre 13, x402-mw 5, web 5, mcp 1, agents 24) |
| `pnpm live:check` | 1 (expected) | 1 ok, 32 missing, 0 invalid, 6 manual — no live env configured |
| `pnpm demo:chain:honest` | timed out at 150 s after printing full JSON | honest result verified; cleanup hang |
| `pnpm demo:chain:bad` | timed out at 150 s after printing full JSON | bad result verified; cleanup hang |
| Live API checks (A–E) | — | All scenarios above executed with curl/node against `:8788`, `:8787`, `:8789→8791` temp attester, `:8790` temp demo API |

Note: `pnpm live:check` returns exit 1 by design when required live variables are missing; the shell pipeline used to inspect it masked the status in one early command and it was re-run cleanly (`live:check exit=1`).

## 12. DoraHacks submission readiness

Requirements from the event page: GitHub/GitLab link (required), demo video (required), deadline 2026/12/24 21:29 (UTC+5:30). Judging: traction 80% (T3 credits consumed across unique DIDs, user dashboard/analytics/proof), visibility 20%.

Status:
- Code build/tests: READY (build, typecheck, 21 Foundry + 82 TS tests pass).
- Live local demo (honest / bad / confidential): READY and exercised.
- T3 integration reuses existing org/agent/vault and existing DIDs: READY, with disabled settlement verdicts and honest unsigned local receipt.
- GitHub/GitLab link: NOT READY. No Git repository exists. Nested `agent-vault-starter/.git` and missing root license must be resolved. Secret files are git-ignored; verify with `git status` before the first push.
- Demo video: NOT READY. Not recorded.
- Live Arc/CRE: NOT READY. Not deployed or tested live in this environment.
- Traction evidence: WEAK. `agents/.metrics.jsonl` contains 15 historical pre-fix events plus 6 audit events; no real external users yet; credit metering under-reports visitor DID cost (S1).

Minimum path to submit: create a root Git repo with the current `.gitignore` (handle nested `.git`), add a license, record a demo video of the held/released/refunded/confidential flows, write the blockers honestly in the submission, and archive/reset the local metrics file before public use.

---

## 13. Final classification

### WORKING
- `POST /session`, `GET /activity` (auth), `POST /demo/preset/honest|bad|confidential`, `GET /metrics`, `GET /proof/:paymentId`, `GET /health` on the demo API.
- Honest flow: released, reputation updated (475/475), proof + shareText correct.
- Bad flow: refunded, seller score 300 with `lost: 1`, buyer 475, proof correct.
- Confidential flow: held, hash-bound local unsigned receipt, empty `verifierDid`, no release/dispute tool calls, evidence hashes independently verified.
- Attester auth, evidence storage/read, evaluate with hash check, 422 on mismatch, 503 on T3 backend.
- Demo API auth, idempotency replay, duplicate safety, CORS allowlist, 502 on backend/T3 failure.
- Local chain demos (honest released, bad refunded) on Anvil, with known post-JSON hang.
- T3 identity/config reuse, contract version `0.1.0`, visitor DID reuse, `store` denied with 403, `runConfidentialCheck` throws.
- `pnpm build`, `pnpm typecheck`, `forge test` (21), workspace tests (82).

### FIXED (in this audit)
- `.env.example` now documents all active variables with accurate placeholders and comments.
- Removed unused `ARC_EXPLORER_URL` from the template (no consumer).
- `.gitignore` now covers Rust target, tsbuildinfo, tool state folders.
- Removed confirmed unused dependencies (`sdk` zod, `t3` viem, `x402-mw` `@x402/evm`); lockfile refreshed.

### FIXED (earlier remediation, re-verified in this audit)
- H1 T3 settlement disabled and safe local hash-bound path.
- H2 attester authentication and error handling.
- H3 demo API session/rate/quota/idempotency/CORS/metrics hardening.

### NOT WORKING
- Nothing in the tested local scope is broken. The post-result hang in `pnpm demo:local:*` / `demo:chain:*` cleanup is a known defect (results print, process does not exit).

### NOT TESTED
- Live Arc Testnet deployment and live end-to-end run.
- Live Chainlink CRE simulation/deployment.
- ENS registration, ERC-8004 registration, reputation mirror, World ID adapter live paths.
- T3 `check` vault invoke through the verifier agent (skipped to avoid credit spend).
- Browser/visual check of the dashboard and its buttons/SSE rendering.
- Rate-limit and credit-quota exhaustion on the live demo API (unit tests cover them).

### OPTIONAL
- T3 integration (runtime uses it for visitor labels only; core local demo works without it).
- Chainlink Confidential AI attester (`T3_TERMINAL_AI_ATTESTER`).
- ENS, ERC-8004, principal sponsorship, World ID.
- Dashboard direct Arc event watching (`VITE_*` addresses).

### SAFE TO REMOVE
- Build output folders (`*/dist`, `contracts/out`, `contracts/cache`, `agent-vault-starter/target`, `broadcast`) — regenerated by build; already ignored (except check before packaging).
- `cre/.evidence/*` test evidence files (208 KB, ignored; do not ship).
- `.freebuff/`, `.cloud-attachments/` (tool state, now ignored).
- `agents/.metrics.jsonl` historical pre-fix events (archive first; do not treat as genuine usage).
- Unused dependency entries already removed.

### MUST KEEP
- `my-t3n-app/.env` (existing T3 config and keys; mode 600, never commit).
- `agents/.local-attester-key` (mode 600, ignored; local demo auth).
- `agents/.t3-visitors.json` (map of visitor label DIDs; mode 600, ignored; deleting would cause new DID creation and credit use).
- `agents/.metrics.jsonl` until provenance review/archive is done.
- `cre/config.example.json`, `cre/workflow.yaml`, `cre/src/workflow.ts` and compiled `cre/dist/workflow.wasm`.
- `contracts/` sources and scripts, `sdk/`, `x402-mw/`, `mcp/`, `agents/`, `web/`, `t3/`, `ens/`, `erc8004/`.
- `agent-vault-starter/` source, `Cargo.toml`, `LICENSE` (needed to rebuild the T3 vault WASM).
- `T3_PROGRESS.md`, `T3_SECURITY_REVIEW.md`, `T3_TEST_PLAN.md`, `T3_ARCHITECTURE.md`, `README.MD`, `LIVE_SETUP.md`, `LIVE_DEMO.md`.
