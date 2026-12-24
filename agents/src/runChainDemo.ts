import {
  arcTestnet,
  createArcClient,
  readDeal,
  readReputation,
  verifierAbi,
  type DealStatus
} from "@t3-terminal/sdk";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createWalletClient,
  encodeAbiParameters,
  encodePacked,
  http,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { runBuyer, type BuyerMode } from "./buyer.js";
import { startLocalDemoServices, type LocalDemoServices } from "./localServices.js";
import { repoRoot, start, stop } from "./proc.js";

const mode: BuyerMode = process.argv[2] === "bad" ? "bad" : "honest";
const rpcPort = process.env.T3_TERMINAL_CHAIN_DEMO_RPC_PORT ?? "8547";
const sellerPort = process.env.T3_TERMINAL_CHAIN_DEMO_SELLER_PORT ?? "4121";
const attesterPort = process.env.T3_TERMINAL_CHAIN_DEMO_ATTESTER_PORT ?? "8887";
const rpcUrl = `http://127.0.0.1:${rpcPort}`;
const sellerBaseUrl = `http://127.0.0.1:${sellerPort}`;
const attesterBaseUrl = `http://127.0.0.1:${attesterPort}`;
const mnemonic = "test test test test test test test test test test test junk";
const deployerKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const buyerKey = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const sellerKey = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const reporterKey = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const amount = 25_000_000n;
const tokenAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const reportParameters = parseAbiParameters("bytes32 id, bool deliveredOk, bytes attestation");
const anvil = start("anvil", [
  "--host",
  "127.0.0.1",
  "--port",
  rpcPort,
  "--chain-id",
  String(arcTestnet.id),
  "--mnemonic",
  mnemonic,
  "--silent"
]);
let services: LocalDemoServices | undefined;

try {
  await waitForRpc();
  await deploy();
  const addresses = await deployedAddresses();
  configureEnvironment(addresses);
  services = await startLocalDemoServices();

  const run = await runBuyer(mode);
  const paymentId = run.purchase.paymentId as Hex;
  const verdict = await services.evaluate(paymentId);
  const publicClient = createArcClient(rpcUrl) as unknown as PublicClient;

  if (mode === "bad") {
    await waitForStatus(publicClient, addresses.escrow, paymentId, "disputed");
    assertEqual(
      await balanceOf(publicClient, addresses.token, addresses.escrow),
      amount,
      "escrow held balance"
    );
    await submitReport(addresses.verifier, paymentId, verdict.deliveredOk, verdict.attestation);
  }

  const expectedStatus: DealStatus = mode === "bad" ? "refunded" : "released";
  const deal = await waitForStatus(publicClient, addresses.escrow, paymentId, expectedStatus);
  const sellerRep = await readReputation(publicClient, addresses.reputation, addresses.seller);
  const buyerRep = await readReputation(publicClient, addresses.reputation, addresses.buyer);
  const balances = {
    buyer: await balanceOf(publicClient, addresses.token, addresses.buyer),
    seller: await balanceOf(publicClient, addresses.token, addresses.seller),
    escrow: await balanceOf(publicClient, addresses.token, addresses.escrow)
  };

  assertEqual(deal.specHash, verdict.specHash, "spec hash");
  assertEqual(deal.responseHash, verdict.responseHash, "response hash");
  assertEqual(balances.escrow, 0n, "settled escrow balance");
  assertEqual(balances.buyer, mode === "bad" ? 2_000_000_000n : 1_975_000_000n, "buyer balance");
  assertEqual(balances.seller, mode === "bad" ? 0n : amount, "seller balance");
  assertEqual(sellerRep.agent?.won ?? 0, mode === "bad" ? 0 : 1, "seller wins");
  assertEqual(sellerRep.agent?.lost ?? 0, mode === "bad" ? 1 : 0, "seller losses");
  assertEqual(buyerRep.agent?.won ?? 0, 1, "buyer wins");
  assertEqual(sellerRep.principal?.won ?? 0, mode === "bad" ? 0 : 1, "principal wins");
  assertEqual(sellerRep.principal?.lost ?? 0, mode === "bad" ? 1 : 0, "principal losses");
  assertEqual(buyerRep.principal?.won ?? 0, 1, "buyer principal wins");

  console.log(
    JSON.stringify(
      {
        mode,
        paymentId,
        status: deal.status,
        balances,
        sellerReputation: sellerRep,
        buyerReputation: buyerRep,
        attester: verdict,
        contracts: addresses
      },
      bigintReplacer,
      2
    )
  );
} finally {
  await services?.stop();
  await stop(anvil);
}

type DeploymentAddresses = {
  token: Address;
  escrow: Address;
  reputation: Address;
  verifier: Address;
  buyer: Address;
  seller: Address;
};

async function deploy() {
  await run("forge", [
    "script",
    "contracts/script/LocalNetwork.s.sol:LocalNetwork",
    "--rpc-url",
    rpcUrl,
    "--broadcast",
    "--slow"
  ], {
    LOCAL_DEPLOYER_PRIVATE_KEY: deployerKey,
    LOCAL_BUYER_PRIVATE_KEY: buyerKey,
    LOCAL_SELLER_PRIVATE_KEY: sellerKey,
    LOCAL_REPORTER_PRIVATE_KEY: reporterKey
  });
}

async function deployedAddresses(): Promise<DeploymentAddresses> {
  const artifact = JSON.parse(
    await readFile(
      resolve(repoRoot, `broadcast/LocalNetwork.s.sol/${arcTestnet.id}/run-latest.json`),
      "utf8"
    )
  ) as {
    transactions: {
      transactionType: string;
      contractName?: string;
      contractAddress?: string;
    }[];
  };
  const contract = (name: string) => {
    const address = artifact.transactions.find(
      (transaction) =>
        transaction.transactionType === "CREATE" && transaction.contractName === name
    )?.contractAddress;
    if (!address) throw new Error(`missing deployed ${name}`);
    return address as Address;
  };

  return {
    token: contract("MockUSDC"),
    escrow: contract("T3TerminalEscrow"),
    reputation: contract("Reputation"),
    verifier: contract("Verifier"),
    buyer: privateKeyToAccount(buyerKey).address,
    seller: privateKeyToAccount(sellerKey).address
  };
}

function configureEnvironment(addresses: DeploymentAddresses) {
  Object.assign(process.env, {
    ARC_RPC_URL: rpcUrl,
    ARC_CHAIN_ID: String(arcTestnet.id),
    ARC_USDC_ADDRESS: addresses.token,
    ARC_USDC_TOKEN_NAME: "Mock USDC",
    ARC_USDC_TOKEN_VERSION: "1",
    BUYER_PRIVATE_KEY: buyerKey,
    BUYER_AGENT_ADDRESS: addresses.buyer,
    SELLER_PRIVATE_KEY: sellerKey,
    SELLER_AGENT_ADDRESS: addresses.seller,
    SELLER_BASE_URL: sellerBaseUrl,
    T3_TERMINAL_ESCROW_ADDRESS: addresses.escrow,
    REPUTATION_ADDRESS: addresses.reputation,
    VERIFIER_ADDRESS: addresses.verifier,
    T3_TERMINAL_EVIDENCE_BASE_URL: attesterBaseUrl,
    T3_TERMINAL_ATTESTER_PORT: attesterPort,
    ENS_PUBLIC_RESOLVER_ADDRESS: "",
    ENS_AGENT_NAME: ""
  });
}

async function submitReport(
  verifier: Address,
  paymentId: Hex,
  deliveredOk: boolean,
  attestation: Hex
) {
  const wallet = createWalletClient({
    account: privateKeyToAccount(reporterKey),
    chain: arcTestnet,
    transport: http(rpcUrl)
  });
  const hash = await wallet.writeContract({
    address: verifier,
    abi: verifierAbi,
    functionName: "onReport",
    args: [
      encodePacked(
        ["bytes32", "bytes10", "address"],
        [
          keccak256(toBytes("local-workflow")),
          "0x636c61776261636b0000",
          wallet.account.address
        ]
      ),
      encodeAbiParameters(reportParameters, [paymentId, deliveredOk, attestation])
    ]
  });
  await createArcClient(rpcUrl).waitForTransactionReceipt({ hash });
}

async function waitForStatus(
  client: PublicClient,
  escrow: Address,
  paymentId: Hex,
  expected: DealStatus
) {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const deal = await readDeal(client, escrow, paymentId);
    if (deal.status === expected) return deal;
    await sleep(100);
  }
  throw new Error(`deal ${paymentId} did not reach ${expected}`);
}

async function balanceOf(client: PublicClient, token: Address, subject: Address) {
  return client.readContract({
    address: token,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [subject]
  });
}

async function waitForRpc() {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] })
      });
      if (response.ok) return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`anvil did not become ready: ${rpcUrl}`);
}

async function run(command: string, args: string[], env: Record<string, string>) {
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: "inherit"
  });
  const [code] = (await once(child, "exit")) as [number | null];
  if (code !== 0) throw new Error(`${command} exited ${code}`);
}

function assertEqual(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function bigintReplacer(_: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}
