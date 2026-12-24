# T3 Terminal T3 Progress

Last updated: 2026-12-24 after Stage C.2.3 complete security remediation. **Stage B (verified-wallet onboarding with mock T3 client) is complete. Stage C.1 findings are fixed in Stage C.2.1. Stage C.2.2 audit verdict was NOT READY. Stage C.2.3 fixes every actionable audit finding fail-closed in local code and tests; the live pilot has not started.** Stage C.2.1 text below is historical where Section C.2.3 supersedes it. T3 settlement verdicts are **disabled** because the deployed vault contract cannot bind deal evidence. The safe path is CRE + local hash-bound attester, and CRE + `Verifier` remain the settlement authority. No live T3 call, admin session init, funding, grant, agent creation, deletion, invocation, quickstart, deployment, or mainnet change was made in Stage C. Public user testing is not approved until the residual blockers in `T3_SECURITY_REVIEW.md` Sections 14, 17.7 and 18.7 are closed, and no live pilot may start without the approvals listed in Section 18.8.

## Stage status (2026-12-23)

| Stage | Scope | Status |
|---|---|---|
| Stage A | Plan for independent user onboarding and traction | Complete |
| Stage B | Verified-wallet onboarding, SQLite persistence, encrypted agent keys, explicit agent provisioning and check, private proofs with share/revoke, metrics v2; **mock T3 client only** | **Complete** |
| Stage C | Live T3 adapter, approval gates, complete-document readback, gated operator workflow; mock remains default | **Code and automated tests complete**; live pilot **not started**; each live operation still needs explicit approval |
| Stage C.2 | Security remediation of all Stage C.1 audit findings (funding intents, gated snapshots, operation-linked activity, live-client boundary, legacy path closure) | **Complete in code and automated tests**; no live T3 call; live pilot **not started** |
| Stage C.2.3 | Remediation of Stage C.2.2 audit findings: fail-closed funding and revocation confirmation, SDK evidence limits, sequence/timestamp hardening, package cleanup, quickstart guard, docs, regression tests | **Complete in local code and tests**; no live T3 call; operations unverified or disabled |

### Stage C.2 delivered (historical code and tests only; no live T3 calls)

- **H-1 (historical; see Stage C.2.3 below):** `t3_funding_intents` with partial unique active index; intent committed before T3; one unresolved intent per agent across processes; no automatic retry; `funded_base_units` guarded transition. Stage C.2.3 disables `confirm_funded` and `confirm_not_funded` for `submitted` and `ambiguous`.
- **M-1:** persisted `t3_delegation_snapshots` and `t3_grant_attempts`; activation requires gated before read, successful `grant_check`, fresh separately gated after read, matching agent/org/contract/version/attempt, complete-document comparison, and a consumed `verify_grant` gate. CLI file-based `--before`/`--after` activation removed.
- **M-2:** bounded `fromMs`/`toMs` required; operation-id-linked activity checks; timestamp/sequence baseline checks; SDK `before_seq`/`next_seq` pagination in one gated read; matched seq/hash persisted; guarded `actor_verified` update must affect exactly one row.
- **M-3:** live boundary uses actual client `kind`; config/client mismatch rejected; `assertLiveConfig()` runs for injected live clients; pilot wallet fails closed on missing flag/wallet/identity.
- **M-4:** legacy ungated live helpers disabled in live pilot mode; raw SDK class/factory removed from public exports; only authorizer-gated bridge exported; package `exports` blocks subpath bypass.
- **L-1..L-4:** expired gate state commits; revocation gate rejection no longer marks `revoke_pending` and persistence failure keeps unresolved state; check gate validated before budgets/decrypt and reservations released only on deterministic gate rejection; probes store exact operation id and gate id.
- **L-5:** added tests for DB failure after T3 success, ambiguous timeout, concurrent same-process and two-connection funding, duplicate gates, snapshot tampering/staleness/misbinding, stale activity, pagination, failed check, protected verifier, revocation ambiguity, check reservation behavior, concurrent probes, client/config mismatches, and legacy bypass closure.
- Schema version 3 migration uses `ALTER TABLE ... ADD COLUMN` and `CREATE TABLE` only; existing rows are preserved.
- Full local checks: workspace **125/125** (agents 61, t3 11, sdk 21, cre 13, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1), Foundry **21/21**, build and typecheck exit 0. `agents/.metrics.jsonl` unchanged (21 lines, 13615 bytes). No live T3 call was made.

### Stage C delivered (code and automated tests only; no live T3 calls)

- `@t3-terminal/t3` live SDK wrapper (`t3/src/onboardingClient.ts`) with one method per live operation and injected SDK interface for tests. It builds the exact check grant row (`grantee`, `contract_id`, `version_req: "0.1.0"`, `scopes: []`, `allowed_hosts: []`, `function: "check"`), never chains a follow-up read, and confirms a negative probe only for HTTP 403 with reason `function_not_delegated`. Insufficient credit, success, unknown refusal, or server error is `inconclusive`/`succeeded`, never confirmed denial.
- Single-use approval gates (`agents/src/approvalGate.ts`, table `t3_approval_gates`) bind operation, target DID, contract, canonical parameter hash, expiry, and a 64-hex nonce stored hashed. `consumeApprovalGate` is atomic and rejects missing nonce, replay, expiry, operation/target/contract/parameter substitution.
- Live client (`agents/src/t3LiveClient.ts`, `t3_live_operations`) consumes exactly one gate before each live call. It records operation outcome, gate id, T3 status/reason, and activity proof fields. It never performs a follow-up live operation.
- Complete delegation comparison (`agents/src/delegation.ts`): pre-grant snapshot hash is bound into the grant gate; after-snapshot is compared against every existing grant, the exact target grant, `discover_dids`, and document-level fields. Any drift throws `PilotStopError` and leaves the agent in `grant_pending`.
- Operator workflow (`agents/src/t3PilotAdmin.ts`) provides gated functions and a CLI for approve, provision, session init, contract version, balance, list agents, snapshots, grant, local verify-grant, probes, probe-activity verification, fund, check, check-activity verification, revoke, listing intents, and explicit intent reconciliation. Funding blocks until both `store` and `forget` probes are `confirmed_denied` with verified activity. Check requires live reserve >= 2,000,000 base units and `funded_base_units` >= reserve before key decrypt/T3 call.
- Live provisioning creates only (`grant_pending`) and stops; ambiguous create or DB save failure keeps `agent_provision_intents` in `ambiguous` and blocks automatic retry. Mock rollback blocks live agent rows without calling mock T3 or changing status; only a separately approved live revocation can revoke them.
- Live backend remains fail-closed: requires explicit enable flag, pilot wallet allowlist, exact tenant/org/vault/version, protected existing verifier DID, and minimum check reserve. `T3_TERMINAL_T3_BACKEND` defaults to `mock`; `T3_TERMINAL_AGENT_CHECK_RESERVE_BASE_UNITS` default is now `2000000`.
- Live HTTP routes accept the gate nonce only via `x-t3-approval-nonce` and enforce the pilot wallet allowlist. Browser UI does not auto-send a nonce; live pilot actions must use the operator workflow.
- Stage C did not modify `agents/.metrics.jsonl` (21 lines, 13615 bytes, mtime 2026-12-23 19:26:46). T3 settlement verdicts remain disabled.

### Stage B delivered

- Wallet sign-in (EIP-191 via `viem` recover), server nonce bound to domain/URI/chain ID/expiry, atomic single-use nonce, HttpOnly + SameSite=Lax session cookie (`t3-terminal_session`), session-bound CSRF header `x-csrf-token`, `POST /auth/csrf` token rotation. Identity wording is **verified wallet** only; not KYC, not human identity.
- SQLite via `node:sqlite` (`T3_TERMINAL_DB_PATH`, default `agents/data/t3-terminal.sqlite`, mode 600, WAL, foreign keys) for users, nonces, sessions, agents, operations, runs, idempotency, proof shares, metrics events, budget ledger, rate events, and audit log.
- Agent keys encrypted with AES-256-GCM (`v1:iv:tag:ciphertext`); key from `T3_TERMINAL_KEY_ENCRYPTION_KEY` (required in production) or local `agents/.agent-key-secret` (mode 600, git-ignored; path override `T3_TERMINAL_KEY_ENCRYPTION_KEY_PATH`).
- One agent per wallet (`users.user_id UNIQUE`). Creation only through authenticated `POST /agent/provision`; never on login, page view, or preset. Stage B accepts only `T3_TERMINAL_T3_BACKEND=mock`; the mock contacts no T3 service.
- `POST /agent/check` is a fixed-rule check against the existing tenant vault record. It is **not KYC and not a settlement verdict**. T3 does not verify delivery, authorize settlement, or prove a human.
- **H1 fix:** child processes get explicit env allowlists (`agents/src/childEnv.ts`); T3 keys, agent keys, encryption key, wallet private keys, and unrelated env are not inherited.
- **H2 fix:** `provisionAgent` reserves the daily creation slot (`budget_ledger`, `agent_created`, scope `global/*`, amount 1, limit `T3_TERMINAL_DAILY_AGENT_CREATION_LIMIT`) and `grant_reserved` in one `BEGIN IMMEDIATE` transaction before the create call. Create failure releases both; grant failure releases only the grant reservation.
- **Other fixes:** M1 per-wallet `agent_revoke` limit (5/min) and per-IP limit (10/min); M2 production Secure cookies always on and fail closed (`T3_TERMINAL_COOKIE_SECURE=0`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`, or `cookieSecure: false` throw), local HTTP requires explicit opt-in; M3 cross-process idempotency conflict returns 409; L2 malformed cookie returns 401; L3 audit stores actual nonce chain ID.
- Proofs private by default (owner session); explicit share tokens (random 32 bytes, stored hashed, expiring, TTL `T3_TERMINAL_PROOF_SHARE_TTL_MS` default 7 days); revocation via `POST /proof/:paymentId/share/revoke` (one token or all active shares, rate-limited, audit logged).
- Runs and SSE streams use server-generated IDs bound to owner user + session. Idempotency is persistent in SQLite.
- Metrics v2 (`agents/src/metricsV2.ts`): demo, local-test, audit, and legacy events go to `adoption.excludedEvents`; genuine users are distinct hashed user IDs with a successful production `t3_agent_check`. Legacy `agents/.metrics.jsonl` is not modified.
- Web dashboard: wallet sign-in, agent panel, vault check with unknown credit display ("received (response shape unconfirmed)" when `result.ok` is not boolean), demo runs with SSE, share link and "Revoke share links" button, v2 metrics panel. Vite dev server binds `127.0.0.1` and proxies API routes same-origin (`VITE_T3_TERMINAL_API_PROXY_TARGET`, default `http://127.0.0.1:8788`); `demoApiBaseUrl()` defaults to relative same-origin.
- `.env.example` updated to match current config names and defaults; obsolete `/session` variables removed.

### Stage C verification (2026-12-23; all T3 calls mocked)

- `pnpm build`: exit 0. `pnpm typecheck`: exit 0. `forge test`: 21/21 pass (contracts unchanged).
- Workspace tests: 114/114 pass (agents 51, sdk 21, cre 13, t3 10, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1). Stage C added 14 tests: 5 in `t3/test/onboardingClient.test.ts` and 9 in `agents/test/t3StageC.test.ts`.
- Stage C tests cover gate binding/replay/substitution, exact grant row, full-document drift, gated create-only provisioning, ambiguous-intent blocking, separate grant/readback and check/activity steps, unfunded and insufficient-credit probe handling, funding prerequisites, mock rollback, fail-closed live config, pilot wallet allowlist, and HTTP approval nonce enforcement.
- No live T3 verification exists. Live T3 response shapes, `check` response shape, activity entries, and exact credit charges remain unverified.
- `agents/.metrics.jsonl` unchanged (21 lines, 13615 bytes, mtime 2026-12-23 19:26:46).

### Stage B verification (all T3 calls mocked)

- `forge test`: 21/21 pass. `pnpm build`: exit 0. `pnpm typecheck`: exit 0.
- Workspace tests: 100/100 pass (agents 42, sdk 21, cre 13, t3 5, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1).
- Headless browser: 17/17 checks pass (injected EIP-1193 test wallet, headless Chrome via CDP, Vite proxy, mock T3, `T3_TERMINAL_ENV=local-test`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`).
- No live T3 verification exists. Stage C adapter and T3 response shapes remain unverified (T3 `check` response type is not in the SDK).
- `agents/.metrics.jsonl` unchanged (21 lines, 13615 bytes).

### Remaining Stage B limitations and blockers

- `/auth/csrf` returns a token for a cookie session without requiring the CSRF header; relies on SameSite=Lax, CORS allowlist, and origin rules (do not use untrusted sibling subdomains).
- MCP child receives `T3_TERMINAL_ATTESTER_API_KEY` (scoped evidence key, not a T3 key). Wallet private keys are not passed to MCP/seller children; a live-chain child-signing demo needs a separate approved design.
- Run one API process per SQLite database; in-process locks for runs and checks do not coordinate across processes.
- Nonce request can invalidate a previous unused nonce (griefing only, rate-limited).
- Unresolved baseline risks: unsigned local attestation, CRE forwarder/owner trust, existing escrow risks (`markDelivered` overwrite, deadline release without delivery, dispute liveness), attester evaluate replay/rate limits, live CRE + Arc testnet run.
- T3 admin key blast radius remains (`T3N_API_KEY` org-admin; visitor label creation path still exists in `@t3-terminal/t3`).
- Git/licence hygiene: no root Git repo, no root LICENSE, nested `agent-vault-starter/.git`, no demo video; DoraHacks deadline 2026-12-24 15:59 UTC.
- Cost figures remain **estimates**, not measured current costs. Stage C code exists, but the live pilot still needs the per-operation approvals listed in `T3_SECURITY_REVIEW.md` Section 18.8.

## 2026-12-21 remediation record (historical; pre-Stage B; session flow superseded by Stage B above)

T3 integration exists, but **T3 settlement verdicts are disabled** because the deployed vault contract cannot bind deal evidence.

## Implemented and changed

| Work item | Status |
|---|---|
| T3 setup in `my-t3n-app/` | Existing org, agent, funded vault contract, vault map, `check` grant, stored customer record. No new org/agent/contract was created. |
| `@t3-terminal/t3` | Tenant admin session retained for visitor label DID creation; `runConfidentialCheck` now throws disabled; settlement-verdict flag false; contract version check helpers; serialized credit meter; balance-read failure throws. |
| CRE attester | Requires `T3_TERMINAL_ATTESTER_API_KEY` outside test mode; auth on all routes except `/health`; timing-safe compare; 400/401/404/422/503 responses; T3 backend returns 503 fail-closed; local hash-bound attestation labeled `local-unsigned-hash`, `signed: false`. |
| Demo API | Session bearer auth; server-derived visitor ID; per-session/IP rate limits; per-session credit quota; required idempotency key with replay; serialized same-session requests; preset validation 400; CORS allowlist; metrics lock; credit failure 502 with no zero event. |
| Confidential preset | Runs buyer with `autoResolve: false`, so escrow stays `held`; verifies buyer's actual spec/response hashes with local attester; never defaults outcome to released/refunded; labels receipt unsigned. |
| Identity/execution | Verification runs in local attester, not T3 tenant/agent. Tenant session creates visitor label DIDs only. Proof/response `verifierDid` is empty. Visitor DIDs are labels, not verified identity. Verifier agent grant remains unused/unfunded. |
| Web dashboard | Session token + idempotency key + authenticated activity stream; labels changed to verifier/result/receipt (unsigned); held status share wording corrected. |
| `/metrics` and `/proof` | Persisted events with lock; public fields only; held share text says "recorded" not "settled"; `verifierDid` empty for new runs. |
| Local dev attester key | `agents/.local-attester-key` generated as mode 600, gitignored, shared by local demo commands. Production must set `T3_TERMINAL_ATTESTER_API_KEY`. |

## Verified after remediation (2026-12-21)

- `forge test`: 21/21 passed.
- `pnpm build`: passed. `pnpm typecheck`: passed.
- `pnpm -r --if-present test`: 82/82 passed (ens 5, t3 5, erc8004 3, sdk 21, cre 13, x402-mw 5, web 5, mcp 1, agents 24).
- Live demo API: honest `released`; bad `refunded`; confidential `held` with local hash-bound unsigned receipt and empty `verifierDid`.
- Live auth checks: no/wrong session 401; missing idempotency 400; unknown preset 400; duplicate key replayed same payment ID; CORS approved origin allowed, other origin blocked; attester evidence route without auth 401.
- Chain demo: honest `released` (escrow 0, balances/reputation correct); bad `refunded` (escrow 0, seller loss). Local Anvil only.
- Secret scan: 141 source/text files, 0 key-value hits. Key files mode 600; new local key file ignored.

## Finding status summary

- **Fixed:** H1 (T3 settlement disabled; local hash-bound safe path; confidential held), H2 (attester auth/error handling), H3 (demo auth/session/rate/quota/idempotency/CORS/metrics), M3 (serialized credit meter, no silent zero), M5 (version check helper; no active T3 contract call).
- **Partially fixed:** M1 (T3 claim removed, local receipt clearly unsigned; on-chain signature/report binding unresolved), M2 (execution decision and verifier labels fixed; tenant admin key separation unresolved), M4 (demo idempotency fixed; attester evaluate nonce/rate limit absent), L1 (input/CORS fixed; SSE/limits incomplete), L2 (secret/key hygiene improved; licence/Git unresolved).
- **Unresolved:** L3 (existing escrow/CRE risks; contracts and `cre/src/workflow.ts` unchanged).

Full table and evidence: `T3_SECURITY_REVIEW.md` Section 11.

## Unresolved blockers

- Live Chainlink CRE deployment and Arc testnet end-to-end flow not run (`cre` CLI and deploy credentials unavailable).
- Unsigned local attestation; `Verifier` still trusts CRE forwarder/workflow owner without signer/report hash binding.
- Existing escrow risks unchanged: `markDelivered` overwrite, release after deadline without delivery, dispute liveness.
- Demo session/rate/quota/idempotency state is in memory per process; attester evaluate has no replay/rate limit.
- T3 tenant admin key still used for visitor label creation; not separated from runtime.
- Metrics file contains historical pre-fix T3 events; archive/reset before a clean public demo.
- No Git repository; licence unresolved; `agent-vault-starter/.git` and `target/` not ignored by root `.gitignore`.
- Runtime preview/demo API left running on `http://127.0.0.1:5173` and `http://localhost:8788`.

## Stage C.2.3 security remediation (2026-12-24; local mocked tests only)

- **SDK evidence finding:** installed `@terminal3/t3n-sdk@5.49.0` has no authoritative lookup for an organisation-funded transfer by intent, amount, source, destination, and outcome. `getUsage` is self-only for the caller, while T3 Terminal funds from the organisation balance. `getActivityLog` has no amount or source organisation. `listAgents` excludes services, reports `unclassified`, and does not guarantee that absence proves deletion.
- **Funding:** states are `intent_created`, `submitted`, `succeeded`, `ambiguous`, `completed`, `failed`. `submitted` is committed before the T3 call; no automatic retry; `submitted`/`ambiguous` block all new funding for the agent. `confirm_funded` and `confirm_not_funded` are disabled for `submitted` and `ambiguous`. The activity-based funding reconciliation read is disabled. `confirm_not_funded` is allowed only for `intent_created` safe cancel. `confirm_funded` is allowed only for `succeeded` and revalidates the linked successful SDK `fund_agent` operation, amount, agent, contract, gate, and persisted sequence. Local success-persistence failure leaves `submitted`; balance-update failure leaves `succeeded`; both block retry.
- **Revocation:** `confirm_deleted` is disabled. Absence from `listAgents` is `absent_unverified`, never `deleted`; agents remain `revoke_pending`. `unclassified > 0` or missing, duplicates, page-cap exhaustion, cursor loops, incomplete pagination, and listing errors fail closed. No automatic deletion retry.
- **Activity:** sequence numbers must be positive integers, descending per page, unique across pages, and cursors must move downward. Gate windows remain bound. Activity is correlation evidence only because timestamps can skew across nodes and entries have no operation id. Funding and revocation decisions never use activity.
- **Packages:** removed raw `LiveOnboardingT3` wrapper from `t3/src` and compiled `t3/dist`; no gated bridge or caller-controlled authorizer exists; package exports only the root. Legacy helpers always throw regardless of environment flags. The trusted `agents` package is the only intended live boundary; package boundaries do not provide host-process isolation.
- **Quickstart:** `my-t3n-app/quickstart.ts` is blocked before any SDK call unless both `T3_TERMINAL_ENABLE_UNSAFE_QUICKSTART=1` and `--unsafe-i-understand-this-bypasses-t3-terminal-gates` are supplied. It is unsafe and outside the T3 Terminal trust boundary.
- **Docs:** `T3_SECURITY_REVIEW.md` Section 20 records every Stage C.2.2 finding, final status, evidence limits, disabled operations, and manual escalation. Stale bridge and old reconciliation text is marked superseded.
- **Tests:** workspace **133/133** pass (agents 70, t3 10, sdk 21, cre 13, ens 5, web 5, x402-mw 5, erc8004 3, mcp 1), 0 failed, 0 skipped; Foundry **21/21**; `pnpm build` exit 0; `pnpm typecheck` exit 0. All T3 calls are mocked. No secret values were printed. `agents/.metrics.jsonl` unchanged (21 lines, 13615 bytes).
- **Readiness:** Agent creation, funding, delegation, vault check, and activity verification are **Unverified**; agent revocation is **Disabled**. No live T3 operation is approved.

## Reproducible commands

See `T3_TEST_PLAN.md` Section 4 (current Stage B) and Section 3.6 (historical 2026-12-21 session flow).

## Stage C.2.5 critical security remediation (2026-12-24; local mocked tests only)

Stage C.2.4 (independent read-only audit) found two issues Stage C.2.3 missed. Stage C.2.5 fixes them. Details and line references: `T3_SECURITY_REVIEW.md` Section 21.

- **F-1 duplicate funding race (critical): fixed.** The live client reserves funding in one SQLite `BEGIN IMMEDIATE` transaction: gate consumption, agent status and funded-balance check, existing-intent check, and intent insert commit together or not at all. Migration v5 makes a `completed` intent block any further intent for the agent. A refused reservation makes no T3 call. No in-memory mutex is relied on.
- **F-2 revocation not actually disabled (high): fixed by disabling.** Every live deletion path (HTTP `/agent/revoke`, onboarding `revokeAgent`, live client `revokeAgent`, operator CLI `revoke`) refuses with `live_revocation_disabled` and never calls the SDK. A resolved `deleteAgent` promise can no longer mark an agent revoked. Live agents are locally deactivated to `revoke_pending` and stay there; no `reused`/`alreadyRevoked` claim is returned.
- **F-3 activity gating funding (medium): fixed.** `activity_verified` is no longer a funding prerequisite. Activity logs are correlation evidence only and cannot prove funding, deletion, or settlement.
- **F-4 funding success not independently verified (medium): kept unverified.** SDK success is returned and audited as `ledgerVerification: "unverified"`. No ledger lookup is inferred from balances or activity.
- **Also fixed (Windows):** the MCP server and the attester did not start because of a `file://` entrypoint comparison; `demo:local:*` could not spawn `pnpm`; and five package test scripts relied on shell glob expansion.
- **Also added:** `skills/` with `paying-safely`, `disputing-fairly`, and `building-trust` for buyer agents.
- **Readiness:** agent creation, funding, delegation, vault check, and activity verification are **Unverified**; agent revocation is **Disabled**. No live T3 operation is approved and the live pilot has not started.
- **No live T3 or external operation occurred in Stage C.2.5.** All T3 calls in tests are faked.
