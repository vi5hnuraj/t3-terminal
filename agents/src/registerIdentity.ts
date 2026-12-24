import {
  agentRegistryId,
  buildAgentCard,
  dataUriFromAgentCard,
  identityRegistryAbi,
  registerAgent,
  setAgentMetadata
} from "@t3-terminal/erc8004";
import { ARC_CHAIN_ID, ARC_RPC_URL, arcTestnet, createArcClient } from "@t3-terminal/sdk";
import { createWalletClient, http, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { resolveSellerX402Endpoint } from "./mirrorConfig.js";

const privateKey = process.env.ERC8004_PRIVATE_KEY || process.env.SELLER_PRIVATE_KEY;
if (!privateKey) throw new Error("ERC8004_PRIVATE_KEY or SELLER_PRIVATE_KEY required");

const identityRegistry = readAddress("ERC8004_IDENTITY_REGISTRY");
const rpcUrl = process.env.ARC_RPC_URL ?? ARC_RPC_URL;
const account = privateKeyToAccount(privateKey as Hex);
const wallet = createWalletClient({
  account,
  chain: arcTestnet,
  transport: http(rpcUrl)
});
const publicClient = createArcClient(rpcUrl);
const endpoint = resolveSellerX402Endpoint(process.env);
if (!endpoint) throw new Error("SELLER_X402_ENDPOINT or SELLER_BASE_URL required");

const ensName = process.env.ENS_AGENT_NAME;
const card = buildAgentCard({
  name: ensName ?? "T3 Terminal seller agent",
  description: "Seller agent protected by T3 Terminal escrow and dispute resolution.",
  image: process.env.ERC8004_AGENT_IMAGE ?? "",
  services: [
    { name: "x402", endpoint },
    ...(ensName ? [{ name: "ENS", endpoint: `ens://${ensName}` }] : [])
  ],
  agentRegistry: agentRegistryId(Number(process.env.ARC_CHAIN_ID ?? ARC_CHAIN_ID), identityRegistry)
});
const registerHash = await registerAgent(wallet, identityRegistry, dataUriFromAgentCard(card));
const registerReceipt = await publicClient.waitForTransactionReceipt({ hash: registerHash });
const registered = parseEventLogs({
  abi: identityRegistryAbi,
  eventName: "Registered",
  logs: registerReceipt.logs,
  strict: true
})[0];
if (!registered) throw new Error("ERC-8004 registration event missing");

const agentId = registered.args.agentId;
const principalId = optionalBytes32(process.env.ERC8004_PRINCIPAL_ID);
let metadataHash: Hex | undefined;
if (principalId) {
  const hash = await setAgentMetadata(
    wallet,
    identityRegistry,
    agentId,
    "t3-terminal.principal",
    principalId
  );
  metadataHash = hash;
  await publicClient.waitForTransactionReceipt({ hash });
}

console.log(
  JSON.stringify(
    {
      agentId: agentId.toString(),
      owner: account.address,
      identityRegistry,
      agentRegistry: agentRegistryId(arcTestnet.id, identityRegistry),
      endpoint,
      ensName,
      principalId,
      registerHash,
      metadataHash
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

function optionalBytes32(value: string | undefined): Hex | undefined {
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error("ERC8004_PRINCIPAL_ID invalid");
  return value as Hex;
}
