# Beginner Live Testnet Setup

This guide prepares T3 Terminal for its full live testnet demo. It assumes no
previous crypto experience.

World ID is optional and is not part of these steps.

## Safety Rules

- Use only newly created test wallets. Never use a wallet that holds real funds.
- Never send anyone a private key, seed phrase, password, recovery code, or API key.
- A wallet address beginning with `0x` is public and safe to share.
- A private key is secret. Anyone who has it controls the wallet.
- Testnet USDC and Sepolia ETH have no real monetary value.
- Keep `.env` local. It is ignored by Git and must never be committed.

## What You Are Creating

You need two test-only wallets:

| Wallet | Purpose |
| --- | --- |
| Buyer | Pays 1 test USDC through T3 Terminal |
| Operator | Seller, contract deployer, ENS operator, and ERC-8004 owner |

The operator wallet is intentionally reused for several testnet roles to keep
the setup small. This would not be appropriate for production.

## Step 1: Verify the Project Locally

Open a terminal in the T3 Terminal repository:

```bash
cd /home/hydra/Code/Hackathon/ETHGlobal2026/T3 Terminal
nix develop
pnpm install
pnpm test
pnpm demo:chain:honest
pnpm demo:chain:bad
```

Expected results:

- Tests finish with no failures.
- The honest demo ends with `"status": "released"`.
- The bad demo ends with `"status": "refunded"`.

These demos use a local blockchain and require no wallets or testnet tokens.

## Step 2: Create the Private Environment File

From inside `nix develop`:

```bash
umask 077
cp .env.example .env
chmod 600 .env
git check-ignore .env
```

The last command must print `.env`. That confirms Git will not commit it.

## Step 3: Create Two Test Wallets

Run:

```bash
cast wallet new -n 2
```

The command prints two wallet addresses and two private keys. Decide which is
the buyer and which is the operator.

Open `.env` in your editor and set:

```dotenv
BUYER_PRIVATE_KEY=<buyer private key>
SELLER_PRIVATE_KEY=<operator private key>
DEPLOYER_PRIVATE_KEY=<same operator private key>
```

Leave these blank for now:

```dotenv
PRINCIPAL_SPONSOR_PRIVATE_KEY=
PRINCIPAL_VERIFIER_ADDRESS=
CRE_WORKFLOW_OWNER_ADDRESS=
```

Leaving the principal values blank uses wallet-based principal identity and
keeps World ID disabled.

Load `.env` into the current terminal:

```bash
set -a
source .env
set +a
```

Print the public addresses:

```bash
BUYER_ADDRESS=$(cast wallet address --private-key "$BUYER_PRIVATE_KEY")
OPERATOR_ADDRESS=$(cast wallet address --private-key "$SELLER_PRIVATE_KEY")
printf 'Buyer:    %s\nOperator: %s\n' "$BUYER_ADDRESS" "$OPERATOR_ADDRESS"
```

The two addresses must be different. Addresses are safe to share. Private keys
are not.

## Step 4: Fund Both Wallets on Arc Testnet

Open the [Circle Faucet](https://faucet.circle.com/).

For both the buyer and operator addresses:

1. Select **Arc Testnet**.
2. Select **USDC**.
3. Enter the public wallet address.
4. Request funds.

The faucet currently provides 20 test USDC per address every two hours.
T3 Terminal's template seller price is 1 test USDC, so one request per wallet is
enough. Arc uses USDC for gas as well as payments.

Check the balances:

```bash
cast balance "$BUYER_ADDRESS" --ether --rpc-url "$ARC_RPC_URL"
cast balance "$OPERATOR_ADDRESS" --ether --rpc-url "$ARC_RPC_URL"
cast call "$ARC_USDC_ADDRESS" 'balanceOf(address)(uint256)' "$BUYER_ADDRESS" --rpc-url "$ARC_RPC_URL"
cast call "$ARC_USDC_ADDRESS" 'balanceOf(address)(uint256)' "$OPERATOR_ADDRESS" --rpc-url "$ARC_RPC_URL"
```

The `balanceOf` result uses six decimal places. For example, `20000000` means
20 USDC.

## Step 5: Create and Authorize a Chainlink CRE Account

CRE is the service that runs the dispute workflow and sends its verdict to the
Arc contract. Live workflow deployment currently requires Chainlink approval.

1. Open [Chainlink CRE](https://app.chain.link/cre/discover).
2. Create an account and organization.
3. Enable two-factor authentication.
4. Store the recovery code somewhere private.

Then run:

```bash
cre login
cre whoami
cre account access
cre registry list
```

If deploy access is not enabled, answer **Yes** when `cre account access` asks
whether to request it. Suggested description:

> T3 Terminal is an ETHGlobal agent-payment escrow on Arc Testnet. A CRE workflow
> listens for disputes, calls a confidential delivery attester, and submits the
> verdict to the escrow verifier.

Deployment cannot proceed until `cre whoami` reports:

```text
Deploy Access: Enabled
```

This repository uses Chainlink's private registry. Do not buy mainnet ETH or
link a workflow key. The workflow owner is the CRE organization owner address,
which the CLI derives from the logged-in organization.

## Step 6: Create the Public Attester URL

CRE must reach the evidence and attester service over public HTTPS.

Generate a test-only API key:

```bash
openssl rand -hex 32
```

Put the result in `.env`:

```dotenv
T3_TERMINAL_ATTESTER_API_KEY=<generated value>
```

Reload the environment:

```bash
set -a
source .env
set +a
```

Start the attester in terminal 1:

```bash
pnpm demo:attester
```

Start a temporary public HTTPS tunnel in terminal 2:

```bash
nix develop
cloudflared tunnel --url http://localhost:8787
```

Cloudflare prints a URL similar to:

```text
https://random-words.trycloudflare.com
```

Set that URL in `.env`:

```dotenv
T3_TERMINAL_EVIDENCE_BASE_URL=https://random-words.trycloudflare.com
```

Keep both terminals running. The temporary URL changes whenever the tunnel is
restarted. The URL is safe to share; the attester API key is not.

## Step 7: Prepare ENS on Sepolia

ENS stores the public reputation records. This project uses Sepolia, an
Ethereum testnet, for ENS.

The operator wallet needs a small amount of Sepolia test ETH for ENS
transactions. Open the [Chainlink Sepolia Faucet](https://faucets.chain.link/sepolia),
select native ETH, and enter the operator public address. Never pay for testnet
ETH.

The ENS manager needs a browser wallet. Import only the test-only operator key
into a browser wallet. Never import a production wallet or a wallet containing
real funds.

1. Open the [ENS Sepolia Manager](https://sepolia.app.ens.domains/).
2. Connect the operator wallet on Sepolia.
3. Register an available name, such as `your-t3-terminal-name.eth`.
4. Open the name's **More** tab and wrap the name if the manager offers
   **Wrap Name**. The parent must be wrapped before the script can create
   subnames.

Update `.env`, replacing every `replace-me.eth` value:

```dotenv
ENS_PARENT_NAME=your-t3-terminal-name.eth
ENS_AGENT_NAME=data-oracle.your-t3-terminal-name.eth
ENS_PRINCIPAL_NAME=operator.your-t3-terminal-name.eth
```

The Sepolia RPC, Name Wrapper, and Public Resolver addresses are already
provided in `.env.example`.

Do not run `pnpm ens:register` yet. It is run after the Arc contracts exist.

## Step 8: Check What Is Still Missing

Reload `.env` and run the readiness checker:

```bash
set -a
source .env
set +a
pnpm live:check
```

At this point, missing deployed contract addresses, ERC-8004 IDs, CRE config,
and dashboard addresses are expected. World ID must not appear as required.

## Step 9: Provide the Safe Handoff Information

Provide these non-secret values:

- Buyer public address
- Operator public address
- Confirmation that both Arc balances are funded
- Output from `cre whoami`
- Output from `cre account access`
- Output from `cre registry list`
- Chosen ENS parent name
- Confirmation that the ENS parent is owned and wrapped
- Public `trycloudflare.com` URL
- Output from `pnpm live:check`

Do not provide:

- Any private key
- The attester API key
- Chainlink password, 2FA code, recovery code, or session files
- Browser-wallet seed phrase

After the handoff, the remaining automated sequence is:

1. Configure the CRE workflow owner and registry.
2. Deploy T3 Terminal contracts to Arc Testnet.
3. Register buyer and seller wallet principals.
4. Register the seller in ERC-8004.
5. Create ENS subnames and start reputation mirroring.
6. Configure, simulate, and deploy the CRE workflow.
7. Run the honest and bad live testnet scenarios.

The final live commands are:

```bash
pnpm demo:live:honest
pnpm demo:live:bad
```

If ENS is unavailable, run the Arc-only honest path without the reputation
mirror:

```bash
T3_TERMINAL_LIVE_SKIP_MIRROR=1 pnpm demo:live:honest
```

Before deploying CRE, simulate the workflow against a real Arc dispute event:

```bash
pnpm cre:compile
cre workflow simulate cre \
  -T staging-settings \
  --config config.json \
  --wasm dist/workflow.wasm \
  --evm-tx-hash <dispute transaction hash> \
  --evm-event-index 0 \
  --trigger-index 0 \
  --non-interactive
```

After Chainlink enables deploy access, upload the private-registry secret and
deploy:

```bash
cre secrets create cre/secrets.yaml \
  -T production-settings \
  --secrets-auth=browser \
  --yes

cre workflow deploy cre \
  -T production-settings \
  --config config.json \
  --wasm dist/workflow.wasm \
  --yes
```

Private-registry secret upload uses browser authorization and does not require
`CRE_ETH_PRIVATE_KEY`. Both secret upload and workflow deployment remain
unavailable until Chainlink approves the organization's deploy-access request.

## Common Errors

`insufficient funds`

The transaction-signing wallet is not funded on the network being used. Arc
needs Arc Testnet USDC; ENS needs Sepolia test ETH.

`NotOwner` or an ENS subname transaction failure

The operator wallet does not own the configured parent name, or the parent name
is not wrapped.

`you are not logged in`

Run `cre login`.

`Deploy Access: Not enabled`

Run `cre account access`, submit the request, and wait for Chainlink approval.

`live:check` reports deployed addresses missing

Expected before contract deployment. Do not invent addresses.

## Official References

- [Arc contract addresses and faucet](https://docs.arc.io/arc/references/contract-addresses)
- [Circle testnet faucet](https://faucet.circle.com/)
- [Chainlink Sepolia faucet](https://faucets.chain.link/sepolia)
- [Chainlink CRE account setup](https://docs.chain.link/cre/account)
- [Chainlink CRE deploy access](https://docs.chain.link/cre/account/deploy-access)
- [Chainlink CRE forwarder directory](https://docs.chain.link/cre/guides/workflow/using-evm-client/forwarder-directory-ts)
- [ENS Sepolia deployments](https://docs.ens.domains/learn/deployments/)
- [ENS wrapped subnames](https://docs.ens.domains/wrapper/creating-subname-registrar)
