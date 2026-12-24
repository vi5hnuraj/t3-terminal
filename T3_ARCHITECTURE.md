# T3 Terminal T3 Architecture

Status: proposed design. Nothing in this document is implemented. Existing T3 Terminal components stay the foundation.

## 1. System architecture

### Current (verified)

```
Buyer agent (agents/src/buyer.ts)
  -> MCP client (mcp/src/server.ts tools)
    -> T3TerminalClient (sdk/src/client.ts)
      -> EIP-3009 sign (sdk/src/eip3009.ts)
      -> HTTP to seller (agents/src/seller.ts + x402-mw/src/index.ts)
        -> onSettle -> T3TerminalEscrow.open (contracts/src/T3TerminalEscrow.sol:76)
        -> onAfterSettle (x402-mw/src/index.ts:84) -> markDelivered (:135)
      -> evidence PUT (cre/src/attester.ts:65)
      -> release (:144) or dispute (:156)
Disputed event
  -> Chainlink CRE log trigger (cre/src/workflow.ts:56)
    -> read specHash/responseHash from escrow (:112)
    -> Confidential HTTP POST /t3-terminal/evaluate (:76), bearer secret from vault (:98)
      -> attester: hash check, heuristic or Confidential AI (cre/src/attester.ts:79-156)
    -> CRE report -> Verifier.onReport (contracts/src/Verifier.sol:47)
      -> checks forwarder + workflow owner (:48-52)
      -> escrow.resolve(id, deliveredOk) (:68)
        -> payout + Reputation.record (T3TerminalEscrow.sol:166-183)
Reputation mirror (agents/src/mirror.ts) -> ENS text records (ens/src/index.ts), ERC-8004 feedback (erc8004/src/index.ts)
Dashboard (web/src/App.tsx, web/src/chain.ts) -> demo API + Arc event watch
```

### Target with T3 (proposed)

```
                        T3 Network (Intel TDX TEE nodes)
  +---------------------------------------------------------------+
  | Tenant z:<tid>: ...                                           |
  |   secrets map: attester key, provider credential             |
  |   TEE verification contract (WASM): checks spec vs response   |
  |   activity log (append-only) + credits/usage ledger           |
  +---------------------------------------------------------------+
        ^ authenticate / invoke            ^ grant + secrets
        |                                  |
  Buyer/Seller/Verifier/Principal DIDs     |
        |                                  |
  T3 Terminal backend (@t3-terminal/t3) ---------+
        |  optional backend = t3
        v
  CRE workflow (unchanged trigger, optional T3 adapter)
        -> Verifier.onReport (unchanged, still only settlement authority)
        -> T3TerminalEscrow.resolve (unchanged)
        -> Reputation + ENS + ERC-8004 (unchanged, DID added as extra field)
        -> metrics store -> GET /metrics -> dashboard + Share Proof on X
```

Key rule: T3 supplies confidentiality, identity, policy, audit, and usage evidence. CRE + `Verifier` keep settlement authorization.

## 2. Component responsibilities

| Component | Responsibility | Must stay stable |
|---|---|---|
| `contracts/` | Hold funds, enforce state machine, verify CRE report caller/metadata, pay out, record reputation | ABIs, `resolve`, `onReport`, `open` |
| `sdk/` | Buyer API, hashing, EIP-3009, chain reads | `T3TerminalClient` methods, `DealSnapshot` |
| `x402-mw/` | x402 offer, verify, settle into escrow, mark delivered | offer `extra` fields, `t3-terminal` scheme |
| `mcp/` | Agent tool surface | existing 7 tool names |
| `cre/` | Dispute trigger, evidence fetch/evaluate, report submission; optional T3 verification adapter | `/t3-terminal/evaluate`, report ABI, forwarder call |
| `t3/` (new) | T3 session, DID, delegation, secrets, TEE verification, audit, usage | new package, feature-flagged |
| `agents/` | Demo orchestration, presets, metrics recorder, mirror | existing scripts |
| `web/` | Scenario buttons, receipt, metrics panel, share button | no redesign |

## 3. Sequence diagrams

### 3.1 Honest delivery (existing, verified)

```mermaid
sequenceDiagram
  participant B as Buyer agent
  participant S as Seller (x402-mw)
  participant E as T3TerminalEscrow
  participant A as Attester
  participant W as Web demo API
  B->>S: GET /data + x-t3-terminal headers
  S-->>B: 402 PAYMENT-REQUIRED (paymentId, specHash, window)
  B->>B: sign EIP-3009 nonce=paymentId
  B->>S: GET /data + x-payment
  S->>S: verify terms + signature
  S->>E: open(OpenRequest) (EIP-3009 receiveWithAuthorization)
  S-->>B: 200 delivery body
  S->>E: after settle -> markDelivered(responseHash)
  B->>A: PUT /spec/{id}, PUT /response/{id}
  B->>B: inspectDelivery -> deliveredOk=true
  B->>E: release(id)
  E->>E: payout seller, record rep both sides
```

### 3.2 Bad delivery / dispute (existing, verified locally and on Anvil)

```mermaid
sequenceDiagram
  participant B as Buyer agent
  participant E as T3TerminalEscrow
  participant C as CRE workflow
  participant A as Attester
  participant V as Verifier
  B->>E: dispute(id)
  E-->>C: Disputed(id) log trigger
  C->>E: deals(id) read specHash/responseHash
  C->>A: POST /t3-terminal/evaluate (bearer from vault)
  A->>A: recompute hashes; judge; build attestation hash
  A-->>C: { deliveredOk, attestation, specHash, responseHash }
  C->>V: forwarder report (id, deliveredOk, attestation)
  V->>V: check forwarder + workflow owner + non-empty attestation
  V->>E: resolve(id, deliveredOk)
  E->>E: refund buyer, record seller loss + buyer/seller principal
```

### 3.3 Proposed confidential verification with T3 (Phase 3)

```mermaid
sequenceDiagram
  participant C as CRE workflow
  participant T as T3 Terminal t3 adapter
  participant N as T3 TEE node
  participant P as T3 verify contract (WASM)
  participant API as Optional external API
  C->>T: evaluate(id, expectedSpecHash, expectedResponseHash)
  T->>N: invoke(contract, {store/verify}, pii_did or self)
  N->>P: authenticated call; member delegation checked
  P->>P: decrypt spec/response from tenant map inside TEE
  P->>P: compare hashes, evaluate spec vs response
  opt outbound API check
    P->>API: http-with-placeholders / outbox with {{secret.*}}
  end
  P-->>N: { deliveredOk, specHash, responseHash, reason_code }
  N-->>T: decoded result plus activity-log entry
  T-->>C: verdict + receipt hash stored off-chain
  C->>C: build CRE report (settlement still via Verifier)
```

## 4. Data-flow and what is confidential

| Data | Where it lives now | Target with T3 | Exposure rule |
|---|---|---|---|
| Spec JSON | Plain file `cre/.evidence/spec/<id>.json` via attester PUT (`attester.ts:65`) | Sealed in tenant KV map `z:<tid>:...`; only TEE contract reads | Never in prompts, logs, frontend, chain |
| Delivery response | Plain file `cre/.evidence/response/<id>.json` | Sealed same map | Same |
| Spec/response hashes | On-chain deal + events | On-chain + T3 verdict input | Public, safe |
| Attester API key | `.env` + CRE `vaultDonSecrets` | `z:<tid>:secrets` + org secret store | Secret, server-side only |
| Confidential AI key | `.env` on attester host | Sealed secret used only in TEE egress | Secret |
| DIDs / owner DIDs | None | T3 DID docs; optional ENS/ERC-8004 fields | Public |
| Verdict + attestation | Attestation is a keccak hash (`attester.ts:248`) | TEE result + off-chain receipt; CRE report unchanged | Verdict public; receipt hash public |

## 5. Trust boundaries

1. **On-chain boundary (strongest):** `T3TerminalEscrow` trusts only `verifier` for `resolve`. `Verifier` trusts only `forwarder` plus `expectedWorkflowOwner` metadata. Neither knows about T3.
2. **CRE boundary:** CRE workflow and its DON credentials can produce any `(id, deliveredOk, attestation)` report for a disputed deal. Compromise here equals settlement authority for disputed deals. Must stay tightly access-controlled.
3. **Attester boundary:** The current attester decides the verdict. It is a plain HTTP service, evidence files are unauthenticated on read/write, and the API key check can be disabled if `T3_TERMINAL_ATTESTER_API_KEY` is empty (`attester.ts:159`).
4. **AI boundary:** The LLM output is text parsed to a boolean (`confidentialAi.ts:parseVerdictOutput`). It is not a proof. The heuristic fallback runs silently on error by default (`CONFIDENTIAL_AI_FALLBACK !== "0"`, `attester.ts:37`).
5. **T3 boundary (new):** Node hardware/measurements verified through `resolveTrustAnchor` and DKG attestation. T3 contract logic and grant policy enforce access. T3 returns data to the caller; T3 testnet operator and your T3 org admin are trusted for availability and for policy administration.
6. **Client boundary:** Agent prompts/tool outputs, browser bundle, demo API. No secrets may cross this boundary.

## 6. Identity and permissions model (proposed)

| Role | T3 identity | How created | Permissions |
|---|---|---|---|
| Principal / owner | Human DID (`did:t3n:...`) from developer key | Claim page + `authenticate` | Owns org, funds agents, signs delegation |
| Buyer agent | Org-owned agent DID + API key | `createAgent` / `t3n agent create` | Allowed only `verify`? No: buyer calls T3 Terminal backend and local policy check; spend cap enforced by SDK/MCP |
| Seller agent | Org-owned agent DID + API key | same | Outbound host allowlist only to seller service and evidence store |
| Verifier agent | Separate agent DID + API key | same | Grant: one function on T3 verify contract, `allowed_hosts` only required API host, no write scope |
| Deal binding | `dealId -> { buyerDid, sellerDid, verifierDid, ownerDid }` side record; hashes in T3 verdict input | backend store + activity log | Publicly readable; DIDs resolved via `GET /api/did/<did>` |

Enforcement layers:
- **T3 native:** grant per `(grantee, contract_id, function)`, scopes, `allowed_hosts`, `window`; org delegation second edge. Only `read` scope verb is currently enforced; do not rely on `write`/`delete` verbs.
- **T3 Terminal native:** escrow state checks, `maxPrice` check (`sdk/src/client.ts:purchase`), MCP tool inputs.
- **Not T3:** USDC per-transaction spending limits. T3 meters T3 credits only. Add a T3 Terminal `SpendPolicy` (max per deal, daily cap, approval threshold) in SDK/MCP; optional `auto_execute/escalate/deny` style rules if T3 mandates are confirmed.

## 7. Confidential verification flow (target)

1. Buyer creates deal with `specHash`; response committed as `responseHash`.
2. Evidence is stored sealed in the T3 tenant map; hashes stay on-chain.
3. Buyer disputes; CRE triggers.
4. CRE calls the T3 Terminal backend (`T3_TERMINAL_VERIFIER_BACKEND=t3`) with `paymentId`, `expectedSpecHash`, `expectedResponseHash`.
5. Backend invokes the T3 verification contract with the verifier agent credential. T3 checks delegation, runs WASM in TDX, reads sealed evidence, compares hashes, returns verdict.
6. Backend returns `{ deliveredOk, specHash, responseHash, reasonCode, t3ActivityRef }` to the attester/CRE adapter. Failure or hash mismatch returns an error; **no silent heuristic fallback** when T3 is selected.
7. CRE builds the same report shape `(id, deliveredOk, attestation)` where `attestation` includes or hashes the T3 receipt fields. CRE submits via forwarder. `Verifier` and `T3TerminalEscrow` are unchanged.
8. Audit record stored with T3 activity log reference; metrics store records credit delta.

## 8. Escrow settlement flow

Unchanged state machine: `None -> Held -> Released | Refunded | Disputed -> Released | Refunded`.
- `open` (buyer-signed EIP-3009, deal id binds all terms, `nonce == id`).
- `markDelivered` (seller only, while `Held`).
- `release` (anyone after deadline; buyer anytime before deadline).
- `dispute` (buyer only, before deadline, while `Held`).
- `resolve` (verifier only, while `Disputed`).
T3 never calls `resolve` and never holds funds.

## 9. Failure and fallback paths

| Failure | Current behavior | Proposed behavior |
|---|---|---|
| Attester unavailable | CRE `onDisputed` throws; deal stays `Disputed` indefinitely | Same fail-closed; add alert + optional retry; do not auto-refund |
| Evidence hash mismatch | Attester returns 422; deal stays `Disputed` | Same; surface explicit reason |
| Confidential AI unavailable | Falls back to heuristic unless `CONFIDENTIAL_AI_FALLBACK=0` | With T3 backend enabled: no fallback; explicit failure and status |
| T3 unavailable/denied | N/A | Fail-closed in T3 mode; operator can switch to `local` backend only by explicit config change |
| CRE workflow not deployed | Deal stays `Disputed` (documented in `LIVE_DEMO.md`) | Same; dispute timeout/escape is a design question, not changed in this audit |
| Visitor wallet absent | N/A | Backend-managed T3 agent DID; if org credits are zero, preset shows clear blocked state, no fake success |
| No CRE replacement proof | CRE is the only settlement path | Keep CRE; T3 only replaces the confidential evidence/verdict computation host |
