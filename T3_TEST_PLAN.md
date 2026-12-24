# T3 Terminal T3 Test Plan

Audit date: 2026-12-20. **Updated 2026-12-23 after Stage B.** Sections 1-2 are the pre-implementation baseline and original planned tests (the T3-settlement acceptance criteria there are superseded: T3 settlement verdicts are now disabled). Section 3 records the 2026-12-21 remediation results (historical; `/session` flow superseded by Stage B). **Section 4 records the current Stage B results: workspace 100/100, Foundry 21/21, 17/17 headless browser checks. All T3 calls in tests are mocked; there is no live T3 verification.**

## 1. Baseline test results (unmodified source, pre-remediation)

Environment: macOS arm64, Node v26.7.0, pnpm 11.5.2, forge 1.10.1, Solidity 0.8.24. `cre` CLI is not installed on this host.

| Check | Command | Result | Details |
|---|---|---|---|
| Foundry tests | `forge test` | PASS | 21/21: T3TerminalEscrow 13, WalletPrincipalVerifier 4, WorldIdVerifierAdapter 4 |
| Dependency install | `pnpm install --frozen-lockfile` | PASS | Added `node_modules/` only |
| Typecheck | `pnpm -r typecheck` | FAIL then PASS | First run failed before `@t3-terminal/sdk` was built; passed after build |
| Build | `pnpm -r build` | PASS | All packages built; `cre` compiled `dist/workflow.wasm` |
| Unit tests | `pnpm -r --if-present test` | PASS | 60 tests, 0 fail: sdk 21, ens 5, erc8004 3, cre 8, x402-mw 5, web 5, mcp 1, agents 12 |
| Local/chain demos | `pnpm demo:local:*`, `pnpm demo:chain:*` | Expected output, then hang | Pre-existing cleanup hang after JSON output |
| Live demos | `pnpm demo:live:*` | NOT RUN | Require Arc testnet keys and deployed CRE |
| CRE check/simulate | `pnpm cre:check` / `cre workflow simulate` | NOT RUN | `cre` CLI unavailable on macOS host |

## 2. Required integration tests (original plan; see Section 3 for current coverage)

- Unit: missing credentials, malformed DIDs, redaction, metrics idempotency, concurrency.
- Contracts: keep all 21 existing tests; add replay, expiry, zero amount, `markDelivered` overwrite, deadline release, report hash/signature binding in a reviewed future change.
- Identity/permissions: DID binding, single-function grant, denied `store`/`forget`, window expiry.
- Secrets: canary absent from responses, metrics, proof, bundles, logs, calldata; attester fails closed without key; evidence routes authenticated.
- Verification: hash binding, tamper rejection, T3 fail-closed, AI parse/fallback behavior, activity log.
- Replay/signature: report replay rejected by escrow state; demo idempotency; evidence hash mismatch.
- Settlement/refund: honest released, bad refunded, no non-verifier settlement, escrow zero after terminal state.
- Metrics: persisted counts, unique DIDs, real credit delta, safe share text.
- End-to-end: honest/bad/confidential scenarios, no unsafe release, secret scan, live Arc when credentials exist.

**Superseded criterion:** the original plan expected the confidential preset to return a T3 vault verdict and release escrow. That is unsafe with the deployed fixed-rule vault. The current requirement is that the confidential preset verifies with deal-bound hashes and keeps escrow `held`; T3 settlement verdicts are disabled.

## 3. Verified results after remediation (2026-12-21; historical pre-Stage B, session flow superseded by Section 4)

> Superseded test counts and commands: see Section 4 for current results (workspace 100/100, Foundry 21/21, browser 17/17).

Environment: macOS arm64, Node v26.7.0, pnpm 11.5.2, Foundry Solidity 0.8.24. Servers used for HTTP checks: demo API on `http://localhost:8788`, dashboard on `http://127.0.0.1:5173`, local attester on `http://localhost:8787`. No secrets were printed.

### 3.1 Build, typecheck, and test suites

| Check | Command | Result |
|---|---|---|
| Foundry tests | `forge test` | PASS: 21/21 (T3TerminalEscrow 13, WalletPrincipalVerifier 4, WorldIdVerifierAdapter 4) |
| Build | `pnpm build` | PASS: all packages including `t3`, `cre`, `web`; `cre/dist/workflow.wasm` built |
| Typecheck | `pnpm typecheck` | PASS: all packages |
| Workspace tests | `pnpm -r --if-present test` | PASS: 82/82 (ens 5, t3 5, erc8004 3, sdk 21, cre 13, x402-mw 5, web 5, mcp 1, agents 24) |

Test breakdown added by this remediation:
- `t3/test/creditMeter.test.ts` (5): T3 settlement disabled; contract version mismatch; credit-meter serialization; balance-read failure throws; negative delta clamps to zero.
- `cre/test/attester.test.ts` (8 tests total): required key; local hash-bound honest evaluate; junk delivery; hash mismatch 422; missing/wrong auth 401 on evidence PUT/GET and evaluate; malformed JSON/missing fields/bad payment ID 400; missing evidence 404; T3 backend 503 fail-closed.
- `agents/test/demoApi.test.ts` (11): session required/401; preset and idempotency validation 400; honest run; confidential held + hash-bound; honest/bad/confidential distinct; duplicate replay; same-session concurrency serialized; session rate limit 429; credit quota 429; credit failure 502 with no zero event; CORS allowlist; activity stream auth.
- `agents/test/metricsStore.test.ts` (1): 20 concurrent metric writes, no loss, unmeasured events excluded from credit sum.
- `sdk/test/client.test.ts`: evidence publish sends bearer auth and `inspectDelivery` exposes `specHash`.
- Existing `confidentialAi.test.ts` updated to pass the required attester key and bearer header.

### 3.2 Live demo API flows (secured endpoints)

| Flow | Request | Observed result |
|---|---|---|
| Session auth missing | `POST /demo/preset/confidential` with no Authorization | HTTP 401 |
| Session auth wrong | `POST /demo/preset/honest` with `Bearer wrong` | HTTP 401 |
| Unknown preset | `POST /demo/preset/unknown` with valid session | HTTP 400 |
| Missing idempotency | `POST /demo/preset/honest` with valid session, no `X-Idempotency-Key` | HTTP 400 |
| Honest preset | `POST /demo/preset/honest` with session + idempotency key | HTTP 200; payment `0xc528d212...164113`; outcome `released`; local heuristic; `receiptType: local-unsigned-hash`, `signed: false`; `verifierDid: ""` |
| Bad preset | `POST /demo/preset/bad` with session + idempotency key | HTTP 200; payment `0x9fdc08ae...a397da`; outcome `refunded`; `deliveredOk: false`; local heuristic; unsigned local receipt |
| Confidential preset | `POST /demo/preset/confidential` with session + idempotency key | HTTP 200; payment `0x2c45d93a...4e53be`; outcome `held`; `source: local-attester-hash-bound`; attester engine `heuristic`; receipt `0xcb9667e9...afc785`; `receiptType: local-unsigned-hash`; `signed: false`; `verification.verifierDid: ""`; no escrow release |
| Duplicate request | Same session + same idempotency key | HTTP 200 with `idempotency-replayed: true`; same payment ID; no second run |
| CORS allowed | `GET /metrics` with `Origin: http://127.0.0.1:5173` | `access-control-allow-origin: http://127.0.0.1:5173` |
| CORS denied | `GET /metrics` with `Origin: http://evil.example` | HTTP 200 without `access-control-allow-origin` |
| Attester unauth evidence | `GET /spec/<paymentId>` without auth | HTTP 401 |
| Confidential proof | `GET /proof/0x2c45d93a...4e53be` | Public fields only; `status: held`; `verifierDid: ""`; share text says "recorded" (not "settled") for `held` |

Confidential live checks: demo API calls the local attester with the buyer's `inspection.specHash` and `inspection.responseHash`. The attester recomputes both from stored evidence and rejects mismatches. Escrow stays `held` because the preset passes `autoResolve: false`; the API defaults missing outcome status to `held`, not `released`.

### 3.3 Chain end-to-end demos (local Anvil)

| Flow | Command | Result |
|---|---|---|
| Honest chain flow | `pnpm demo:chain:honest` | PASS. Payment `0xccac229e...a2f9bc7`, status `released`, buyer `1975000000`, seller `25000000`, escrow `0`, seller/buyer score 475/475, spec and response hashes matched. Printed JSON then needed manual stop (known cleanup hang). |
| Bad chain flow | `pnpm demo:chain:bad` | PASS. Payment `0x5e40f9cf...98e707`, status `refunded`, buyer `2000000000`, seller `0`, escrow `0`, seller score 300/lost 1, buyer score 475, attester `deliveredOk: false`, unsigned local receipt. Printed JSON then needed manual stop. |

Limit: live Chainlink CRE on Arc testnet was not run; `cre` CLI and deploy credentials are unavailable. Chain proof uses local Anvil with a local reporter key. CRE workflow and contracts were not changed.

### 3.4 Security negative tests (in-process or live)

| Test | Observed result |
|---|---|
| Attester starts with empty key outside test mode | Throws `T3_TERMINAL_ATTESTER_API_KEY is required` |
| Attester evidence PUT/GET and evaluate without auth | HTTP 401 |
| Attester wrong bearer on evidence/evaluate | HTTP 401 |
| Attester malformed JSON / missing fields / bad payment ID | HTTP 400 |
| Attester missing evidence | HTTP 404 |
| Attester evidence hash mismatch | HTTP 422 `evidence hash mismatch` before judging |
| Attester with `T3_TERMINAL_VERIFIER_BACKEND=t3` | HTTP 503 `t3_settlement_verdicts_disabled`; no heuristic fallback |
| Direct `runConfidentialCheck` call | Rejects with `T3 settlement verdicts are disabled` |
| Wrong T3 contract version | `assertContractVersionMatches("9.9.9", "0.1.0")` rejects with version mismatch; empty version rejects |
| Credit meter concurrent calls | Serialized (`maxActive = 1`); deltas sum correctly |
| Credit balance read failure | Throws; no zero returned |
| Demo API credit/identity measurement failure | HTTP 502; zero metrics events written |
| Confidential preset with honest delivery | HTTP 200, outcome `held` (not released); local hash-bound verification only |
| Duplicate concurrent requests | One run, one event, same payment ID replayed |
| Same-session concurrent different keys | Serialized (`maxActiveRuns = 1`), two events |
| Per-session request limit | Second request HTTP 429 with `Retry-After` |
| Per-session credit quota | First request accepted; next HTTP 429 `session credit quota exceeded`; no extra run/event |
| Unknown preset / missing idempotency key | HTTP 400; no run/event |
| Activity stream without session | HTTP 401 |
| Secret scan | 141 source/text files scanned, `secretHits: []` (build output and secret files excluded) |
| Key file modes | `my-t3n-app/.env`, `agents/.t3-visitors.json`, `agents/.local-attester-key`: mode 600; new key file ignored by `.gitignore` |

### 3.5 Metrics and remaining limitations

- `/metrics` returned persisted counts. The store still includes historical pre-fix audit events, so `t3CreditsConsumed` includes earlier T3 vault-check charges (`120321792` base units) and `confidentialVerificationsRun` includes old T3 runs. Confidential events after the fix recorded `escrowStatus: held`, `creditChargeDelta: 0`, `creditMeasured: true`, `verifierDid: ""`. Archive or reset the metrics file before a clean public demo.
- T3 credit delta is measured around visitor-DID creation only. In the live run it was `0` (`creditMeasured: true`); no T3 vault check ran.
- Demo sessions, rate limits, quotas, and idempotency are in memory: they reset on restart and do not coordinate across processes.
- Attester `/t3-terminal/evaluate` has no nonce/rate limit; on-chain escrow state remains the final double-resolution guard.
- Existing escrow risks remain (unchanged contracts): `markDelivered` overwrite, deadline release without delivery, dispute liveness, CRE forwarder/owner trust, unsigned attestation not bound in `Verifier`.

### 3.6 Reproducible commands

```bash
# Existing checks
forge test
pnpm build
pnpm typecheck
pnpm -r --if-present test

# Local stack
pnpm demo:web-api          # demo API on :8788 (starts local attester/seller)
pnpm dev:web               # dashboard on :5173 (use 127.0.0.1 in this environment)

# Secured preset flow (session token + idempotency key; do not print secrets)
BASE=http://localhost:8788
TOKEN=$(curl -sS -X POST "$BASE/session" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).token||""))')
curl -sS -X POST "$BASE/demo/preset/honest?runId=demo-1" \
  -H "Authorization: Bearer $TOKEN" -H "X-Idempotency-Key: honest-1"
curl -sS -X POST "$BASE/demo/preset/bad?runId=demo-2" \
  -H "Authorization: Bearer $TOKEN" -H "X-Idempotency-Key: bad-1"
curl -sS -X POST "$BASE/demo/preset/confidential?runId=demo-3" \
  -H "Authorization: Bearer $TOKEN" -H "X-Idempotency-Key: conf-1"
curl -sS "$BASE/metrics"
curl -sS "$BASE/proof/<paymentId>"

# Negative live checks
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$BASE/demo/preset/confidential" -H 'X-Idempotency-Key: x'
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$BASE/demo/preset/unknown" \
  -H "Authorization: Bearer $TOKEN" -H 'X-Idempotency-Key: x'
# Attester route (port 8787) without auth should return 401:
curl -sS -o /dev/null -w '%{http_code}\n' \
  http://localhost:8787/spec/0x1111111111111111111111111111111111111111111111111111111111111111

# Chain end-to-end demos (print JSON, then need manual stop on this host)
pnpm demo:chain:honest
pnpm demo:chain:bad

# T3 settlement backend must fail closed (in-process tests cover 503; live example):
T3_TERMINAL_VERIFIER_BACKEND=t3 pnpm --filter @t3-terminal/cre attester
# then POST /t3-terminal/evaluate with valid auth and matching evidence -> 503
```

See `T3_SECURITY_REVIEW.md` Sections 10-16 for the 2026-12-21 finding status, and Section 17 for current Stage B security status and residual risks.

## 4. Stage B results (2026-12-23; all T3 calls mocked)

Scope: verified-wallet onboarding, SQLite persistence, encrypted agent keys, explicit agent provisioning and vault check, private proofs with share/revoke, metrics v2, H1/H2 fixes. Stage B uses **only the mock T3 client** (`T3_TERMINAL_T3_BACKEND=mock`). No live T3 call, funding, grant, agent creation, deletion, invocation, quickstart, deployment, or mainnet change was made. Legacy `agents/.metrics.jsonl` was not modified (21 lines, 13615 bytes).

### 4.1 Mocked vs live T3 verification

| Area | Stage B status | Evidence |
|---|---|---|
| Unit/HTTP tests for onboarding, auth, agent, runs, proofs, metrics, budgets | **Mocked T3** | `agents/test/demoApi.test.ts` (25), `agents/test/childEnv.test.ts` (4), plus existing suites |
| Headless browser checks | **Mocked T3** | Vite proxy -> API `127.0.0.1:8790` -> mock T3 client |
| Live T3 create agent / grant / check / invoke | **NOT VERIFIED; NOT RUN** | No live T3 call is allowed in Stage B. Stage C not started. |
| Live T3 `check` response shape | **UNKNOWN** | Not defined in SDK types. UI shows "received (response shape unconfirmed)" when `result.ok` is not boolean. |
| Live CRE + Arc testnet dispute flow | **NOT RUN** | Still a blocker (Sections 14, 17.7) |
| Cost measurements | **ESTIMATES ONLY** | Earlier runs; not measured current costs |

The mock T3 client returns synthetic IDs and performs no network request. Tests must not be read as proof of live T3 behavior, T3 billing, or T3 verification.

### 4.2 Results

| Check | Command | Result | Details |
|---|---|---|---|
| Foundry tests | `forge test` | PASS | 21/21 (T3TerminalEscrow 13, WalletPrincipalVerifier 4, WorldIdVerifierAdapter 4) |
| Build | `pnpm build` | PASS | exit 0 |
| Typecheck | `pnpm typecheck` | PASS | exit 0 |
| Workspace tests | `pnpm -r --if-present test` | PASS | **100/100**: agents 42, sdk 21, cre 13, t3 5, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1 |
| Agents tests | `pnpm --filter @t3-terminal/agents test` | PASS | **42/42**: demoApi 25, childEnv 4, checkLiveEnv 4, mirrorConfig 8, metricsStore 1 |
| Headless browser | CDP script with headless Chrome 160 | PASS | **17/17 checks**; see 4.4 |
| Live T3 call | - | NOT RUN | Prohibited in Stage B; needs Stage C approval |

### 4.3 Stage B security tests (in `agents/test/demoApi.test.ts` and `childEnv.test.ts`)

- Wallet sign-in: nonce/domain/URI/chain ID/expiry binding, signature verification, single-use nonce, wrong chain or signer rejected, malformed cookie -> 401.
- Session and CSRF: missing/wrong CSRF header rejected, `/auth/csrf` rotation, logout clears session, owner-only access to `/me`, runs, proofs, shares.
- H2 atomicity: creation slot and grant reservations are atomic; create failure releases both; grant failure releases only grant; concurrent provisioning cannot exceed the daily limit; one agent per wallet.
- M1: per-wallet revoke limit (5/min) and per-IP limit (10/min).
- M2: production Secure cookie fail-closed on `T3_TERMINAL_COOKIE_SECURE=0`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`, or `cookieSecure: false`; local dev requires explicit opt-in.
- M3: cross-process idempotency unique conflict -> 409; same key replays.
- H1: child env allowlists (4 tests) exclude T3 keys, agent/encryption keys, wallet private keys, and unrelated env; MCP child gets only its allowlisted keys.
- L3: audit row stores actual nonce chain ID. L2: malformed cookie handled safely.
- Proofs: private by default; share token stored hashed and expiring; revoke one token or all shares; revoked/unknown token -> 404 (or 401/403 as designed); revoked link cannot read.
- Budgets: tenant daily credit budget, grant reserve, per-agent daily budget, global agent budget, agent check reserve, checks per agent per day, preset runs per user per day enforced from SQLite `budget_ledger`.
- Metrics v2: demo/local-test/audit/legacy events excluded from adoption; genuine users require a successful production `t3_agent_check`; legacy metrics file untouched.
- Rate limits: nonce/verify per IP, preset per user/IP, check per user, proof per user/IP, share per user, revoke per user/IP; HTTP 429 with Retry-After.

### 4.4 Headless browser checks (17/17 pass)

Setup: headless Chrome 160 via CDP; Vite dev server on `127.0.0.1:5174` with same-origin proxy to API `127.0.0.1:8790`; API with mock T3 client (`T3_TERMINAL_T3_BACKEND=mock`), `T3_TERMINAL_ENV=local-test`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`; injected EIP-1193 test wallet using a local test signer account (`0x70997970c51812dc3a010c7d01b50e0d17dc79c8`, well-known Hardhat key). Temporary DB, test script, and test servers were removed/stopped after the run. This is a synthetic test wallet, not a real wallet extension and not HTTPS.

Checks covered:

1. Signed-out state and notice for run actions.
2. Wallet connect and `personal_sign` sign-in.
3. Session cookie is HttpOnly.
4. Reload keeps session and rotates CSRF via `/auth/csrf`.
5. Agent provisioning via explicit button succeeds (mock T3).
6. One-agent-per-wallet state is shown.
7. Vault check runs and shows no fake credit when the response shape is unconfirmed.
8. Demo run starts with a server-generated run ID.
9. SSE activity stream updates the run.
10. Run metrics update after the demo.
11. Proof share link creation works.
12. Share link can be read without a session cookie.
13. "Revoke share links" revokes the share.
14. Revoked share link returns 404.
15. Logout ends the session.
16. After logout, protected API returns 401.
17. Reload after logout stays signed out.

Not covered: real browser wallet extension, HTTPS/Secure cookie path in a browser, public deployment, mobile browsers, screen sizes.

### 4.5 Reproducible commands (Stage B)

```bash
# Build and tests (T3 mocked in tests)
forge test
pnpm build
pnpm typecheck
pnpm -r --if-present test

# Local stack: API with mock T3 + Vite same-origin proxy (local HTTP dev only)
# Terminal A
T3_TERMINAL_ENV=local-test T3_TERMINAL_ALLOW_INSECURE_COOKIES=1 pnpm demo:web-api
# Terminal B
pnpm dev:web
# Open http://127.0.0.1:5173 and sign in with a browser wallet

# Public health and metrics
curl -sS http://127.0.0.1:8788/health
curl -sS http://127.0.0.1:8788/metrics

# Negative auth checks (no cookie -> 401)
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/me
curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8788/agent/provision
```

Never set `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1` or `T3_TERMINAL_COOKIE_SECURE=0` on a public or production host. Stage B ends here; Stage C (live T3 adapter) waits for explicit approval with exact operation, estimated cost, and receiving DID. See `T3_SECURITY_REVIEW.md` Section 17 for security boundaries and residual risks.

---

## 5. Stage C results (2026-12-23; all T3 calls mocked)

### 5.1 Scope

Stage C implementation and automated tests only. No T3 network call, admin session initialization, agent creation/deletion, funding, delegation, probe, check, invocation, quickstart rerun, deployment, or mainnet change was executed. Mock remains the default. `agents/.metrics.jsonl` stayed at 21 lines, 13615 bytes, mtime 2026-12-23 19:26:46.

### 5.2 Results

| Check | Result |
|---|---|
| `pnpm build` | exit 0 |
| `pnpm typecheck` | exit 0 |
| `forge test` | 21/21 pass (contracts unchanged) |
| `pnpm -r --if-present test` | 114/114 pass |
| Package breakdown | agents 51, sdk 21, cre 13, t3 10, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1 |
| Legacy metrics file | unchanged (21 lines, 13615 bytes) |
| Live T3 calls | 0 |

Stage C added 14 tests:

- `t3/test/onboardingClient.test.ts` (5): probe classification (403 `function_not_delegated` only), no automatic readback/activity follow-up, exact check grant row, insufficient-credit and success probe handling.
- `agents/test/t3StageC.test.ts` (9): gate binding/replay/substitution/expiry; full delegation document drift; gated create-only provisioning and ambiguous-intent block; separate before/after snapshots and drift stop; funded check preconditions and separate activity verification; unfunded probe denial evidence and funding prerequisites; mock rollback without revocation; fail-closed live config and reserve minimum; live HTTP pilot allowlist and approval nonce.

### 5.3 Safeguard coverage

1. Approval gate exact binding and single-use nonce: covered by the gate test and all live adapter calls.
2. Insufficient credit/inconclusive probes never become denial: covered by probe classification and live probe/funding test.
3. Complete delegation document before/after comparison: covered by pure drift mutations and live grant drift test.
4. Mock backend default: covered by config default test and existing Stage B tests.
5. Settlement verdicts disabled: existing `t3/test/creditMeter.test.ts` still passes.
6. No automatic follow-up live operation: covered by wrapper call assertions and live grant/check/fund call assertions.

### 5.4 Reproducible commands (Stage C)

```bash
pnpm --filter @t3-terminal/t3 build
pnpm build
pnpm typecheck
pnpm test
wc -l -c agents/.metrics.jsonl
```

No live T3 command was run. The live pilot waits for the approvals in `T3_SECURITY_REVIEW.md` Section 18.8.

---

## 6. Stage C.2 results (2026-12-24; historical Stage C.2.1; superseded by Section 7)

### 6.1 Scope

Stage C.2 remediates all Stage C.1 audit findings (H-1, M-1 to M-4, L-1 to L-5)
in code and automated tests only. No T3 network/API call, admin session init,
agent create/delete/fund, delegation change, probe, check, invocation, quickstart,
deployment, or mainnet change was run. Mock remains the default. No live T3
behavior is validated.

### 6.2 Results

| Check | Command | Result | Details |
|---|---|---|---|
| Build | `pnpm build` | PASS | exit 0 |
| Typecheck | `pnpm typecheck` | PASS | exit 0 |
| Workspace tests | `pnpm -r --if-present test` | PASS | **125/125**, 0 failed, 0 skipped |
| Package breakdown | - | PASS | agents 61, t3 11, sdk 21, cre 13, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1 |
| Foundry tests | `forge test` | PASS | **21/21**, 0 failed, 0 skipped |
| Legacy metrics | `wc -l -c agents/.metrics.jsonl` | unchanged | 21 lines, 13615 bytes |
| Live T3 calls | - | 0 | Prohibited; mocked only |

### 6.3 New Stage C.2 test coverage

- **H-1 (historical):** T3 funding success plus local DB failure leaves `succeeded` intent and zero local balance; retry blocked before T3; `confirm_not_funded` refused. Ambiguous timeout leaves `ambiguous` intent, never auto-retries, and blocks another attempt. **Stage C.2.3 change:** `confirm_funded` and `confirm_not_funded` are now disabled for `submitted` and `ambiguous`; activity reads cannot resolve funding. Duplicate gate, concurrent gates, and two SQLite connections still allow exactly one T3 funding call.
- **M-1:** gated before/after snapshots and `verify_grant` activation; missing gate; tampered document JSON; stale after-snapshot taken before grant; missing grant attempt; wrong organisation binding; wrong contract version; delegation drift.
- **M-2:** stale activity after a newer probe operation; activity outside window; missing operation id; wrong-agent operation id; failed check operation; zero-row `actor_verified` update rejection; SDK cursor pagination finds a newer entry (`before_seq` passed from `next_seq`); exhausted pagination fails safely.
- **M-3:** mock config with injected live client; live config with injected mock client; missing pilot wallet; invalid protected verifier configuration; existing wrong-wallet HTTP test.
- **M-4 (historical):** legacy helpers, raw exports, and old gated bridge tests were replaced in Stage C.2.3. Current tests assert legacy helpers always fail closed regardless of environment, no bridge exists, package exports only root, and generated output has no raw wrapper.
- **L-1 to L-4:** expired gate state committed; revocation gate rejection keeps `active`, protected verifier rejected, ambiguous delete and post-success persistence failure keep unresolved state; early check gate validation reserves no budget, deterministic consume-time rejection releases reservations, timeout keeps them; concurrent probes keep exact operation/gate associations.
- **L-5:** existing Stage C tests were updated to the stricter evidence model and kept; no assertions were weakened.

### 6.4 Unverified behavior

- Real T3 SDK wire behavior, live `check` response shape, live activity log rows/filter pagination, and exact credit charges were not exercised. Pagination uses installed SDK 5.49.0 declarations (`before_seq`/`next_seq`).
- T3 has no per-operation correlation field in the activity entry used here; verification binds operation id, window, sequence monotonicity, and actor/org/contract/function/outcome.
- A fully compromised host process can bypass approval gates and read local secrets; gates are an application-level control.

### 6.5 Reproducible commands

```bash
pnpm build
pnpm typecheck
pnpm -r --if-present test
forge test
wc -l -c agents/.metrics.jsonl
```

No live T3 command was run.

---

## 7. Stage C.2.3 remediation results (2026-12-24; all T3 calls mocked)

### 7.1 Scope

Stage C.2.3 fixes every actionable Stage C.2.2 audit finding in local source and tests only. No T3 session, network/API call, credit use, agent create/delete/fund/delegate/probe/invoke, contract, wallet, deployment, CRE, Arc, or mainnet action was run. Mock remains the default. No live T3 behavior is validated. Stage C.2 test descriptions in Section 6 are historical where they describe activity-based funding reconciliation or `confirm_deleted`; those paths are now disabled.

### 7.2 Validation results

| Check | Command | Result | Details |
|---|---|---|---|
| Build | `pnpm build` | PASS | exit 0 |
| Typecheck | `pnpm typecheck` | PASS | exit 0 |
| Workspace tests | `pnpm -r --if-present test` | PASS | **133/133**, 0 failed, 0 skipped |
| Package breakdown | - | PASS | agents 70, t3 10, sdk 21, cre 13, ens 5, web 5, x402-mw 5, erc8004 3, mcp 1 |
| Foundry tests | `forge test` | PASS | **21/21**, 0 failed, 0 skipped |
| Legacy metrics | `wc -l -c agents/.metrics.jsonl` | unchanged | 21 lines, 13615 bytes |
| Live T3 calls | - | 0 | Prohibited; mocked only |

Generated output inspection: `t3/dist` contains no `LiveOnboardingT3`, no gated bridge, and no default raw SDK factory; package exports only `.`. Direct SDK live import remains only in trusted `agents/src/t3LiveSdk.ts`; `my-t3n-app/quickstart.ts` is a guarded unsafe example outside the trust boundary. Secret scan printed no secret values.

### 7.3 Stage C.2.3 regression coverage

- **Funding (C-1/C-2/H-2):** empty/fabricated activity read cannot resolve `submitted` or `ambiguous`; activity reconciliation read is disabled; both confirmation actions are refused for `submitted`/`ambiguous`; wrong sequence, amount, agent, contract, or gate on `succeeded` is refused; safe `intent_created` cancel works; successful T3 call plus local DB failure leaves unresolved state; ambiguous timeout survives restart and blocks duplicate funding; concurrent/duplicate gates cannot double-fund.
- **Revocation (H-1):** absence is `absent_unverified`, never deletion; `confirm_deleted` is always refused; `unclassified > 0` and missing `unclassified` block; duplicates, incomplete pagination, page-cap exhaustion, cursor loops, and pagination errors fail closed; existing agent remains `revoke_pending`; protected verifier remains blocked; no automatic deletion retry.
- **Activity (M-1):** skewed timestamps outside the operation window but inside the gate window are rejected; ascending sequence order and duplicate sequence across pages are rejected; gate-bound windows cannot be changed after approval; existing wrong agent/function/outcome/operation/staleness tests remain. Activity is correlation evidence only.
- **Packages (M-2):** public exports contain no raw mutation client, default SDK factory, or gated bridge; legacy helpers fail closed regardless of environment flags; package exports only root; generated output contains no raw wrapper. `quickstart.ts` requires two explicit unsafe flags before any SDK call.
- **Migrations:** existing v2/v3/v4 preservation, rollback, unresolved-state, and concurrent gate-consumption tests remain. `t3_funding_intents.status` uses `intent_created` before submission and `submitted` before any external call.
- **No live proof:** these tests use fake SDK responses and installed SDK 5.49.0 declarations only. They do not prove live T3 funding ledger state, live `listAgents` completeness, or live activity ordering/skew.

### 7.4 Readiness decisions

| Operation | Decision |
|---|---|
| Agent creation | Unverified |
| Agent funding | Unverified |
| Delegation | Unverified |
| Vault check | Unverified |
| Agent revocation | Disabled |
| Activity verification | Unverified |

No live T3 operation is approved.

## 8. Stage C.2.5 remediation results (2026-12-24; all T3 calls mocked)

Stage C.2.5 fixes the Stage C.2.4 audit findings F-1 to F-4 (`T3_SECURITY_REVIEW.md` Section 21). New tests live in `agents/test/t3StageC.test.ts`:

| Test | Covers |
|---|---|
| `C.2.5 F-1: two SQLite connections racing past the precheck reserve funding exactly once` | Two independent connections on one database file; exactly one `fundAgent` call; one `completed` intent. |
| `C.2.5 F-1: a precheck that passed before another process completed funding cannot submit a second transfer` | The exact audit race; completed funding blocks a later attempt; the database refuses a second non-failed intent; refused gate stays unconsumed. |
| `C.2.5 F-1: interruption before or after T3 submission leaves a non-retryable intent that survives restart` | Crash between reservation and the T3 call (`intent_created`); crash after submission (`ambiguous`); restart preserves both; no further T3 call. |
| `C.2.5 F-1: no T3 call when the reservation is refused for agent state` | `revoke_pending`, already funded, and non-live agents are refused with no T3 call. |
| `C.2.5 F-2: live revocation is disabled on every path and never marks an agent revoked` | Onboarding, live client, and CLI paths; `deleteAgent` results `false`, `undefined`, partial, `registryRecordDeleted` false/true; protected verifier; gate never consumed. |
| `C.2.5 F-2: live HTTP /agent/revoke is disabled and returns no alreadyRevoked claim` | The API route returns 503 `live_revocation_disabled`, `revoked: false`, no `reused`/`alreadyRevoked`. |
| `C.2.5 F-3: activity verification is not a funding prerequisite; a direct 403 denial still is` | Funding with `activity_verified = 0`; no activity read; `ledgerVerification: "unverified"` in response and audit (F-4). |

The previous `L-2` revocation test asserted that a resolved live deletion marked the agent revoked. That behaviour is now forbidden, so the test was replaced by the two F-2 tests above rather than weakened. The migration test now expects schema version 5.

Commands: `forge test`, `pnpm build`, `pnpm typecheck`, `pnpm -r --if-present test`. The demo API harness left its second SQLite connection open, which failed 24 tests on Windows with `EBUSY`; it now closes that connection, with no assertion changed. Two demo API tests that assert POSIX mode 600 still fail on Windows, because Windows does not enforce mode bits. They are left failing rather than skipped: the limitation is real there.

Results on Windows 11, Node 22, pnpm 11.5.2 (2026-12-24): workspace **138 of 140 pass** (agents 75/77, sdk 21, cre 13, t3 10, ens 5, web 5, x402-mw 5, erc8004 3, mcp 1); the 2 failures are the POSIX mode tests above. Foundry 21/21. `pnpm build` and `pnpm typecheck` exit 0. This stage was not run on Linux.

### 8.1 Readiness decisions

| Operation | Decision |
|---|---|
| Agent creation | Unverified |
| Agent funding | Unverified (do not approve) |
| Delegation | Unverified |
| Vault check | Unverified |
| Agent revocation | Disabled |
| Activity verification | Unverified, correlation only |

No live T3 operation is approved. No live T3 or external operation occurred in Stage C.2.5.
