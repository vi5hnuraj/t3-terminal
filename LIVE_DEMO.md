# Live Demo Runbook

This runbook assumes the testnet setup has already been completed and `.env`
contains the live Arc, ENS, ERC-8004, seller, buyer, CRE, and dashboard values.
Use [LIVE_SETUP.md](./LIVE_SETUP.md) only when rebuilding the environment from
scratch.

## What The Demo Shows

- A buyer agent uses the T3 Terminal MCP server tools.
- One seller service returns good data.
- One seller service returns bad data.
- The agent opens x402-backed escrow payments on Arc testnet.
- The agent releases escrow for good delivery.
- The agent files a dispute for bad delivery.
- CRE/attester resolution refunds the buyer when the bad delivery is confirmed.
- Reputation is mirrored to ENS text records.
- The dashboard shows tool calls, escrow state, hashes, reputation, and live Arc events.

## 1. Enter The Dev Shell

Use the Nix flake so the correct Node, pnpm, Foundry, and CRE tooling are on
`PATH`.

```bash
nix develop
set -a
source .env
set +a
```

For one-shot commands, use this form instead:

```bash
nix develop --command zsh -lc 'set -a; source .env; set +a; <command>'
```

## 2. Check Readiness

```bash
pnpm live:check
```

Expected result:

```text
Summary: ... 0 missing, 0 invalid, ... manual checks.
```

Manual checks are reminders. Missing or invalid checks should be fixed before
running the live demo.

## 3. Start The Dashboard

Terminal 1:

```bash
pnpm demo:web-api
```

Terminal 2:

```bash
pnpm dev:web
```

Open the Vite URL, usually:

```text
http://localhost:5173
```

The dashboard reads these Vite variables from `.env`:

```bash
VITE_ARC_RPC_URL
VITE_ARC_WS_URL
VITE_T3_TERMINAL_ESCROW_ADDRESS
VITE_REPUTATION_ADDRESS
```

With those set, the dashboard subscribes to Arc escrow events and refreshes deal
and reputation state in real time.

## 4. Run The Full Two-Service Agent Demo

Terminal 3:

```bash
pnpm demo:live:agent
```

This starts:

- good seller: `http://127.0.0.1:4021/data`
- bad seller: `http://127.0.0.1:4022/data`
- CRE evidence/attester service
- reputation/ENS mirror
- MCP buyer agent

The agent first buys from the good service and releases escrow. Then it buys
from the bad service, inspects the response, and files a dispute automatically.

The bad path reaches `disputed` immediately after the agent files the dispute.
It reaches `refunded` only after the live CRE/attester path submits the final
verdict on chain.

After the scripted agent run finishes, this command keeps the seller, attester,
and mirror services running so the dashboard stays live for judging. Press
Ctrl-C when you are done. To restore the old exit-after-run behavior:

```bash
T3_TERMINAL_LIVE_KEEP_SERVICES_ALIVE=0 pnpm demo:live:agent
```

## 5. Run Single Scenarios

Honest path only:

```bash
pnpm demo:live:honest
```

Bad path only:

```bash
pnpm demo:live:bad
```

The bad path requires the CRE workflow to be deployed and active. If CRE deploy
access is still pending, the agent can file the dispute but the deal may remain
`disputed` instead of reaching `refunded`.

## 6. Run From Claude Code Or Codex

Build the MCP server:

```bash
pnpm --filter @t3-terminal/mcp build
```

Use this stdio command for the MCP server:

```bash
nix develop /home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal --command zsh -lc 'cd /home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal && set -a; source .env; set +a; node mcp/dist/server.js'
```

Claude Code example:

```bash
claude mcp add-json t3-terminal '{
  "type": "stdio",
  "command": "nix",
  "args": [
    "develop",
    "/home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal",
    "--command",
    "zsh",
    "-lc",
    "cd /home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal && set -a; source .env; set +a; node mcp/dist/server.js"
  ]
}'
```

Codex config example:

```toml
[mcp.servers.t3-terminal]
command = "nix"
args = [
  "develop",
  "/home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal",
  "--command",
  "zsh",
  "-lc",
  "cd /home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal && set -a; source .env; set +a; node mcp/dist/server.js"
]
```

Prompt the agent:

```text
Use the t3-terminal MCP tools. Buy from the good service at
http://127.0.0.1:4021/data and release escrow if it meets spec. Then buy from
the bad service at http://127.0.0.1:4022/data, inspect delivery, and file a
dispute/refund if it fails the spec.
```

## 7. Useful Verification Commands

Read ENS mirrored records:

```bash
pnpm --filter @t3-terminal/agents exec tsx <<'TS'
import { createPublicClient, http, namehash, parseAbi } from "viem";

const rpcUrl = process.env.ENS_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const chain = {
  id: Number(process.env.ENS_CHAIN_ID || 11155111),
  name: process.env.ENS_CHAIN_NAME || "Sepolia",
  nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } }
};
const client = createPublicClient({ chain, transport: http(rpcUrl) });
const resolver = process.env.ENS_PUBLIC_RESOLVER_ADDRESS;
const abi = parseAbi(["function text(bytes32 node,string key) view returns (string)"]);

for (const name of [process.env.ENS_AGENT_NAME, process.env.ENS_PRINCIPAL_NAME].filter(Boolean)) {
  const node = namehash(name);
  const entries = await Promise.all(
    ["t3-terminal.score", "t3-terminal.disputes.won", "t3-terminal.disputes.lost", "t3-terminal.volume", "agent.principal"]
      .map(async (key) => [key, await client.readContract({ address: resolver, abi, functionName: "text", args: [node, key] })])
  );
  console.log(name, Object.fromEntries(entries));
}
TS
```

Keep the mirror running by itself:

```bash
pnpm --filter @t3-terminal/agents mirror
```

Start only the good seller:

```bash
SELLER_PORT=4021 SELLER_MODE=good pnpm demo:seller
```

Start only the bad seller:

```bash
SELLER_PORT=4022 SELLER_MODE=bad pnpm demo:seller
```

## Troubleshooting

`pnpm: command not found`

Run inside `nix develop`, or use `nix develop --command ...`.

Dashboard says demo API unavailable

Start `pnpm demo:web-api`.

Dashboard does not show live chain updates

Confirm these variables exist in `.env`:

```bash
VITE_ARC_RPC_URL
VITE_ARC_WS_URL
VITE_T3_TERMINAL_ESCROW_ADDRESS
VITE_REPUTATION_ADDRESS
```

Bad path stays `disputed`

The buyer agent did its job. Final refund requires the deployed CRE workflow to
submit its verdict on chain. Check CRE deploy/access status and the evidence
attester URL.

ENS records do not update

Run the mirror directly and watch stderr:

```bash
pnpm --filter @t3-terminal/agents mirror
```

The current Sepolia ENS setup uses ENS v2:

```bash
ENS_V2_REGISTRY_ADDRESS=0xDEDB92913A25abE1f7BCDD85D8A344a43B398B67
ENS_V2_SUBREGISTRY_ADDRESS=0x88781F312308bBE3A2B3e57A0699f08eDAb4aA7D
ENS_PUBLIC_RESOLVER_ADDRESS=0x216FD8046B40e4D92A70a8412267391dCD456d31
```
