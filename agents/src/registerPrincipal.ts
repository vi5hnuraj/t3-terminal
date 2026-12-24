import {
  ARC_CHAIN_ID,
  ARC_RPC_URL,
  arcTestnet,
  createArcClient,
  reputationAbi,
  signWalletPrincipalProof
} from "@t3-terminal/sdk";
import { createWalletClient, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const kind = process.argv[2] === "buyer" ? "buyer" : "seller";
const agentKey = readPrivateKey(kind === "buyer" ? "BUYER_PRIVATE_KEY" : "SELLER_PRIVATE_KEY");
const sponsorKey = optionalPrivateKey("PRINCIPAL_SPONSOR_PRIVATE_KEY") ?? agentKey;
const reputation = readAddress("REPUTATION_ADDRESS");
const rpcUrl = process.env.ARC_RPC_URL ?? ARC_RPC_URL;
const chainId = Number(process.env.ARC_CHAIN_ID ?? ARC_CHAIN_ID);
const agent = privateKeyToAccount(agentKey);
const sponsor = privateKeyToAccount(sponsorKey);
const agentWallet = createWalletClient({ account: agent, chain: arcTestnet, transport: http(rpcUrl) });
const sponsorWallet = createWalletClient({
  account: sponsor,
  chain: arcTestnet,
  transport: http(rpcUrl)
});
const publicClient = createArcClient(rpcUrl);
const registration = await signWalletPrincipalProof({
  wallet: sponsorWallet,
  chainId,
  reputation,
  agent: agent.address
});
const txHash = await agentWallet.writeContract({
  address: reputation,
  abi: reputationAbi,
  functionName: "registerAgent",
  chain: agentWallet.chain,
  account: agent,
  args: [agent.address, registration.principalId, registration.principalProof]
});
await publicClient.waitForTransactionReceipt({ hash: txHash });

console.log(
  JSON.stringify(
    {
      kind,
      agent: agent.address,
      sponsor: sponsor.address,
      principalId: registration.principalId,
      reputation,
      txHash
    },
    null,
    2
  )
);

function readAddress(key: string): Address {
  const value = process.env[key];
  if (!value || !/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`${key} required`);
  return value as Address;
}

function readPrivateKey(key: string): Hex {
  const value = optionalPrivateKey(key);
  if (!value) throw new Error(`${key} required`);
  return value;
}

function optionalPrivateKey(key: string): Hex | undefined {
  const value = process.env[key];
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error(`${key} invalid`);
  return value as Hex;
}
