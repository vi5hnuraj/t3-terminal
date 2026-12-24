# T3 Terminal T3 Security Review

Scope: existing repository security properties, CRE trust assumptions, verified Terminal 3 capabilities, and integration risks. This is an audit, not a guarantee. A passing test is not proof of security.

**Updated 2026-12-24 after Stage C.2.3 remediation.** Sections 1-9 are the pre-implementation audit. Sections 10-16 are historical. Section 17 records Stage B, Section 18 records Stage C, Section 19 records Stage C.2.1, and **Section 20 supersedes Section 19 where they differ and records Stage C.2.2 audit findings and Stage C.2.3 remediation**. T3 settlement verdicts are **disabled**. CRE + `Verifier` remain the settlement authority. No T3 live call was made in Stage C.2.3. Public user testing and live T3 operations are not approved yet.

## 1. Existing escrow security properties

| Property | Evidence | Existing tests | Weakness | Recommended remediation |
|---|---|---|---|---|
| Escrow creation binds deal terms | `T3TerminalEscrow.open` (`contracts/src/T3TerminalEscrow.sol:76-118`) recomputes `computeDealId` (`:120`) and requires `nonce == id`; `receiveWithAuthorization` transfers buyer USDC to escrow | `testOpenRejectsMismatchedAuthorizationNonce`, `testOpenRejectsAlteredSignedDealTerms` | Buyer signature is verified by the USDC token inside `receiveWithAuthorization`; escrow itself does not verify `v/r/s` | Keep as is; add tests with real EIP-3009 signatures on fork and zero-amount/expired authorization cases |
| Only verifier can resolve | `resolve` requires `msg.sender == verifier` and status `Disputed` (`:166-183`) | `testNonVerifierAndNonBuyerCannotMoveHeldFunds` | Verifier itself trusts CRE forwarder + workflow owner; compromise of those resolves disputes | Keep; add report hash binding (see CRE section) |
| Only seller can mark delivered | `markDelivered` requires `msg.sender == d.seller`, status `Held` (`:135-142`) | Happy/bad flow tests | Seller can call it repeatedly while `Held` and overwrite `responseHash`; can change evidence until dispute or expiry | Allow once, or emit versioned hash; optional `require(d.responseHash == 0)` |
| Buyer-only dispute before deadline | `dispute` requires buyer, `Held`, `block.timestamp < deadline` (`:156-164`) | `testDisputeUpheld...`, `testNonVerifierAndNonBuyer...` | None found | Keep |
| Release conditions | `release` requires `Held`; before deadline only buyer, after deadline anyone (`:144-154`) | `testHappyPathEarlyRelease...`, `testAnyoneCanReleaseOnlyAfterWindow` | Release does **not** require `markDelivered`; after deadline anyone can release even if no delivery evidence exists; early release records a buyer "win" too | Decide whether release without delivery is intended; document; consider marking buyer win only on dispute or verified delivery |
| Refund conditions | Refund only via `resolve(id, false)` after buyer dispute | `testDisputeUpheldClawsBack...` | No timeout or escape if CRE never resolves a dispute; funds can stay locked in `Disputed` | Add explicit documented recovery policy only after review; do not add admin drain |
| Replay protection | Deal status `None` check (`:77`), deal id includes salt/validity/spec/seller/amount/window/buyer, `nonce == id`, USDC nonce consumed on chain | `testOpenRejectsMismatchedAuthorizationNonce`, `testOpenRejectsAlteredSignedDealTerms` | None found on escrow path | Add test calling `open` twice with same request |
| Reentrancy | State is set before external `transfer` in `resolve` (`:172-183`); token is fixed immutable USDC; `_payout` checks transfer return (`:185`) | No dedicated reentrancy test | No `ReentrancyGuard`; relies on trusted token and CEI; `open` calls token before writing deal state (status written after transfer, `:105`) | Add reentrancy/CEI tests with a malicious mock token; consider guard or state-first pattern if token is ever configurable |
| Access control / admin | No admin role in escrow; no `drain` selector; `Verifier.bindEscrow` and `Reputation.bindEscrow` are one-time owner calls (`Verifier.sol:39`, `Reputation.sol:42`) | `testNoAdminDrainSelector`, `testVerifierHasNoDirectReporterBypass` | Owner can bind escrow once to arbitrary address before binding; deployment step trust | Keep deploy script order; verify addresses after deploy |
| Signature validation | EIP-3009 via token; wallet principal uses `ecrecover` with low-s and v checks (`WalletPrincipalVerifier.sol:31-75`); World ID checks action/rpId/signal/expiry/nullifier (`WorldIdVerifierAdapter.sol:53-103`) | 4 wallet tests, 4 World ID tests | Wallet principal proof has no expiry/nonce; re-registration by the same agent is possible; World ID nullifier is global and consumed on first use | Document re-registration behavior; monitor principal changes |
| Upgradeability | None; contracts are immutable except one-time `bindEscrow` and mutable `escrow`/`reputation` pointers before binding | Deployment tests not in Foundry suite | New contract version needs redeploy and migration | Keep immutable; plan migrations explicitly |
| Reputation integrity | `Reputation.record` only callable by bound escrow (`Reputation.sol:68-81`); principal inherits only if registered with proof (`:51-66`) | `testPrincipalInheritanceViaStartingTrust`, principal verifier tests | If agent changes principal via valid new proof, later reputation goes to new principal; earlier counters stay on old principal | Document; optional one-time principal lock per agent |

### Can an untrusted agent/seller/API/model influence settlement without authorization?

- Untrusted caller cannot call `resolve` (only `verifier`), cannot call `dispute` unless buyer, cannot call `release` before deadline unless buyer, cannot call `markDelivered` unless seller.
- Seller can influence `responseHash` and response body, which affect the CRE attester's verdict. That is expected, but the seller can also make the on-chain `responseHash` differ from the evidence file; the attester then returns 422 and the dispute stays unresolved ("griefing by mismatch").
- The **AI model** decides the boolean verdict, and the **attester API** relays it. Neither produces a cryptographic proof of correctness. The only cryptographic checks are hash equality of evidence and CRE forwarder/workflow-owner authorization on the report.
- An attacker who compromises the CRE workflow owner or the forwarder path controls dispute settlement. This is the largest existing trust assumption.

## 2. Existing CRE / attester trust assumptions

This table records the pre-remediation audit. Current attester behavior is in Sections 10-11.

| Step | Evidence | Trust assumption | Risk |
|---|---|---|---|
| Trigger | `cre/src/workflow.ts:initWorkflow`, `logTrigger` on `Disputed(bytes32)` | CRE DON sees the right log and runs | Liveness; duplicate execution handled by escrow `Disputed` state check |
| Hash read | `readDealHashes` (`workflow.ts:112`) reads `deals(id)[4..5]` from Arc | RPC returns correct state | Standard RPC trust; CRE consensus helps |
| Attester call | `callAttester` POSTs to `attesterUrl` with `Authorization: Bearer {{.attesterApiKey}}` from `vaultDonSecrets` (`:76-110`) | Attester host is honest and URL is HTTPS | Pre-fix: unset key disabled auth and evidence PUT/GET had no auth |
| Evidence load | `loadEvidenceUri` fetches URL; local host reads file; remote URL fetched without allowlist | Evidence store is honest and not overwritten | Anyone who can reach the attester could overwrite files before remediation |
| Hash check | `attester.ts` recomputes `hashSpec`/`hashResponse` and compares to expected | Canonicalization matches buyer publication | Hash mismatch returns 422 and leaves deal disputed |
| Verdict | `judgeDelivery` uses keyword heuristic or `confidentialAiVerdict` | External confidential AI is reachable and returns valid JSON | Default fallback to heuristic on error; non-proof verdict; plaintext evidence |
| Attestation field | `buildAttestation` = `keccak256(JSON.stringify({paymentId, deliveredOk, specHash, responseHash, inferenceId}))` | None cryptographically; it is a local hash, not a signature | `Verifier` only checks non-empty and emits its keccak; no TEE signature verified on-chain |
| Report payload | `Verifier.onReport` decodes `(bytes32 id, bool deliveredOk, bytes attestation)` | Forwarder metadata author == workflow owner | Report does not carry `specHash`/`responseHash`; contract cannot check verdict evidence |
| Report auth | Forwarder + workflow owner from metadata | Chainlink forwarder and CRE org owner | Correct per CRE design; still a centralized operator trust boundary |
| Confidentiality of evidence | Spec and response are plain JSON on the attester host | Host operator, disk, backups, external API | No confidentiality at rest in local mode |

## 3. T3 security capabilities and limitations (official sources)

SDK inspected: `@terminal3/t3n-sdk@5.49.0`.

| Capability | Status | Official evidence | Limit / note |
|---|---|---|---|
| Authentication | VERIFIED | Quickstart: `T3nClient`, `loadWasmComponent()`, `resolveTrustAnchor("testnet")`, `handshake()`, `authenticate(createEthAuthInput(address))` | Key is an Ethereum secp256k1 private key; org agents use API key `t3n_key_<id>.<secret>` with `invoke()` (`X-T3N-Api-Key`) |
| Agent DID | VERIFIED | `did:t3n:<40 hex>` via whoami/agent create | Never derive/hard-code a DID; read it back |
| DID verification | VERIFIED (read) | `GET /api/did/<did>` public resolver; DID document has verification method; agent card endpoint | No documented on-chain DID verifier contract; verification is off-chain |
| Agent card | VERIFIED | served at `/api/agent-card/<did>` | Public card is discoverable; do not put private data in it |
| Permissions / delegation | VERIFIED | Member Delegation grants with contract, function, scopes, window | One function per grant row; only `read` scope verb enforced |
| Protected secrets | VERIFIED | T3 maps/secrets and org secrets | Value readable only by contract code; org admin can manage ACLs |
| Confidential execution | VERIFIED | TEE nodes run WASM contracts in Wasmtime inside Intel TDX; trust anchor verification | Compute is inside TEE; callers see authorized outputs; testnet cluster trust applies |
| Auditability | VERIFIED | `getActivityLog`, `exportActivityLog`, `getAuditEvents` | Org-scoped metadata; requires authenticated session |
| Attestations / signed receipts | PARTIALLY VERIFIED | Hardware attestation via DKG/TDX/SEV-SNP; signed `OrgUsageReport` | **No documented SDK/TEE-contract method produces a signed verdict receipt bound to arbitrary `(dealId, specHash, responseHash, verdict)` that an external contract can verify.** Do not treat a T3 response or activity-log hash as a cryptographic settlement proof |
| Developer analytics / credits | VERIFIED | `getBalance()` and usage ledger | No call shows an agent balance directly per docs |
| Spending controls | UNSUPPORTED for USDC / PARTIALLY VERIFIED for T3 mandates | T3 tokens meter execution/storage; grants have windows | No native USDC/x402 transaction cap or approval policy |
| Policies over flow decisions | PARTIALLY VERIFIED | SDK mandate types | Not proven against a live node in this audit |

## 4. Threat model (selected actors)

| Actor | Capability | Mitigation |
|---|---|---|
| Malicious seller | Controls response body, can mark arbitrary `responseHash`, can overwrite evidence via unauthenticated PUT (pre-fix) | Hash check; require escrow hash == evidence; authenticated evidence writes (fixed); keep dispute path |
| Malicious buyer | Can file false disputes, can withhold release until deadline | Verifier + attester judge; losing dispute penalizes buyer and principal; no refund without verification |
| Untrusted agent / prompt injection | Can call MCP tools and read tool outputs | No secrets in tool outputs/prompts; T3 secrets only read inside TEE contract; spend cap; policy tool |
| Compromised attester host | Can return any verdict; can read plaintext evidence | Authenticated attester (fixed); evidence still plaintext in local mode; no T3 settlement verdict claim |
| Compromised CRE workflow owner / forwarder | Can submit arbitrary report -> resolve any disputed deal | Keep CRE keys least-privilege; add report fields (`specHash`, `responseHash`) to `Verifier` in a reviewed upgrade |
| T3 node operator | Can deny service; trust anchor must be verified | Use `resolveTrustAnchor`; fail-closed T3 settlement disable |
| T3 org admin | Can change grants, read org secrets via ACLs, fund agents | Separate org admin key from runtime keys; audit `getActivityLog`; rotate |
| Network attacker | Can replay/modify HTTP | HTTPS only for T3; CRE attester URL must be HTTPS; authenticated attester routes (fixed) |

## 5. Attack scenarios

1. **Forged settlement report:** attacker calls `Verifier.onReport` directly -> blocked by `NotForwarder` (tested). Attacker compromises forwarder/workflow owner -> can resolve; no on-chain hash binding stops it. Fix: bind `specHash`/`responseHash` and attestation signer in a reviewed contract change.
2. **Evidence swap:** attacker overwrites `cre/.evidence/spec/<id>.json` -> now requires attester bearer auth; hash check still returns 422 on mismatch; deal stays disputed. Fix: move evidence into sealed storage if confidentiality is required.
3. **T3 fixed-rule verdict:** now disabled. `runConfidentialCheck` throws and attester T3 backend returns 503; fixed KYC rules cannot decide a dispute.
4. **Unresolved dispute griefing:** seller marks a `responseHash` different from buyer-published evidence -> CRE retries fail forever. Fix: seller publishes evidence itself or escrow verifies evidence hash before accepting delivery; add operational alert.
5. **Free evaluation / credit abuse:** session-bound demo API now has per-session/IP rate limits, per-session credit quota, and idempotency keys. Still in-memory per process and not a verified human identity.
6. **Secret leakage:** T3 keys stay in backend env/local key file; never returned in `/metrics`, `/proof`, MCP tools, logs, or share text. Secret scan passed.
7. **Wrong-chain / testnet identity confusion:** testnet `did:t3n` used as production proof. Fix: label environment in UI/receipts.

## 6. Secret handling rules

- Secrets never enter agent prompts, MCP tool results, browser bundles, `GET /metrics`, `/proof`, or transaction calldata.
- Store attester/API credentials in `.env` (mode 600, gitignored) and in T3 `z:<tid>:secrets` or org secret store for runtime use inside TEE contracts.
- CRE uses `vaultDonSecrets` for `attesterApiKey`; keep that.
- Local demo commands share `agents/.local-attester-key` (mode 600, gitignored). It is a development-only bearer key; production must set `T3_TERMINAL_ATTESTER_API_KEY`.
- Log only redacted identifiers (`paymentId`, DID, verdict); never spec/response bodies or keys.
- Rotate keys if a secret was ever printed; the audit output in this repo contains no real secret values.

## 7. Signature and attestation requirements for any settlement replacement

Before replacing any part of CRE, a candidate must provide:
1. A verdict bound to `dealId`, `specHash`, `responseHash`, and status.
2. A verifier identity that `T3TerminalEscrow`/`Verifier` can authenticate on-chain (ECDSA or a verified TEE attestation chain).
3. Replay protection (nonce/deal id) and expiry.
4. Deterministic, testable verification on-chain or via a trust-minimized oracle.
5. Failure semantics that cannot release or refund on missing/invalid proof.

Current T3 status: items 1-2 for an arbitrary verdict are not documented as an SDK/TEE-contract feature. The signed `OrgUsageReport` proves metering, not delivery verdicts. Therefore **T3 settlement verdicts are disabled and CRE stays the settlement authority**.

## 8. Residual risks

- CRE operator/forwarder compromise remains the top risk.
- Disputed deals can remain unresolved if attester/evidence fails.
- Release after deadline pays seller even with no delivery evidence.
- Plaintext evidence on the current attester host is not confidential.
- AI/heuristic verdict is not proof; the heuristic fallback is weak (`sdk/src/client.ts:evaluateDelivery` keyword overlap).
- T3 testnet dependency, credit funding gap for new orgs, and evolving SDK (`5.49.0`).
- Licence unresolved; legal use of the repository is uncertain.

## 9. Recommendations (priority order)

1. Do not touch `T3TerminalEscrow`/`Verifier` until licence and report-binding design are reviewed.
2. Keep attester auth required; never start non-test attester without `T3_TERMINAL_ATTESTER_API_KEY`.
3. Keep T3 settlement verdicts disabled unless a deal-specific signed TEE comparison mechanism is built and reviewed.
4. Add `specHash`/`responseHash` to the CRE report and `Verifier` checks in a reviewed Phase 4 change with new adversarial tests.
5. Move spec/response to sealed storage if confidentiality is required; keep only hashes on-chain and in public UI.
6. Add a T3 Terminal spend policy in SDK/MCP; do not claim T3 provides USDC spending limits.
7. Use T3 DIDs, delegation, secrets, activity log, and usage report as additive security and audit layers.
8. Verify T3 trust anchor in every client; never use `unsafe_trust_server` against a hosted node.

---

## 10. Current verification architecture (post-remediation)

The deployed vault contract `z:2151...:vault` only runs fixed policy rules against the stored customer record. Its `check` input accepts `{ rules }`, not a deal spec or delivery response. It cannot bind `specHash`, `responseHash`, and `paymentId` to sealed evidence. No new organisation, agent, or contract was created. Therefore:

- **T3 settlement verdicts are explicitly disabled.**
  - `t3/src/index.ts` exports `T3_SETTLEMENT_VERDICTS_ENABLED = false`.
  - `runConfidentialCheck` throws `T3_SETTLEMENT_DISABLED_REASON` before any T3 contract call.
  - `cre/src/attester.ts` returns HTTP 503 `{ error: "t3_settlement_verdicts_disabled", reason }` when `T3_TERMINAL_VERIFIER_BACKEND=t3`. It does not fall back to fixed rules or to the heuristic.
  - The fixed KYC rule set is removed from the active settlement path.
- **Safe deal-specific verification path (CRE + local attester):**
  - CRE workflow remains unchanged. On a dispute it reads the committed `specHash` and `responseHash` from `T3TerminalEscrow` and sends them with `paymentId`.
  - `cre/src/attester.ts` requires `paymentId`, `expectedSpecHash`, and `expectedResponseHash`; it recomputes hashes from the stored evidence and returns 422 on mismatch before judging.
  - The verdict is computed only after hash equality: optional Chainlink Confidential AI, or the local heuristic when AI is not enabled.
  - The local attestation is `keccak256` over `{ paymentId, deliveredOk, specHash, responseHash, inferenceId }`. It is explicitly `receiptType: "local-unsigned-hash"`, `signed: false`. It is not a T3-signed attestation and is not described as one.
  - Reuse for another deal fails because the attestation input includes `paymentId` and both hashes, and the attester checks expected hashes.
- **Confidential preset is non-settling by default:**
  - `POST /demo/preset/confidential` calls `runBuyer("honest", { autoResolve: false })`. The buyer never calls `release` or `dispute`; escrow stays `held`.
  - The server verifies the local evidence using the buyer's actual `inspection.specHash` and `inspection.responseHash`. It rejects missing hashes and any attester hash mismatch.
  - The response never defaults a missing outcome to `released` or `refunded`; it defaults to `held`, and the UI does the same. Selecting the confidential preset cannot release escrow.
- **Identity and execution decision:**
  - Verification runs in the local attester (heuristic or Confidential AI), not as the T3 tenant and not as the verifier agent.
  - The T3 tenant admin session is used only to create or read a session-bound visitor label DID (`getOrCreateVisitorDid`). Visitor DIDs are labels, not verified human identity and not request signers.
  - The verifier T3 agent retains its check-only delegation grant but remains unfunded and unused.
  - Public responses and proofs set `verifierDid: ""`. They do not describe tenant execution as agent execution or tenant verification.
- **Contract version check:**
  - `assertContractVersionMatches(expected, actual)` and `verifyT3ContractVersion()` reject a mismatch. The live test with `T3N_VERIFY_CONTRACT_VERSION=9.9.9` is replaced by a unit test that rejects `9.9.9` against `0.1.0`. No T3 contract call is active while settlement verdicts are disabled.

## 11. Finding status after remediation (2026-12-21; Stage B changes in Section 17)

| ID | Status | Change and test evidence |
|---|---|---|
| **H1** Vault check did not verify delivery against spec | **Fixed** | T3 settlement verdicts disabled (`T3_SETTLEMENT_VERDICTS_ENABLED = false`; `runConfidentialCheck` throws). Attester T3 backend returns 503 with no fallback (`cre/test/attester.test.ts: fails closed with 503`). Confidential preset keeps escrow `held`; live run returned `outcome.status: held`, `verification.backend: heuristic`, `signed: false`, `receiptType: local-unsigned-hash`. Attester rejects hash mismatch with 422. |
| **H2** Attester auth fail-open; evidence routes unauthenticated; 500 errors | **Fixed** | `createAttesterApp` throws when `T3_TERMINAL_ATTESTER_API_KEY` is empty outside test mode. All routes except `/health` require bearer auth using SHA-256 + `timingSafeEqual`. Evidence PUT/GET and evaluate return 401 for missing/wrong token; malformed JSON/missing fields/bad payment ID return 400; missing evidence 404; hash mismatch 422; T3 backend 503. Local services create/read `agents/.local-attester-key` (mode 600, gitignored) and pass it to SDK evidence writes and evaluation. Tests: 8 attester security tests + SDK evidence-auth test. |
| **H3** Demo API unauthenticated; no rate limit/idempotency; wildcard CORS | **Fixed** | `POST /session` issues an opaque bearer token (stored hashed server-side); visitor ID is derived from the token, not trusted from the client. Preset and activity routes require the session. Missing/wrong token -> 401. Unknown preset and missing idempotency key -> 400. Per-session and per-IP request limits -> 429 with Retry-After. Per-session T3 credit quota -> 429. Same idempotency key replays the cached response and does not run again. Same-session requests are serialized. CORS allows only `T3_TERMINAL_ALLOWED_ORIGINS` (default `http://127.0.0.1:5173,http://localhost:5173`). Metrics writes/reads use a lock. Tests: 11 demo API tests + concurrent metrics test. |
| **M1** T3 verdict unsigned and attestation did not commit to receipt/engine | **Partially fixed** | T3 verdict is no longer used. Active attestation explicitly carries `receiptType: "local-unsigned-hash"`, `signed: false`, and includes payment ID, verdict, both hashes, and inference ID. No T3 signature is claimed. On-chain signature/report binding in `Verifier.sol` remains unresolved and unchanged. |
| **M2** Tenant admin key for runtime checks; verifier grant unused | **Partially fixed** | Execution decision: verification is local attester; tenant session is used only for visitor label DID creation. Proof/response no longer report tenant as `verifierDid`. The verifier agent remains unused. Separating the tenant admin key from runtime/visitor creation remains unresolved. |
| **M3** Credit accounting concurrency and zero-on-error | **Fixed** | `createCreditMeter` serializes balance-before/T3-operation/balance-after with a queue. `getCreditBalance` throws on failure instead of returning 0. Demo API returns 502 and records no event when identity/credit measurement fails. Metrics sum only events with `creditMeasured !== false`. Tests: 5 T3 credit/contract tests and demo failure test. Live run measured `creditChargeDelta: 0`, `creditMeasured: true` for a new visitor DID; no T3 vault check ran. Scope note: this measures T3 balance delta around visitor-DID creation only, not total org usage. |
| **M4** No idempotency/replay protection on demo/attester HTTP | **Partially fixed** | Demo API requires `X-Idempotency-Key`, replays the same response, and serializes session requests. Concurrent duplicate test ran once and produced one metrics event. Attester `/t3-terminal/evaluate` still has no nonce or rate limit; on-chain escrow state remains the final double-resolution guard. |
| **M5** Wrong contract version not rejected | **Fixed (inactive path)** | Added `assertContractVersionMatches` and `verifyT3ContractVersion`; unit test rejects `9.9.9` vs `0.1.0` and empty versions. Because T3 settlement verdicts are disabled, no live T3 contract call can bypass this check. |
| **L1** Input/error/CORS handling | **Partially fixed** | Unknown preset now 400; malformed attester input now 400; missing evidence 404; CORS is allowlisted; attester error handler hides stacks. SSE stream has no explicit timeout/connection limit and demo rate limits are in-memory per process. |
| **L2** Secret/deployment hygiene | **Partially fixed** | Secret scan of 141 source/text files (excluding build output and secrets) found 0 key values. `my-t3n-app/.env`, `agents/.t3-visitors.json`, and `agents/.local-attester-key` are mode 600; new key file is gitignored. No Git repository; licence and `agent-vault-starter/.git`/`target/` ignores remain unresolved. |
| **L3** Existing escrow/CRE risks | **Unresolved** | Contracts and `cre/src/workflow.ts` were not changed. `markDelivered` overwrite, release after deadline without delivery, dispute liveness, CRE forwarder/owner trust, and report hash/signature binding remain as listed in Sections 1-2 and 8. |

## 12. Verified remediation results (2026-12-21; historical pre-Stage B)

> Superseded test counts and session flow: see Section 17.6 for current tests (workspace 100/100, agents 42) and Stage B browser checks.

Environment: macOS arm64, Node v26.7.0, pnpm 11.5.2, Foundry Solidity 0.8.24. No secrets were printed.

- Foundry: `forge test` -> 21/21 pass.
- Build: `pnpm build` -> pass. Typecheck: `pnpm typecheck` -> pass.
- Workspace tests: `pnpm -r --if-present test` -> 82/82 pass (ens 5, t3 5, erc8004 3, sdk 21, cre 13, x402-mw 5, web 5, mcp 1, agents 24).
- Live demo API (session required):
  - Honest: HTTP 200, payment `0xc528d212...164113`, outcome `released`, local heuristic, unsigned receipt.
  - Bad: HTTP 200, payment `0x9fdc08ae...a397da`, outcome `refunded`, `deliveredOk: false`.
  - Confidential: HTTP 200, payment `0x2c45d93a...4e53be`, outcome `held`, `source: local-attester-hash-bound`, backend `heuristic`, receipt `0xcb9667e9...afc785`, `receiptType: local-unsigned-hash`, `signed: false`, `verifierDid: ""`.
  - Duplicate confidential request with same idempotency key: HTTP 200 with `idempotency-replayed: true` and the same payment ID.
  - No auth: 401; wrong token: 401; missing idempotency key: 400; unknown preset: 400.
  - CORS approved origin header present; unapproved origin header absent.
  - Attester `GET /spec/<id>` without auth: 401.
- Chain demo (local Anvil):
  - Honest: payment `0xccac229e...a2f9bc7`, `released`, buyer `1975000000`, seller `25000000`, escrow `0`, seller/buyer score 475/475, hashes matched.
  - Bad: payment `0x5e40f9cf...98e707`, `refunded`, buyer `2000000000`, seller `0`, escrow `0`, seller score 300/lost 1, buyer score 475, attester `deliveredOk: false`.
  - Both printed expected JSON, then required manual stop (known pre-existing cleanup hang).
- Metrics: `/metrics` still includes pre-fix audit events; confidential events after the fix have `escrowStatus: held`, `creditChargeDelta: 0`, `creditMeasured: true`, `verifierDid: ""`. Existing `t3CreditsConsumed` includes historical T3 check events from before T3 verdicts were disabled.
- Secret scan: 141 source/text files scanned, 0 hits. Key files mode 600; `agents/.local-attester-key` is ignored.

## 13. Public exposure and secret checks (2026-12-21; pre-Stage B flow)

> Stage B replaces `/session` bearer auth with wallet sign-in, HttpOnly session cookie, CSRF header, and new routes. See Section 17.3-17.4.

| Surface | Verified result |
|---|---|
| `GET /health` | Public `{ ok: true }`. |
| `POST /session` | Creates a random bearer session token; per-IP rate limit; no secrets returned. |
| `POST /demo/preset/:preset`, `GET /activity` | Require bearer session. Unknown preset 400; missing idempotency key 400; rate limit/quota 429; missing/wrong token 401. |
| `GET /metrics` | Public counts only; no DIDs, keys, evidence, or answers. Includes historical pre-fix events. |
| `GET /proof/:paymentId` | Public fields only; `verifierDid` empty for new runs; share text says "recorded" for `held` and "settled" only for `released`/`refunded`. No spec/response text or keys. |
| Attester | Only `/health` is public. Evidence PUT/GET and evaluate require bearer auth; missing/wrong token 401. |
| Secret scan | 141 source/text files scanned; `secretHits: []`. Build output and secret files are excluded. |
| Key files | `my-t3n-app/.env`, `agents/.t3-visitors.json`, `agents/.local-attester-key` are mode 600. `agents/.metrics.jsonl` is 644 and contains public IDs/hashes. |

## 14. Residual risks and blockers before public user testing (2026-12-21 baseline)

> Items 5 and 6 are updated by Stage B; see Section 17.7 for the current list.

1. **Live CRE + Arc testnet not run.** `cre` CLI and deploy credentials are unavailable. Chain proof is local Anvil with a local reporter key. Run a real CRE deployment and Arc testnet honest/bad dispute before public launch.
2. **Unsigned local attestation and CRE trust remain.** `Verifier` still trusts the forwarder/workflow owner and does not verify a signer or bind `specHash`/`responseHash` in the report. This is the largest existing trust boundary.
3. **Existing escrow risks remain (L3).** `markDelivered` overwrite, release after deadline without delivery, dispute liveness, and reentrancy/CEI test gap are unchanged.
4. **Attester evaluate replay/rate limits absent.** Auth is required and hash binding is enforced, but repeated valid evaluate calls are allowed. Keep the attester private to CRE and add nonce/rate limit if exposure grows.
5. **Demo session/rate/quota state is in memory.** It resets on restart and does not coordinate across multiple API processes. Use a shared store and HTTPS before multi-instance or public deployment. CORS origins and quotas are configurable via env.
6. **T3 admin key blast radius remains.** `T3N_API_KEY` is still an org-admin key used to create visitor label DIDs. Separate admin and runtime keys, or stop visitor creation in production. Visitor DIDs are not verified human identity.
7. **T3 credit metric scope.** It measures balance delta around visitor-DID creation; total org usage is not reported. Historical metrics file contains pre-fix T3 check events (and old verifier claims). Archive or reset it before a clean public demo; do not present it as clean post-fix data.
8. **Local key file.** `agents/.local-attester-key` is shared local-dev only. Production must set a separate `T3_TERMINAL_ATTESTER_API_KEY`; rotate if a local key was exposed.
9. **Git/licence hygiene.** No Git repo; licence unresolved; `agent-vault-starter/.git` and `target/` are not ignored by root `.gitignore`.
10. **T3 settlement remains disabled.** Do not re-enable `T3_TERMINAL_VERIFIER_BACKEND=t3` unless the vault contract is replaced or extended to evaluate deal-specific sealed evidence and produce a verifiable receipt.

## 15. Exact next actions

1. Deploy the CRE workflow and run live Arc testnet honest and bad flows; record real forwarder/workflow-owner evidence.
2. Add a nonce/rate limit to attester `/t3-terminal/evaluate` and keep the service private behind CRE.
3. Move demo sessions, rate limits, quotas, and idempotency to a shared store; enforce HTTPS; review session TTL and origin list for production.
4. Separate T3 admin operations from runtime visitor-label creation, or disable visitor creation in production.
5. In a reviewed contract change, bind `specHash`/`responseHash` and an authenticated verdict signer in `Verifier`, and address `markDelivered` overwrite/deadline release risks.
6. Archive/reset `agents/.metrics.jsonl` before a public demo so historical pre-fix events are not mixed with post-fix metrics.
7. Resolve licence, Git baseline, and ignore rules before publishing.
8. Only if T3 settlement is required later: design and review a deal-specific TEE contract that accepts sealed spec/response and returns a deal-bound signed receipt; keep the current local attester path until then.

## 16. Reproducible checks

See `T3_TEST_PLAN.md` Section 3 for the 2026-12-21 commands and Section 4 for Stage B commands and results. Current Stage B commands:

```bash
forge test
pnpm build
pnpm typecheck
pnpm -r --if-present test
# Terminal A (API with mock T3 client; local HTTP dev only)
T3_TERMINAL_ENV=local-test T3_TERMINAL_ALLOW_INSECURE_COOKIES=1 pnpm demo:web-api
# Terminal B (Vite proxies API routes same-origin to 127.0.0.1:8788)
pnpm dev:web
# Sign in with a browser wallet at http://127.0.0.1:5173
```

---

## 17. Stage B: verified-wallet onboarding review (2026-12-23)

Stage B adds independent user onboarding with a **mock T3 client only**. No live T3 call, funding, grant, agent creation, deletion, invocation, quickstart, deployment, or mainnet change was made. Legacy `agents/.metrics.jsonl` was not modified.

### 17.1 H1/H2 fixes carried into onboarding

| Finding | Stage B change | Files / tests |
|---|---|---|
| **H1** Secrets passed to child processes | Child processes no longer inherit the full parent environment. Each child gets an explicit allowlist: `buildChildEnv` with `RUNTIME_ENV_KEYS`, `SERVICE_CONFIG_ENV_KEYS`, and `MCP_CHILD_ENV_KEYS`. T3 keys, agent keys, `T3_TERMINAL_KEY_ENCRYPTION_KEY`, `T3_TERMINAL_ATTESTER_API_KEY` (except the MCP child, see 17.5), wallet private keys, secret file paths, and unrelated env are not inherited. `T3_TERMINAL_LOCAL_ATTESTER_KEY_PATH` and `T3N_API_KEY` are not passed to children. | `agents/src/childEnv.ts`; `buyer.ts`, `proc.ts`, `localServices.ts`, `runLiveDemo.ts`, `runTwoSellerLiveDemo.ts`; `agents/test/childEnv.test.ts` (4 tests), `agents/test/demoApi.test.ts` |
| **H2** Agent creation slot and grant reservations not atomic | `provisionAgent` reserves the daily agent-creation slot in `budget_ledger` (`category=agent_created`, scope `global/*`, amount 1, limit `T3_TERMINAL_DAILY_AGENT_CREATION_LIMIT`) and the grant reservation (`grant_reserved`) in one `BEGIN IMMEDIATE` SQLite transaction **before** the T3 create call. Create failure releases both. Grant failure releases only the grant reservation. One agent per wallet is enforced by `users.user_id UNIQUE` and `agents.user_id UNIQUE`. `POST /agent/provision` is the only path that creates an agent; login, page view, and presets never create one. | `agents/src/onboarding.ts`, `agents/src/db.ts`; `agents/test/demoApi.test.ts` (concurrency and slot-reuse tests) |

### 17.2 Authentication, session, and route security

- **Wallet sign-in:** `POST /auth/nonce` issues a server nonce bound to domain, URI, chain ID, address, and expiry (`T3_TERMINAL_AUTH_DOMAIN`, `T3_TERMINAL_AUTH_URI`, `T3_TERMINAL_AUTH_CHAIN_IDS`, `T3_TERMINAL_AUTH_NONCE_TTL_MS`). `POST /auth/verify` verifies an EIP-191 (`personal_sign`) signature with `viem` recover. Nonce use is atomic and single-use. The audit row records the actual nonce chain ID.
- **Verified wallet wording only:** the system binds a session to a wallet address that signed a login nonce. It does **not** prove that the wallet belongs to a person, does not prove human identity, and is not KYC. Docs and UI must say "verified wallet", never "verified human".
- **Session:** HttpOnly, SameSite=Lax cookie `t3-terminal_session`, Secure by default. Session IDs are stored hashed. Server-side TTL is `T3_TERMINAL_SESSION_TTL_MS` (default 3600000 ms). A malformed cookie returns 401, not 500.
- **CSRF:** state-changing routes require `x-csrf-token` bound to the session. `POST /auth/csrf` rotates and returns the token for a page reload. **Remaining limitation:** `POST /auth/csrf` issues a token for an existing cookie session **without** requiring the CSRF header. It relies on SameSite=Lax, the CORS allowlist, and browser origin rules. Do not deploy the API on a shared parent domain with untrusted subdomains. An explicit Origin check on `/auth/csrf` would close this residual.
- **Nonce griefing:** requesting a new nonce invalidates the previous unused nonce for that address. This is rate-limited (`T3_TERMINAL_RATE_LIMIT_NONCE_IP_MAX`) and only blocks a pending login; it cannot take over an account.
- **Agent keys:** encrypted at rest with AES-256-GCM (`v1:iv:tag:ciphertext`). Key material comes from `T3_TERMINAL_KEY_ENCRYPTION_KEY` (32 bytes, required in production) or a local `agents/.agent-key-secret` file (mode 600, git-ignored; path override `T3_TERMINAL_KEY_ENCRYPTION_KEY_PATH`). Private keys are decrypted only inside the API process when needed and are never returned in responses, metrics, proofs, or child env.
- **Rate limits:** SQLite `rate_events` per `T3_TERMINAL_RATE_LIMIT_WINDOW_MS` (default 60000 ms): nonce per IP, verify per IP, preset per user and IP, check per user, proof per user and IP, share per user, revoke per user and IP. Config names are in `.env.example`.
- **Idempotency:** persistent in SQLite, scoped to owner and key. Cross-process unique conflict returns 409. Run and SSE run IDs are server-generated and bound to owner user and session.

### 17.3 Current HTTP surface

| Route | Auth | Notes |
|---|---|---|
| `GET /health` | Public | `{ ok: true }`. |
| `POST /auth/nonce` | Public, IP rate limit | Returns nonce payload for wallet signing. |
| `POST /auth/verify` | Public, IP rate limit | Verifies signature, sets session cookie, returns CSRF token and user. |
| `POST /auth/csrf` | Cookie session | Returns a CSRF token; does not require the CSRF header (see 17.2). |
| `POST /auth/logout` | Cookie session + CSRF | Clears session and cookie. |
| `GET /me`, `GET /me/operations` | Cookie session | Owner profile and operations only. |
| `POST /agent/provision` | Cookie session + CSRF | Creates one agent per wallet through the mock T3 client; reserves slot and grant. |
| `POST /agent/revoke` | Cookie session + CSRF | Revokes the wallet's agent; per-user and per-IP limits. |
| `POST /agent/check` | Cookie session + CSRF | Fixed-rule check against the existing tenant vault record. **Not KYC and not a settlement verdict.** |
| `POST /runs` | Cookie session + CSRF | Starts a demo run; idempotency key required; owner/session bound. |
| `GET /runs/:runId/activity` | Cookie session, owner | SSE stream for the owner's run. |
| `POST /runs/:runId/demo` | Cookie session + CSRF | Runs the selected preset demo. |
| `GET /metrics` | Public | Metrics v2 counts only; no DIDs, keys, evidence, or answers. |
| `POST /proof/:paymentId/share` | Cookie session + CSRF, owner | Creates an explicit share token (random 32 bytes, stored hashed, expiring). |
| `POST /proof/:paymentId/share/revoke` | Cookie session + CSRF, owner | Revokes one share token (`{ shareToken }`) or all active shares (empty body); audit logged. |
| `GET /proof/:paymentId` | Owner session, or valid share token query | Proofs are private by default. No spec/response text, keys, or wallet private keys. |

### 17.4 Current security boundaries

- **T3 does not verify delivery, authorize settlement, or prove a human.** The vault `check` is a fixed-rule check against the existing tenant vault record. It is not KYC and not a settlement verdict. T3 settlement verdicts stay disabled; `T3_TERMINAL_VERIFIER_BACKEND=t3` returns 503. CRE + local hash-bound attester + `Verifier` remain the dispute path.
- **Stage B is mock-only.** `T3_TERMINAL_T3_BACKEND=mock` is the only accepted backend. The mock returns synthetic IDs and never contacts T3. Any live T3 operation in Stage C needs the exact operation, estimated cost, receiving DID, and explicit approval.
- **Costs are estimates.** Earlier measurements are historical estimates, not current prices: admin session init about 400 credits per API process; one `updateMemberDelegation` grant about 90.1 tenant credits; a 5-credit `fundAgent` transfer (5,000,000 base units); one `check` under about 1.25 credits with exact cost unknown; per-agent usage `unknown`. The mock consumes no credits.
- **Proofs are private by default.** Only the owner session, or a holder of a valid unexpired, unrevoked share token, can read a proof. Share tokens are stored hashed and can be revoked. Share text uses "recorded" for `held` and "settled" only for `released`/`refunded`; new runs use `verifierDid: ""`.
- **Metrics v2:** `readMetricsV2` separate `demo`, `local-test`, `audit`, and legacy events into `adoption.excludedEvents`. Genuine users are distinct hashed user IDs with a successful production `t3_agent_check`. Legacy `agents/.metrics.jsonl` is not rewritten and is excluded from v2 adoption counts.
- **Single-process restriction:** in-process locks serialize runs and checks within one API process. SQLite transactions (WAL, foreign keys, `BEGIN IMMEDIATE`) protect budgets, idempotency, and creation slots across processes that share one DB file. **Operating rule: run one API process per SQLite database.** Multiple API processes against the same DB are not a supported deployment.
- **CORS:** only origins in `T3_TERMINAL_ALLOWED_ORIGINS` (default `http://127.0.0.1:5173,http://localhost:5173`). The web dev server binds `127.0.0.1` and proxies API routes same-origin (`VITE_T3_TERMINAL_API_PROXY_TARGET`, default `http://127.0.0.1:8788`).
- **Cookies:** Secure by default. In production (`NODE_ENV=production` or `T3_TERMINAL_ENV=production`), Secure is always on and attempts to disable it fail closed (`T3_TERMINAL_COOKIE_SECURE=0`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`, or `cookieSecure: false` throw). Local HTTP development needs explicit `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1` (or `T3_TERMINAL_COOKIE_SECURE=0`). Never use these on a public or production host.

### 17.5 MCP evidence-key exposure (residual)

The MCP child receives `T3_TERMINAL_ATTESTER_API_KEY` through `MCP_CHILD_ENV_KEYS` because the existing MCP buyer flow writes and reads deal evidence through the attester. This key is a scoped evidence key, not a T3 key, but a compromised MCP child can read or write evidence within the attester's scope. Keep the attester private, rotate the key if exposed, and narrow or replace this path in a later stage. Wallet private keys are no longer passed to MCP or seller children; a live-chain demo that needs child wallet signing needs a separate approved design.

### 17.6 Stage B verification results (all T3 calls mocked)

- `forge test`: 21/21 pass. `pnpm build` exit 0. `pnpm typecheck` exit 0.
- Workspace tests: 100/100 pass (agents 42, sdk 21, cre 13, t3 5, web 5, ens 5, x402-mw 5, erc8004 3, mcp 1). Agents 42 = demoApi 25 + childEnv 4 + checkLiveEnv 4 + mirrorConfig 8 + metricsStore 1.
- Stage B security/concurrency tests cover: H1 child env allowlists (4), H2 atomic slot reservation and release, M1 per-wallet revoke rate limit, M2 production Secure-cookie fail-closed rule, M3 cross-process idempotency conflict 409, L2 malformed cookie 401, L3 audit chain ID.
- Headless browser check (CDP, headless Chrome 160, injected EIP-1193 test wallet, Vite proxy on `127.0.0.1:5174` to API `127.0.0.1:8790`, mock T3, `T3_TERMINAL_ENV=local-test`, `T3_TERMINAL_ALLOW_INSECURE_COOKIES=1`): 17/17 checks pass. Covered sign-in, HttpOnly cookie, reload and CSRF rotation, agent provision, vault check with unknown credit, demo run with SSE and metrics, share link read without cookie, revoke then 404, logout then 401, reload stays signed out, signed-out run notice. Not covered: real browser extension wallet, HTTPS, public deployment.
- No live T3 verification exists. Every T3 response in Stage B tests comes from the mock client.
- `agents/.metrics.jsonl` unchanged (21 lines, 13615 bytes).

### 17.7 Residual risks and blockers after Stage B

1. No live T3 create/grant/check call was made in Stage B; the adapter and response shapes for Stage C are unverified. T3 `check` response shape is not defined in the SDK types; the UI shows "received (response shape unconfirmed)" when `result.ok` is not boolean.
2. Stage C live T3 adapter is not started. Any live T3 operation needs the exact operation, estimated cost, receiving DID, and explicit approval.
3. CSRF residual: `/auth/csrf` issues a token without the CSRF header (SameSite=Lax + CORS + origin rely on; no untrusted sibling subdomains).
4. MCP child receives `T3_TERMINAL_ATTESTER_API_KEY` (scoped evidence key).
5. One API process per SQLite DB is required; in-process locks for runs and checks do not coordinate across processes.
6. Local HTTP dev cookies need the explicit insecure opt-in; production fails closed.
7. Live CRE + Arc testnet not run; unsigned local attestation, CRE forwarder/owner trust, and existing escrow risks (`markDelivered` overwrite, deadline release without delivery, dispute liveness) remain.
8. Attester `/t3-terminal/evaluate` has no nonce/rate limit. Keep the attester private.
9. Git/licence hygiene unchanged: no root Git repo, no root LICENSE, nested `agent-vault-starter/.git`.
10. T3 settlement remains disabled. Do not re-enable `T3_TERMINAL_VERIFIER_BACKEND=t3` without a reviewed deal-bound contract and verifiable receipt.

### 17.8 Stage B status

Stage B (mock T3 onboarding) is **complete** at the reviewed scope. Stage C (live T3 adapter) is **not started** and waits for explicit approval.

---

## 18. Stage C: live T3 adapter security review (2026-12-23)

Stage C adds live T3 adapter code and automated tests only. **No T3 network call, admin session init, agent creation, deletion, funding, delegation, probe, check, invocation, quickstart rerun, deployment, or mainnet change was made.** The live pilot has not started. The mock T3 client remains the default. T3 settlement verdicts remain disabled.

### 18.1 Safeguard 1 — approval gates bind exact operation, target DID, contract, params, expiry, nonce

- Table `t3_approval_gates` stores a hashed 64-hex single-use nonce, operation, target DID, contract, canonical JSON parameter hash, expiry, state, timestamps, and note.
- `consumeApprovalGate` runs in `BEGIN IMMEDIATE`, checks state, expiry, operation, target DID, contract, and canonical parameter hash, then atomically changes `approved` to `consumed`. Wrong binding does not consume the gate; correct binding can be used once.
- Missing, malformed, expired, replayed, or substituted gates fail closed in the live client before the SDK call. The adapter records a `t3_live_operations` row with the consumed gate id.
- Canonical JSON sorts object keys so semantically equal parameter objects match, while any value or array difference changes the hash.

### 18.2 Safeguard 2 — unfunded negative probes never misclassify credit or inconclusive results

- `classifyProbeError` returns `confirmed_denied` only for HTTP 403 with reason `function_not_delegated`.
- HTTP 402, `insufficient_credit`, other 403 reasons, 5xx, timeouts, and unknown refusals return `inconclusive`. A 2xx return is `succeeded`, not denial.
- `probeLivePermission` requires `funded_base_units === 0` and records the probe outcome in `t3_probe_results`. Funding is blocked unless the latest `store` and `forget` probes are both `confirmed_denied` and `activity_verified = 1`.
- Probe activity verification is a separate approval-gated read and matches actor agent DID, `on_behalf_of` tenant DID, caller type `agent`, exact vault contract, function, and denied outcome. Missing activity stops the pilot and does not mark the probe verified.

### 18.3 Safeguard 3 — complete delegation readback stops on drift

- The exact check grant is `{grantee, contract_id, version_req: "0.1.0", scopes: [], allowed_hosts: [], function: "check"}`. Empty `scopes` means no org-data profile paths; empty `allowed_hosts` means no external hosts.
- Before-grant snapshot hash is bound into the `grant_check` gate. The grant operation writes only; it does not read back.
- After-grant snapshot is a separate gated read. `verifyDelegationGrant` compares the complete document: every unchanged existing grant (order-insensitive multiset), exactly one target grant equal to the approved row, unchanged `discover_dids`, and unchanged document-level fields.
- Any drift throws `PilotStopError` (`delegation_drift`), audits `pilot_stopped_delegation_drift`, and leaves the agent in `grant_pending`.

### 18.4 Safeguards 4 and 5 — mock default; settlement disabled

- `T3_TERMINAL_T3_BACKEND` defaults to `mock`. Live mode requires `T3_TERMINAL_T3_LIVE_ENABLED=1`, exact non-mock tenant/org DIDs, vault contract/version, pilot wallet allowlist, protected verifier DID, and check reserve >= 2,000,000 base units. Otherwise config fails closed.
- Stage C does not alter the existing `@t3-terminal/t3` settlement guard. `T3_SETTLEMENT_VERDICTS_ENABLED` remains `false`; `runConfidentialCheck` still throws. T3 is not claimed to verify delivery, human identity, KYC, or escrow settlement.

### 18.5 Safeguard 6 — no automatic follow-up live operation

- Live provisioning performs one gated create and stops at `grant_pending`; it does not grant.
- Grant does not read back; check does not read activity; funding does not check; probes do not read activity. Each follow-up needs its own approval gate and operator command.
- `agents/src/t3PilotAdmin.ts` exposes one command per operation. The HTTP routes require `x-t3-approval-nonce` for live provisioning, check, and revocation and enforce the pilot wallet allowlist. The browser UI does not auto-send a nonce.
- Ambiguous live create/save failure leaves `agent_provision_intents.state = ambiguous` and blocks automatic retry until explicit local reconciliation. Creation slot remains consumed.
- Mock rollback blocks live agent rows (`provision`, `check`, `revoke` return 409) without calling mock T3 or changing status. Live rows stay visible in `/me` until a separately approved live revocation.

### 18.6 Additional review findings and residual risks

1. **Live T3 response shapes remain unverified.** The `check` response type is not in the installed SDK. The UI keeps “received (response shape unconfirmed)” when `result.ok` is not boolean. First live check must verify the exact shape before any interpretation.
2. **Live credit charges remain unattributed.** Live operations report credit source `unknown`. A tenant-admin operation and an agent operation are attributed by actor type, but exact T3 credit delta is not known. Do not present these as measured costs.
3. **T3 activity attribution depends on the node log.** The operator must pass a correct `from_ms` window or otherwise ensure the matched denied/success entry belongs to the current operation. Matching checks actor, owner, caller type, contract, function, and outcome, but the probe result table does not store activity `seq_no`/hash.
4. **Ambiguous funding/save window.** If T3 `fundAgent` succeeds and the local DB update fails, the row can still show zero funded units. Funding gates are single-use, but a new approval could double-fund unless the operator checks the T3 balance/ledger first. Reconcile before any retry.
5. **Ambiguous create reconciliation is manual.** Clearing an intent requires an operator to verify T3 state first. The API key for a created-but-unsaved agent cannot be recovered; do not retry automatically.
6. **Live pilot wallet is an allowlist, not a separate role.** Any valid session for that wallet can request live routes, but every live call still requires a server-created approval gate nonce not exposed by the browser UI.
7. **Operator CLI is unexecuted.** The CLI compiles and its underlying functions are tested with fake SDKs, but no command was run against T3.
8. **Existing baseline risks remain.** See Sections 14 and 17.7, including CRE/Arc liveness, unsigned local attestation, T3 admin key blast radius, no Git/licence baseline, and legacy metrics file.

### 18.7 Changed files (Stage C)

- `t3/src/onboardingClient.ts` (new), `t3/src/index.ts`
- `agents/src/approvalGate.ts` (new), `agents/src/delegation.ts` (new), `agents/src/t3LiveClient.ts` (new), `agents/src/t3PilotAdmin.ts` (new)
- `agents/src/db.ts`, `agents/src/t3Client.ts`, `agents/src/onboarding.ts`, `agents/src/demoApi.ts`
- `agents/test/t3StageC.test.ts` (new), `agents/test/childEnv.test.ts`
- `t3/test/onboardingClient.test.ts` (new)
- `web/src/App.tsx`
- `.env.example`, `README.MD`, `T3_PROGRESS.md`, `T3_SECURITY_REVIEW.md`, `T3_TEST_PLAN.md`

### 18.8 Remaining live-operation approvals (all not granted)

Before any live pilot, approve each operation separately with exact target, parameters, estimated cost, expiry, and single-use nonce. No approval below was used or implied by Stage C.

1. Admin session initialization against T3 (`session_init`).
2. Contract version read for `z:2151f968bd9a51e2823ded55b5740bd260e865a4:vault` (`read_contract_version`).
3. Balance read (`read_balance`).
4. Organization agent listing (`list_agents`) to confirm no duplicate target agent.
5. Live pilot agent creation (`create_agent`) for the exact label/user hash and receiving org DID.
6. Pre-grant delegation snapshot read (`read_delegation`, purpose `before`).
7. Exact `check` grant write (`grant_check`) with version `0.1.0`, empty scopes/hosts, bound before-snapshot hash.
8. Post-grant delegation snapshot read (`read_delegation`, purpose `after`) and local drift verification.
9. Unfunded `store` negative permission probe (`probe_store`).
10. Gated activity read to verify the `store` denial (`read_activity`).
11. Unfunded `forget` negative permission probe (`probe_forget`).
12. Gated activity read to verify the `forget` denial (`read_activity`).
13. Single funding transfer from the organisation balance to the agent (`fund_agent`), exact amount >= 2,000,000 base units.
14. Exactly one live `check` invocation (`invoke_check`) with fixed vault rules.
15. Gated activity read to verify the check result entry (`read_activity`).
16. Any retry after an ambiguous or failed live operation (new gate required each time).
17. Live agent revocation / deletion (`revoke_agent`), if pilot cleanup is required.
18. Any reconciliation action that changes intent state or retries creation/funding.

### 18.9 Reproducible Stage C checks

See `T3_TEST_PLAN.md` Section 5. No live command is part of the automated checks.

---

## 19. Stage C.2 security remediation (2026-12-24)

Stage C.2 fixes every Stage C.1 audit finding in code and automated tests only.
**No live T3 call, admin session initialization, agent creation, deletion,
funding, delegation change, probe, check, invocation, quickstart, deployment,
or mainnet change was made.** The mock T3 client remains the default and live
T3 behavior remains unverified.

### 19.1 Finding-to-fix mapping

| Finding | Fix | Files | Tests |
|---|---|---|---|
| **H-1** duplicate funding / transaction integrity (historical Stage C.2.1; current rules in Section 20.3) | `t3_funding_intents` with partial unique index on active statuses enforces one unresolved intent per agent across processes. Current states are `intent_created`, `submitted`, `succeeded`, `ambiguous`, `completed`, `failed`. `submitted` is committed before the T3 call. T3 success persists `succeeded`; error sets `ambiguous`; no automatic retry. `confirm_funded` and `confirm_not_funded` are disabled for `submitted` and `ambiguous`. Only `intent_created` can be safely cancelled; only `succeeded` with matching SDK `fund_agent` operation evidence can be completed. | `agents/src/db.ts`, `agents/src/t3LiveClient.ts`, `agents/src/t3PilotAdmin.ts` | H-1 tests plus Stage C.2.3 evidence/restart/concurrency tests |
| **M-1** grant proof bound to real T3 reads | Local JSON files are no longer proof. New `t3_delegation_snapshots` stores canonical document hash, operation id, agent, org, contract, vault version, provisioning attempt, and purpose. New `t3_grant_attempts` links the before snapshot to a successful `grant_check` operation and gate. `verifyLiveGrantReadback` loads only persisted snapshots, requires a successful gated before read, successful `grant_check`, fresh separately gated after read (row-order and gate separation), matching agent/org/contract/version/attempt, compares the complete document, and consumes a `verify_grant` gate before guarded activation. CLI `--before`/`--after` file activation is removed; commands take snapshot ids. | `agents/src/db.ts`, `agents/src/t3PilotAdmin.ts`, `agents/src/t3LiveClient.ts`, `agents/src/onboarding.ts` | M-1 tests: happy flow with `verify_grant`, missing gate, tampered snapshot, stale after-snapshot, missing grant operation, wrong org, wrong contract version, delegation drift |
| **M-2** operation-linked, bounded activity verification | `readActivity` requires finite `fromMs` and `toMs` (no `from_ms = 0` default), follows the SDK's `before_seq`/`next_seq` cursor within one consumed gate (safe page cap), and persists matched `activity_seq_no`/`activity_hash`. Probe verification requires a probe `operation_id` stored from the live client, checks the operation row and confirmed-denied outcome, validates the operation timestamp inside the window, rejects sequence numbers not newer than the prior verified baseline, and checks exact actor/org/contract/function/outcome/timestamp. Check verification requires the exact successful `agent_operations` row and its linked successful `invoke_check` operation, and a guarded update that must affect exactly one row. | `agents/src/t3PilotAdmin.ts`, `agents/src/t3Client.ts`, `agents/src/t3LiveClient.ts`, `agents/src/onboarding.ts`, `agents/src/db.ts` | M-2 tests: stale activity, outside window, missing/wrong operation id, failed check, pagination cursor success, exhausted pagination, zero-row update rejection |
| **M-3** real live-client boundary | `createDemoApp` derives live mode from the injected client's `kind`, runs `assertLiveConfig()` whenever the client is live, and rejects config/client kind disagreement. `livePilotWalletAllowed` takes the client kind and fails closed when the pilot flag, exact wallet, or session wallet is missing. | `agents/src/demoApi.ts` | M-3 tests: mock config + live client, live config + mock client, missing wallet, missing protected verifier, HTTP wrong wallet |
| **M-4** ungated legacy live operations | **Superseded by Section 20.2:** legacy `getOrCreateVisitorDid`, `verifyT3ContractVersion`, and `getCreditBalance` always fail closed regardless of environment flags. `@t3-terminal/t3` exports no raw `LiveOnboardingT3`, no `createDefaultLiveT3Sdk`, and no gated bridge factory. The compiled raw wrapper was removed from `t3/src` and `t3/dist`. Package `exports` exposes only the package root. The trusted `@t3-terminal/agents` package is the only intended live-operation boundary; local process trust is still required. | `t3/src/index.ts`, `t3/src/onboardingClient.ts`, `t3/dist/*`, `t3/package.json`, `agents/src/t3LiveClient.ts`, `agents/src/t3LiveSdk.ts` | Package tests assert public exports, disabled legacy helpers, root-only exports, and no raw wrapper in generated output |
| **L-1** expired gate rollback | `consumeApprovalGate` returns the expiry outcome from the transaction, commits `state = 'expired'`, then throws after commit. Read-only `validateApprovalGate` also persists lifecycle expiry. | `agents/src/approvalGate.ts` | Gate test asserts committed `expired` state |
| **L-2** revocation ambiguity | Gate rejection (`approval_gate_rejected`/`approval_gate_required`) returns 403 without marking `revoke_pending`. Ambiguous T3 deletion marks `revoke_pending`. Local persistence failure after T3 deletion attempts a separate `revoke_pending` fallback and returns 503. Protected verifier DID is rejected before T3. | `agents/src/onboarding.ts`, `agents/src/t3LiveClient.ts` | L-2 tests: gate rejection, protected verifier, ambiguous delete, post-success persistence failure |
| **L-3** check reservations | `runAgentCheck` validates the `invoke_check` gate before budget reservation and key decryption. Deterministic gate rejection at the live client releases reservations; ambiguous invocation keeps them consumed. | `agents/src/onboarding.ts`, `agents/src/approvalGate.ts` | L-3 tests: no budget on early rejection, release on consume-time gate rejection, keep on timeout |
| **L-4** probe association | Live client returns exact `operationId` and `approvalGateId` for probes (and funding/grant/check). `probeLivePermission` stores and verifies them directly; no latest-by-timestamp lookup. | `agents/src/t3LiveClient.ts`, `agents/src/t3PilotAdmin.ts`, `agents/src/db.ts` | L-4 concurrent probe association test |
| **L-5** test gaps | Added failure, concurrency, two-connection, stale-activity, protected-target, revocation-failure, and config-mismatch tests; existing tests kept. | `agents/test/t3StageC.test.ts`, `t3/test/onboardingClient.test.ts` | Workspace 125/125 |

### 19.2 Database migration (schema version 3)

`migrate()` applies version 3 in one `BEGIN IMMEDIATE` transaction after versions
1 and 2. It preserves all existing rows: it uses `ALTER TABLE ... ADD COLUMN`
and `CREATE TABLE`, never resets or recreates the database.

- `agents.provision_attempt_id TEXT` (nullable for pre-existing rows).
- `agent_operations.t3_operation_id TEXT`.
- `t3_probe_results.operation_id`, `activity_seq_no`, `activity_hash`.
- `t3_funding_intents` (id, agent_did, amount_base_units, approval_gate_id, status, t3_operation_id, reconciliation_note, created_at, updated_at, completed_at) plus partial unique index `idx_t3_funding_intents_active` on `(agent_did) WHERE status IN ('intent_created','submitted','ambiguous','succeeded')` after migration v4.
- `t3_delegation_snapshots` (operation_id, agent_did, org_did, contract, vault_version, provision_attempt_id, purpose, document_hash, document_json, created_at).
- `t3_grant_attempts` (agent_did, before_snapshot_id, grant_operation_id, approval_gate_id, before_document_hash, org_did, contract, vault_version, provision_attempt_id, created_at).

### 19.3 Funding failure and reconciliation procedure (historical; superseded by Section 20.3)

Section 19 describes Stage C.2.1. **Do not use its old `pending` status or activity-log reconciliation rules.** Stage C.2.3 disables `confirm_funded` and `confirm_not_funded` for `submitted` and `ambiguous` intents and disables `confirm_deleted` for revocation. See Section 20 for the current state machine and manual escalation procedure.

6. Funding requires both `store` and `forget` probes to be `confirmed_denied` with activity verified before any intent is created.

### 19.4 Approval-gate boundaries and trust model

- Every live T3 call still consumes one single-use gate bound to operation, target DID, contract, canonical parameter hash, and expiry.
- There is no gated bridge or caller-controlled authorizer factory. `@t3-terminal/t3` exports types, classifiers, and fail-closed legacy helpers only. The only intended live-operation boundary is the trusted `@t3-terminal/agents` package. **A fully compromised host process can read `T3N_API_KEY`, the database, and memory, and can bypass approval gates. Package exports do not provide host-process isolation. Approval gates protect against application path mistakes, replayed requests, parameter substitution, and concurrent operators. Local process trust is required.**
- The compiled `t3/dist/onboardingClient.js` contains no raw mutation wrapper. `my-t3n-app/quickstart.ts` is an unsafe, non-authoritative raw SDK script and is blocked unless two explicit unsafe flags are supplied.
- `verify_grant` is a local verification gate: it consumes a gate bound to the exact before snapshot, after snapshot, hashes, and grant operation, then compares the persisted snapshots.

### 19.5 Mock vs live behavior

- **Mock (`T3_TERMINAL_T3_BACKEND=mock`, default):** synthetic IDs, no network, no approval gates, existing demo/provision/check/revoke workflow unchanged. The mock client `kind` allows the demo pilot-wallet check to pass.
- **Live (`T3_TERMINAL_T3_BACKEND=live`):** requires explicit enable, pilot wallet, exact non-mock IDs, vault contract/version, protected verifier, and minimum reserve. Every mutation and read uses a consumed gate. Client kind must match config. Legacy ungated live helpers throw. All live behavior is tested only with injected fake SDKs; no real T3 network behavior is validated.

### 19.6 Remaining limitations and unverified behavior

- No live T3 call was made. Real SDK wire payloads, `check` response shape, activity log rows, pagination behavior under live filters, and exact credit charges remain unverified. `GetActivityLogOptions.before_seq`/`next_seq` behavior was implemented from installed SDK 5.49.0 declarations, not from a live call.
- Activity logs cannot prove funding amount, source organisation, destination, or exact transaction. `submitted` and `ambiguous` intents stay unresolved permanently unless a future authoritative T3 lookup exists. Activity entries have no operation id; timestamp bounds provide correlation only and are subject to per-node clock skew.
- Ambiguous agent creation still requires manual reconciliation; the created agent key is unrecoverable from the local database if the save failed.
- Activity-to-operation linkage is by exact operation id, timestamp window, sequence monotonicity, and actor/org/contract/function/outcome fields; T3 does not expose a per-operation correlation id in the activity entry used here.
- Approval gates and the live bridge do not protect against a fully compromised host process.
- Existing baseline risks remain: CRE/Arc liveness, unsigned local attestation, escrow `markDelivered`/deadline/ dispute risks, T3 admin key blast radius, no Git/licence baseline, legacy metrics file unchanged.
- Stage C.3 or any live T3 operation is not started and needs explicit new approval.

---

## 20. Stage C.2.2 audit and Stage C.2.3 remediation (2026-12-24)

Stage C.2.2 was an independent read-only audit of Stage C.2.1. Its verdict was **NOT READY**. No files were changed by the audit. Stage C.2.3 fixes every actionable finding in local source and tests only. **No T3 session, network/API call, credit use, agent create/delete/fund/delegate/probe/invoke, contract, wallet, deployment, CRE, Arc, or mainnet action was performed.** The mock T3 client remains the default.

### 20.1 Stage C.2.2 findings and final status

| Finding | Severity | Final status in Stage C.2.3 |
|---|---|---|
| C-1 funding reconciliation accepted empty or unrelated activity as proof of funding/amount/outcome | Critical | **Fixed fail-closed.** Funding reconciliation read is disabled. `confirm_funded` and `confirm_not_funded` are disabled for `submitted` and `ambiguous`. No activity entry can resolve a funding intent. |
| C-2 `confirm_not_funded` could ignore a successful T3 call after local persistence failure | Critical | **Fixed.** `confirm_not_funded` is allowed only for `intent_created` (safe cancel before submission). Every submitted/ambiguous/succeeded state is refused. A missing success row is no longer treated as failure evidence. |
| H-1 revocation confirmed deletion from absence in `listAgents` | High | **Fixed fail-closed.** `confirm_deleted` is disabled. Absence is recorded as `absent_unverified`, never as deleted. Agents remain `revoke_pending`. `unclassified`, missing `unclassified`, duplicates, page-cap, incomplete pages, and pagination errors fail closed. |
| H-2 funding `succeeded` evidence had no independent readback | High | **Mitigated and documented.** SDK 5.49.0 has no authoritative lookup for an org-funded transfer by amount/source/destination/transaction. `succeeded` is accepted only from a successful SDK `fundAgent` call with a positive `seqNo`, and `confirm_funded` revalidates the linked successful `fund_agent` operation, target, contract, gate, amount, and sequence. No independent ledger readback exists; funding remains unverified live. |
| M-1 activity matching relied on per-node wall-clock timestamps | Medium | **Mitigated and documented.** Sequence ordering is validated (positive integer, descending per page, no duplicate across pages, cursor moves downward). Operation and gate window checks remain. Activity is correlation evidence only, not exact operation proof; it is never used for funding or revocation decisions. |
| M-2 raw compiled `LiveOnboardingT3` wrapper remained in `t3/dist` | Medium | **Fixed.** Raw wrapper removed from `t3/src` and compiled `t3/dist`; no bridge or caller-controlled authorizer exists; package exports only the root; generated output checked by test. |
| M-3 security documentation was stale | Medium | **Fixed.** This section and updates in `T3_PROGRESS.md`, `T3_TEST_PLAN.md`, and `README.MD` describe the current state and limitations. |
| L-1 quickstart script could mutate T3 directly | Low | **Fixed.** `quickstart.ts` is blocked before any SDK call unless both `T3_TERMINAL_ENABLE_UNSAFE_QUICKSTART=1` and `--unsafe-i-understand-this-bypasses-t3-terminal-gates` are supplied. It is documented as unsafe and outside the T3 Terminal trust boundary. |
| L-2 funding evidence had no funding filter or entry validation | Low | **Fixed by disabling activity-based funding reconciliation.** No funding decision reads activity entries. |

### 20.2 Authoritative evidence investigation

Installed SDK: `@terminal3/t3n-sdk@5.49.0`.

- `fundAgent(agentDid, amount, { fromOrg })` returns `{ seqNo }`. The SDK docs call it the ledger transaction sequence number and say it throws on auth, refusal, or insufficient balance. This documents the direct call result, but the SDK exposes no lookup by `seqNo` for an organisation-funded transfer that returns amount, source organisation, destination, and status.
- `getUsage` / `getBalance` are self-only reads of the caller's own credit row and usage feed (`UsageEntry` has `seq_no`, `kind`, `amount`, `direction`, `counterparty`, `timestamp_ms`). T3 Terminal funds from the organisation balance (`fromOrg`), so the operator's self-only feed is not authoritative proof of the organisation transfer. No source-DID field is exposed. T3 Terminal does not use `getUsage` as funding proof.
- `getActivityLog` has no amount or source organisation; `custom` is not mapped. `timestamp_ms` is per-node wall-clock time with documented skew; order by `seq_no`.
- `listAgents` returns only org-owned agents, excludes services, and reports `unclassified` counts (absent means not reported, not zero). The SDK documents no strong-consistency or complete-membership guarantee from absence. `deleteAgent` returns a result, but no independent lookup proves that a given DID no longer exists.

Conclusion: **no authoritative funding lookup and no authoritative deletion lookup exist in SDK 5.49.0.**

### 20.3 Current funding state machine and manual escalation

States: `intent_created`, `submitted`, `succeeded`, `ambiguous`, `completed`, `failed`.

1. The `fund_agent` approval gate is consumed, then `intent_created` and the operation are committed together. An existing active intent blocks the insert before any T3 call.
2. The client commits `submitted` before calling T3. A crash before that commit is safely cancellable; a crash after it is treated as possibly submitted.
3. T3 error or timeout sets `ambiguous`. It is never failure and never retried automatically. `submitted` and `ambiguous` both block new funding for the agent.
4. T3 success with a positive integer `seqNo` persists `succeeded` and operation metadata in one transaction. If local success persistence fails, the intent remains `submitted` and blocks retry.
5. `fundLiveAgent` completes a `succeeded` intent only with guarded `funded_base_units = 0` and matching amount/state. If the balance update fails, the intent stays `succeeded` and blocks retry.
6. **Disabled:** `confirm_not_funded` for `submitted`, `ambiguous`, or `succeeded`; `confirm_funded` for `submitted` or `ambiguous`; and the gated `reconcile-funding-read` operation. An empty log, unrelated activity, timeout, or missing local success row never proves failure.
7. Allowed: `confirm_not_funded` only for `intent_created` (proves the external call never started); `confirm_funded` only for `succeeded` with a matching successful SDK `fund_agent` operation, exact amount, agent, contract, gate, and persisted `seqNo`.
8. **Manual escalation:** for `submitted`/`ambiguous`, keep the intent and agent funding blocked. Review T3 ledger state outside T3 Terminal using an approved, audited process. Do not edit the database or retry funding. `submitted`/`ambiguous` stay unresolved until a future T3 Terminal release has authoritative T3 transaction evidence. A local DB failure after a T3 success remains unresolved and must not be marked failed.

### 20.4 Current revocation behavior and manual escalation

- `confirm_deleted` is disabled for all intents. An absent DID from `listAgents` produces `absent_unverified` with `complete = false` and a limitation message, never `deleted`.
- The adapter preserves `unclassified`: `> 0` makes the listing ambiguous; absent/null means not reported and also makes absence ambiguous. Duplicate entries, page-cap exhaustion, cursor loops, incomplete pagination, and listing errors fail closed.
- Presence of the target DID yields `exists`; `confirm_exists` records that result but keeps status `revoke_pending`. `keep_unresolved` records the reason and limitations. No automatic deletion retry occurs.
- **Manual escalation:** keep the agent in `revoke_pending`. Review T3 organisation membership and deletion state outside T3 Terminal through an approved process. Do not set `revoked` locally without authoritative deletion evidence.

### 20.5 Activity timestamp and sequence limits

SDK `ActivityEntry.timestamp_ms` is per-node wall clock and can be skewed; `seq_no` is the ordering key. T3 Terminal now requires valid positive sequence numbers, descending order within each page, no duplicate sequence across pages, and a cursor that moves downward. It preserves bounded gate parameters, agent/function/outcome filters, operation-window coverage, and newer-than-baseline checks. Activity entries have no operation id. Activity verification is **correlation evidence only** and never establishes exact operation attribution for funding or revocation decisions.

### 20.6 Package boundary and local-process assumptions

- `t3/src/onboardingClient.ts` and compiled `t3/dist/onboardingClient.js` contain no `LiveOnboardingT3` class, no raw mutation wrapper, no default SDK factory, and no gated bridge. `t3/dist/index.*` exports no mutation client. `t3/package.json` exports only `"."`.
- Legacy `getOrCreateVisitorDid`, `verifyT3ContractVersion`, and `getCreditBalance` always throw and cannot be enabled by environment variables or `.env`.
- The only intended direct SDK import for live operations is `agents/src/t3LiveSdk.ts`, inside the trusted `@t3-terminal/agents` package. `agents/dist` contains that internal adapter by design.
- `my-t3n-app/quickstart.ts` still exists as an unsafe local example. It requires two explicit flags and is not imported by T3 Terminal packages. It is not part of the trusted authorization boundary.
- **Package boundaries do not provide host-process isolation.** A compromised host can read local credentials and the database and can bypass gates. Local process trust is required.

### 20.7 Tests and validation (all T3 calls mocked)

Stage C.2.3 added or updated regression tests for: empty/unrelated/malformed funding evidence; wrong sequence, amount, agent, contract or gate on `succeeded`; submitted/ambiguous refusal; restart persistence; concurrent and duplicate gate blocking; safe pre-submit cancel; absence not proving deletion; unclassified present/absent; duplicates; pagination errors and page cap; verifier protection; clock skew; sequence ordering and duplicate sequence; gate window tampering; package exports; disabled legacy helpers; and generated output with no raw wrapper. Migration tests cover v2/v3/v4 preservation, rollback, unresolved states, and concurrent gate consumption. These are mocked tests, not production security proof or live T3 validation.

No live T3 behavior was verified. Real SDK wire payloads, live funding ledger state, live `listAgents` pagination and consistency, and live activity ordering/skew remain unverified.

### 20.8 Live-operation readiness decisions

| Operation | Decision | Reason |
|---|---|---|
| Agent creation | Unverified | Gated create-only path is tested with fakes only; no live T3 verification. |
| Agent funding | Unverified | Direct SDK success semantics are the only evidence; no authoritative lookup for submitted/ambiguous; live ledger behavior unverified. |
| Delegation | Unverified | Snapshot/version/grant binding is implemented and locally tested; no live T3 verification. |
| Vault check | Unverified | Gated and operation-linked locally; live response and activity behavior unverified. |
| Agent revocation | Disabled | `confirm_deleted` is disabled; safe deletion proof is unavailable from SDK `listAgents`. |
| Activity verification | Unverified | Sequence and window checks are local; timestamps can skew and there is no operation id. Use as correlation only. |

No live operation is approved. Any future live pilot needs a new independent review and explicit per-operation approval.

## 21. Stage C.2.4 audit and Stage C.2.5 remediation (2026-12-24)

Stage C.2.4 was an independent read-only audit of Stage C.2.3. It found one critical and one high issue that Stage C.2.3 missed, plus two medium documentation and eligibility issues. Stage C.2.5 fixes them in local code and mocked SQLite tests only. **No T3 network/API call, admin session, credit use, agent creation, funding, delegation, invocation, deletion, Arc, CRE, mainnet, or deployment operation happened in Stage C.2.5.** The approval gates, package cleanup, quickstart guard, and the other Stage C.2.3 fail-closed changes passed the C.2.4 inspection and are unchanged.

| ID | Severity | Finding | Status | Evidence |
|---|---|---|---|---|
| F-1 | Critical | Two processes could both pass the funding precheck; after one completed funding (intent `completed`, outside the unique index), the other could insert a fresh intent and submit a second transfer. | **Fixed** | `agents/src/t3LiveClient.ts:40` `fundingReservationRefusal` and `:905-950` single `BEGIN IMMEDIATE` reservation; `agents/src/approvalGate.ts:194` `consumeApprovalGateInTransaction`; `agents/src/db.ts:343` migration v5. |
| F-2 | High | Live `/agent/revoke` marked an agent `revoked` whenever `deleteAgent` resolved, without validating `registryRecordDeleted`. | **Fixed (operation disabled)** | `agents/src/t3LiveClient.ts:1069` refuses before any gate or SDK call; `agents/src/onboarding.ts:533` live path never calls T3 and never marks revoked; `agents/src/t3PilotAdmin.ts:1300` CLI `revoke` refuses. |
| F-3 | Medium | `activity_verified` probes were a funding prerequisite although activity is correlation-only evidence. | **Fixed (requirement removed)** | `agents/src/t3PilotAdmin.ts:1011-1024` requires only a direct HTTP 403 `function_not_delegated` probe result. |
| F-4 | Medium | SDK funding success could read as an independently verified ledger transfer. | **Fixed (kept unverified)** | `agents/src/t3PilotAdmin.ts:989`, `:1068`, `:1100` return and audit `ledgerVerification: "unverified"`; no ledger lookup is inferred. |

### 21.1 F-1: atomic funding reservation

- `fundAgent` in the live client now runs one `BEGIN IMMEDIATE` transaction that (1) consumes the `fund_agent` approval gate, (2) re-reads the agent row and refuses unless it is a live, `active` agent with `funded_base_units = 0`, (3) refuses if any funding intent for the agent exists in any status other than `failed`, and (4) inserts the operation row and the `intent_created` intent. SQLite serializes writers across connections and processes, so two competing funders cannot both reserve.
- A refused reservation throws inside the transaction, so it rolls back: the gate stays unconsumed, no intent is written, and **no T3 call is made** (`funding_intent_unresolved`, HTTP 409).
- Migration v5 recreates `idx_t3_funding_intents_active` over `intent_created`, `submitted`, `ambiguous`, `succeeded`, **and `completed`**. A completed funding therefore blocks every later attempt at the database level, not only in application code. Only `failed` (the safe pre-submit cancel of an `intent_created` intent) permits another attempt.
- `submitted` and `ambiguous` remain unresolved and non-retryable; `confirm_funded` and `confirm_not_funded` stay disabled for them (Section 20). The `fundLiveAgent` precheck remains as an early refusal, but it is no longer the authority.
- No in-memory mutex is relied on.

### 21.2 F-2: live revocation disabled

- `createLiveT3Client(...).revokeAgent` throws `live_revocation_disabled` (HTTP 503) before consuming any gate and never calls `sdk.deleteAgent`.
- `revokeAgent` in onboarding (used by `POST /agent/revoke`) for a live agent makes no T3 call. An `active` or `grant_pending` agent is **locally deactivated** to `revoke_pending`; a `revoke_pending` agent stays `revoke_pending`. The response is HTTP 503 with `reason: "live_revocation_disabled"`, `revoked: false`, and the agent's status. It never returns `reused: true` or `alreadyRevoked`, so it cannot imply a deletion happened.
- The operator CLI `revoke` command (`revokeLiveAgent`) throws `PilotStopError("live_revocation_disabled")` before any live or local change.
- `confirm_deleted` reconciliation stays disabled (Section 20). `revoke_pending` means "locally deactivated, deletion unverified", never "deleted". Removing a live agent from T3 requires manual escalation outside T3 Terminal.
- Mock revocation (the default demo backend) is unchanged: the mock contacts no T3 service.

### 21.3 F-3 and F-4: activity and funding evidence limits

- Activity logs cannot prove funding, deletion, or transaction settlement. Timestamps can skew across nodes and entries carry no operation id or amount. Activity is not consulted for funding eligibility, funding reconciliation, or revocation.
- Funding eligibility now requires only that the latest `store` and `forget` probes returned a direct HTTP 403 `function_not_delegated` (`confirmed_denied`). This is an SDK response, not activity evidence, and is still not authoritative proof of the full grant policy.
- A successful SDK `fund_agent` call is recorded as `ledgerVerification: "unverified"` in the response and audit log. No ledger lookup, balance inference, or activity inference is used to claim a verified transfer. Live funding must not be approved without authoritative transfer evidence.

### 21.4 Tests (all T3 calls faked)

`agents/test/t3StageC.test.ts` adds seven Stage C.2.5 tests: two SQLite connections racing to fund; a stale precheck after another process completed funding (including the database refusing a second intent); interruption before and after T3 submission with restart persistence; refused reservations making no T3 call; every live revocation path (onboarding, live client, HTTP, CLI) disabled, including `deleteAgent` results of `false`, `undefined`, partial objects, and `registryRecordDeleted: false/true`; and activity verification no longer gating funding. The old L-2 test, which asserted that live deletion could mark an agent revoked, was replaced because that behaviour is now forbidden. These are mocked tests, not live T3 validation.

### 21.5 Live-operation readiness after Stage C.2.5

| Operation | Decision | Reason |
|---|---|---|
| Agent creation | Unverified | Gated create-only path tested with fakes only. |
| Agent funding | **Unverified; do not approve** | Atomic one-funding-per-agent reservation is local; SDK success is not an independently verified ledger transfer. |
| Delegation | Unverified | No live T3 verification. |
| Vault check | Unverified | No live T3 verification. |
| Agent revocation | **Disabled** | No authoritative deletion evidence; every live path refuses and agents stay `revoke_pending`. |
| Activity verification | Unverified, correlation only | Not used for funding, deletion, or settlement decisions. |

Remaining limitations: local controls do not protect against a compromised host process; on Windows, POSIX mode 600 is not enforced on the local encryption key file or the SQLite database, so they rely on the user account and NTFS permissions (two demo API tests that assert mode 600 fail there and are left failing on purpose); live SDK payloads, ledger state and pagination remain unverified. No live pilot may start without a new independent review and explicit per-operation approval.
