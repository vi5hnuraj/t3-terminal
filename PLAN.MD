
main

# Build: T3 Terminal — agentic payment escrow + AI-adjudicated dispute resolution

## Context and goal
Building from scratch for ETHGlobal New York 2026. T3 Terminal is a settlement layer for AI-agent payments — "chargebacks and fraud protection for the machine economy." Agents pay over x402, but funds route into an on-chain escrow with a dispute window instead of paying the seller directly. If a delivery fails the spec the buyer stated, the buyer disputes, a Chainlink Confidential AI Attester (TEE-based, verifiable) rules, and the escrow releases or claws the money back. Reputation accrues to two tiers: the disposable agent and the persistent principal behind it. Agents drive the entire flow agentically through a T3 Terminal MCP server plus a set of Skills.

The win condition (what "done" means): two agents transact over x402 via the MCP server; the happy path auto-releases to the seller; a bad delivery triggers the buyer agent to dispute; the Confidential AI Attester rules non-delivery; the escrow claws funds back; and reputation updates for BOTH the agent and its persistent principal, reflected live in ENS. Everything must run on testnet and be demoable end-to-end.

## Scope decision: principal verification
The default end-to-end path uses sponsor-wallet signatures to bind agents to a
persistent principal. This keeps principal reputation and inheritance without
making World ID setup a launch blocker. World ID remains an optional stronger
verifier for unique-human proof and can replace the wallet verifier through the
same `IPrincipalVerifier` interface. Wallet sponsorship proves control and
persistence, not unique personhood.

## Working rules for you (read first)
- VERIFY all external specifics from official docs before coding — do not hardcode from memory, these change frequently. Confirm: Arc testnet RPC + chain ID, USDC/EURC token addresses on Arc, and the exact package names/versions for the x402 SDK, the MCP TypeScript SDK, World ID / IDKit / AgentKit, ENS tooling, the Chainlink CRE SDK + CLI, and ERC-8004 contracts. Reference docs:
  - Arc/Circle: https://docs.arc.io , https://developers.circle.com (USDC/EURC addresses, Gateway), https://agents.circle.com
  - x402: https://x402.org , https://docs.x402.org
  - Chainlink CRE: https://docs.chain.link/cre , confidential capability: https://docs.chain.link/cre/capabilities/confidential-http-ts , templates: https://github.com/smartcontractkit/cre-templates
  - ENS: https://docs.ens.domains , https://docs.ens.domains/building-with-ai , ENSIP-25 and ENSIP-26, CLI: https://github.com/gskril/ens-cli
  - World ID: https://docs.world.org/world-id , AgentKit: https://docs.world.org/agents/agent-kit
  - ERC-8004: https://github.com/erc-8004/erc-8004-contracts , https://eips.ethereum.org/EIPS/eip-8004
  - MCP: https://modelcontextprotocol.io (TypeScript SDK)
- Build in dependency-risk order (see Build order). Get the happy path working before any polish.
- The Confidential AI Attester call is the riskiest dependency — wire and prove it FIRST after the happy path, not last. Use the CRE "submit a simulated workflow, we deploy it live" path; just make the simulation pass.
- Commit frequently with real, incremental history. ETHGlobal rejects single-commit, final-day repos.
- Ship a README another dev can run from zero, a .env.example.
- Build for real: the escrow contract, the x402 wrap, the MCP server, the Skills, the two-tier reputation, the ENS read/write, and ONE genuine attester call. Keep deliberately thin: the agents (simple MCP clients), the dispute evidence (a promised-spec JSON vs a response JSON), and reputation mirroring (on-chain counters → ENS text records; no fancy CCIP-Read gateway).
- Testnet only. Never commit secrets.

## Repo structure
````
/contracts        Foundry: T3TerminalEscrow.sol, Reputation.sol, Verifier.sol; tests; deploy scripts
/x402-mw          t3Terminal402 middleware + x402 v2 settlement hook (TS)
/sdk              buyer-side helpers: discover/purchase/inspect/dispute/release/getReputation
/mcp              T3 Terminal MCP server (tools, resources, prompts) wrapping /sdk
/skills           paying-safely/, disputing-fairly/, building-trust/  (SKILL.md each)
/cre              dispute workflow + Confidential AI Attester call + Verifier consumer wiring
/ens              subname registrar, text-record writer, trust-badge issuer
/erc8004          registration + reputation registry integration
/agents           buyer.ts, seller.ts (demo)
/web              Vite + React + Tailwind dashboard (wire to chain state + MCP feed)
````

## Stack
Contracts: Foundry, Solidity ^0.8.24, deployed + verified on Arc testnet. Everything else TypeScript with viem. Seller service: Hono. MCP server: official MCP TypeScript SDK. Identity: sponsor-wallet signatures by default with optional World ID unique-personhood verification; ENS via viem for names/records (+ Name Wrapper for subnames); ERC-8004 registries for standard agent identity/reputation. Dispute adjudication: Chainlink CRE calling the Confidential AI Attester sandbox.

## Component specs

### 1. Smart contracts
Start from this interface (it encodes the key decisions: EIP-3009 funds the escrow in one call; resolve() is gated to the CRE consumer; a dispute is "won" by the buyer ONLY if the attester confirms bad delivery; reputation is two-tier with principal inheritance; there is no admin drain path).

````solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC3009 {
    function receiveWithAuthorization(
        address from, address to, uint256 value,
        uint256 validAfter, uint256 validBefore, bytes32 nonce,
        uint8 v, bytes32 r, bytes32 s
    ) external;
}

interface IReputation {
    function record(address agent, bool won, uint128 amount) external;
    function startingTrust(address agent) external view returns (uint256);
}

contract T3TerminalEscrow {
    enum Status { None, Held, Released, Refunded, Disputed }
    struct Deal {
        address buyer; address seller;
        uint128 amount; uint64 deadline;
        bytes32 specHash; bytes32 responseHash;
        Status status;
    }
    IERC3009 public immutable token;     // USDC/EURC on Arc
    address  public immutable verifier;  // Chainlink CRE consumer; only caller of resolve()
    IReputation public immutable rep;
    mapping(bytes32 => Deal) public deals;

    event Opened(bytes32 indexed id, address buyer, address seller, uint256 amount, bytes32 specHash);
    event Delivered(bytes32 indexed id, bytes32 responseHash);
    event Released(bytes32 indexed id);
    event Disputed(bytes32 indexed id);
    event Resolved(bytes32 indexed id, bool deliveredOk);
    error BadState(); error NotBuyer(); error NotSeller(); error NotVerifier();
    error WindowOpen(); error WindowClosed();

    constructor(IERC3009 _t, address _v, IReputation _r){ token=_t; verifier=_v; rep=_r; }

    function open(bytes32 id, address seller, uint128 amount, uint64 window, bytes32 specHash,
        address buyer, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        if (deals[id].status != Status.None) revert BadState();
        token.receiveWithAuthorization(buyer, address(this), amount, validAfter, validBefore, nonce, v, r, s);
        deals[id] = Deal(buyer, seller, amount, uint64(block.timestamp)+window, specHash, bytes32(0), Status.Held);
        emit Opened(id, buyer, seller, amount, specHash);
    }
    function markDelivered(bytes32 id, bytes32 responseHash) external {
        Deal storage d = deals[id];
        if (msg.sender != d.seller) revert NotSeller();
        if (d.status != Status.Held) revert BadState();
        d.responseHash = responseHash; emit Delivered(id, responseHash);
    }
    function release(bytes32 id) external {
        Deal storage d = deals[id];
        if (d.status != Status.Held) revert BadState();
        if (block.timestamp < d.deadline) revert WindowOpen();
        d.status = Status.Released; _payout(d.seller, d.amount);
        rep.record(d.seller, true, d.amount); rep.record(d.buyer, true, d.amount);
        emit Released(id);
    }
    function dispute(bytes32 id) external {
        Deal storage d = deals[id];
        if (msg.sender != d.buyer) revert NotBuyer();
        if (d.status != Status.Held) revert BadState();
        if (block.timestamp >= d.deadline) revert WindowClosed();
        d.status = Status.Disputed; emit Disputed(id);
    }
    function resolve(bytes32 id, bool deliveredOk) external {
        if (msg.sender != verifier) revert NotVerifier();
        Deal storage d = deals[id];
        if (d.status != Status.Disputed) revert BadState();
        if (deliveredOk) { d.status = Status.Released; _payout(d.seller, d.amount); }
        else             { d.status = Status.Refunded; _payout(d.buyer,  d.amount); }
        rep.record(d.seller, deliveredOk,  d.amount);   // seller wins only if it delivered properly
        rep.record(d.buyer, !deliveredOk,  d.amount);   // buyer wins only if the dispute was upheld
        emit Resolved(id, deliveredOk);
    }
    function _payout(address to, uint256 amount) internal { /* IERC20(address(token)).transfer(to, amount) */ }
}
````

`Reputation.sol` — two-tier:
````solidity
struct Rep { uint64 won; uint64 lost; uint128 volume; }
mapping(address => bytes32) public principalOf;     // agent => persistent principal id
mapping(address => Rep) public agentRep;
mapping(bytes32 => Rep) public principalRep;

function registerAgent(address agent, bytes32 principalId, bytes calldata principalProof) external {
    // verify a sponsor-wallet signature or optional World ID proof binds the principal, then:
    principalOf[agent] = principalId;
}
function record(address agent, bool won, uint128 amount) external onlyEscrow {
    Rep storage a = agentRep[agent]; Rep storage h = principalRep[principalOf[agent]];
    if (won){ a.won++; h.won++; } else { a.lost++; h.lost++; }
    a.volume += amount; h.volume += amount;
}
function startingTrust(address agent) public view returns (uint256) {
    return _scoreFrom(principalRep[principalOf[agent]]); // anon principal => low; persistent principal => higher
}
````

`Verifier.sol` — the CRE consumer that the escrow trusts as `verifier`; it receives the DON-signed report from the dispute workflow, verifies the TEE attestation, and calls `escrow.resolve(id, deliveredOk)`.

Foundry tests required: happy path (open → markDelivered → release); dispute upheld → t3-terminal to buyer + seller loss; dispute rejected → release to seller + buyer loss; two-tier reputation math; principal inheritance via startingTrust; assert there is no path that lets any non-verifier move held funds and no admin drain.

### 2. x402 middleware (t3Terminal402)
Seller-side middleware that (a) responds to unpaid requests with an HTTP 402 offer advertising the escrow (payTo = escrow address, the specHash derived from the request, and the dispute window), (b) uses an x402 v2 settlement lifecycle hook to route the buyer's signed EIP-3009 authorization into `escrow.open(...)` instead of a direct transfer, and (c) after the handler responds, calls `markDelivered(paymentId, keccak256(responseBody))`. The spec the buyer states at purchase IS the specHash — that's what it can later be judged against.

### 3. Buyer SDK
`discover(query, minReputation?)`, `purchase(endpoint, spec, maxPrice, window?)` (runs the x402 handshake, funds escrow), `inspectDelivery(paymentId)` → `{ responseHash, response, specDiff }`, `dispute(paymentId, reason)`, `release(paymentId)`, `getStatus(paymentId)`, `getReputation(subject)`.

### 4. T3 Terminal MCP server
A standalone MCP server (this is OUR server, not a connector) that exposes the SDK so any MCP client (Claude or another agent) drives the full flow agentically.
Tools (JSON Schemas, with descriptions that steer good behavior):
- `t3-terminal_discover(query, minReputation?)` → ranked `{ endpoint, price, sellerAgent, reputation, trustBadge }`.
- `t3-terminal_purchase(endpoint, spec, maxPrice, window?)` → `{ paymentId, status }`.
- `t3-terminal_inspect_delivery(paymentId)` → `{ responseHash, response, specDiff }`.
- `t3-terminal_dispute(paymentId, reason, evidenceUri?)` — description must warn that a Confidential AI Attester adjudicates, losing a dispute is recorded against the agent AND its principal, and acceptable-but-imperfect work must not be disputed.
- `t3-terminal_release(paymentId)` — early release as a good-faith, reputation-building signal.
- `t3-terminal_get_status(paymentId)`, `t3-terminal_get_reputation(subject)` (subject = agent address, ENS name, or principal), `t3-terminal_register_agent(principalProof)` (binds the agent to its persistent principal).
Resources (subscribable): `t3-terminal://deal/{paymentId}`, `t3-terminal://reputation/{subject}`, `t3-terminal://disputes/open`.
Prompt: `evaluate-delivery(spec, response)` → consistent meets/doesn't-meet verdict + a draftable dispute reason.

### 5. Skills (/skills)
Write three drop-in SKILL.md files that ship alongside the MCP server so an agent self-polices:
- `paying-safely`: state an explicit spec, check counterparty reputation/trust badge before paying, size the window to the delivery type.
- `disputing-fairly`: use after every purchase; classify the delivery honestly; dispute only clear spec violations; explain that the attester rules and losses hit the principal, so frivolous disputes are costly. (Use this content as the basis; expand the others in the same spirit.)
````
---
name: disputing-fairly
description: Use after any t3-terminal_purchase to decide whether a delivered
  response justifies a dispute. Triggers whenever a paid result may not meet
  the spec you set.
---
# Deciding whether to refute
1. Call t3-terminal_inspect_delivery(paymentId) and read specDiff.
2. Classify honestly: non-delivery / wrong artifact / empty / unusable => dispute;
   slightly worse than hoped but usable and on-spec => do NOT dispute, release.
3. If justified, t3-terminal_dispute(paymentId, reason) citing the violated spec clause.
# Why fairness is in your interest
A Confidential AI attester adjudicates every dispute. If it rules the delivery
acceptable, you LOSE, and the loss is recorded against this agent AND your
principal, lowering the trust and credit of every agent they run. Dispute only
what you would defend out loud.
````
- `building-trust`: release early when satisfied; reputation compounds to the principal.

### 6. CRE workflow + Confidential AI Attester
A CRE workflow that triggers on the `Disputed` event, fetches the specHash and responseHash preimages from a store, runs a confidential inference in the Attester (TEE) comparing promised spec vs delivered response to decide `deliveredOk`, and whose on-chain consumer (`Verifier.sol`) calls `escrow.resolve(id, deliveredOk)`. Use the simulate-then-deploy path; make the simulation pass and document the live-deploy step.

### 7. ENS layer
Register agent and principal subnames under a parent (e.g. `agents.t3-terminal.eth`). On every `record`, mirror counters into the agent's/principal's ENS text records — keys: `t3-terminal.score`, `t3-terminal.disputes.won`, `t3-terminal.disputes.lost`, `t3-terminal.volume`, `agent.x402`, `agent.principal`. Issue a revocable `trusted.<name>` subname via the Name Wrapper when score crosses a threshold; burn it on a lost dispute. The buyer agent reads a counterparty's ENS reputation LIVE before transacting (this is the "no hardcoded values" requirement — make it real).

### 8. ERC-8004
Register agents in the ERC-8004 Identity Registry and link each agent to its persistent sponsor; write dispute outcomes to the Reputation Registry so the data is standard and externally indexable. Build T3 Terminal's reputation ON ERC-8004 rather than a bespoke schema where practical.

### 9. Demo agents
`buyer.ts`: an MCP client that discovers a seller, buys data with an explicit spec, inspects the delivery, disputes when it's bad and releases when it's good — using the Skills, no human in the loop. `seller.ts`: a data API behind t3Terminal402 with a toggle to return good or bad data for the two demo scenarios.

### 10. Web UI (/web)
Scaffold Vite + React + Tailwind and implement the dashboard described in the separate design (two-pane live demo: Buyer agent | Seller agent, center escrow lane, MCP tool-call feed, state pipeline Held → Delivered → Disputed → Resolved, and the coral t3-terminal / teal release end states). Wire it to on-chain state (viem reads + event subscriptions) and the MCP activity feed. Stub data first, then connect.

## Build order (dependency-risk first; no hour clock)
1. Scaffold: Foundry + TS workspaces; deploy stub T3TerminalEscrow + Reputation to Arc testnet; obtain test USDC; two funded agent keys; .env.example.
2. Happy path: implement open() via receiveWithAuthorization, markDelivered, release; prove with a script that USDC moves buyer → escrow → seller.
3. RISKY DEPENDENCY NEXT: dispute() → CRE workflow → Confidential AI Attester sandbox → Verifier → resolve(); get ONE real dispute resolving end to end before any UI work.
4. x402 wrap + the two demo agents transacting through it.
5. MCP server + the three Skills; make buyer.ts drive the whole flow agentically via MCP.
6. Two-tier reputation + wallet principal registration + ERC-8004 + ENS records + trust-badge subname (read-before-deal live). Add World ID only if time and integration access permit.
7. Web dashboard, polish, 3-min demo video, X post tagging Circle/Arc, Chainlink, ENS, World.

## Demo the code must support
Scenario A (honest): buyer discovers data-oracle.eth, checks its ENS reputation, buys with a spec, inspects, releases early; both scores tick up. Scenario B (bad): seller returns junk; buyer's disputing-fairly skill fires; it disputes; the attester rules deliveredOk=false; escrow claws USDC back to the buyer; the seller's agent AND persistent principal lose reputation and the trusted.*.eth badge is revoked — all driven by the agent through MCP, no human touching the dispute.

## Deliverables checklist
Contracts deployed + verified on Arc testnet; Foundry tests passing; runnable MCP server; three SKILL.md files present; working t3Terminal402 wrap; live ENS reads/writes + trust badge; ERC-8004 registration; buyer.ts + seller.ts demos; /web dashboard wired to chain + MCP; README + .env.example; clean incremental git history.
