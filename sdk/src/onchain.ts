import { createPublicClient, http, type Address, type Chain, type Hex, type PublicClient } from "viem";
import { t3TerminalEscrowAbi, reputationAbi } from "./abi.js";
import { ARC_RPC_URL, arcTestnet } from "./config.js";
import type { DealSnapshot, DealStatus, RepCounters, ReputationSnapshot } from "./types.js";

const statusNames = ["none", "held", "released", "refunded", "disputed"] as const;

export type EnsNetworkOptions = {
  rpcUrl?: string;
  chainId?: string | number;
  chainName?: string;
};

export function createArcClient(rpcUrl = ARC_RPC_URL) {
  return createPublicClient({
    chain: arcTestnet,
    transport: http(rpcUrl)
  });
}

export function createEnsChain(options: EnsNetworkOptions = {}): Chain {
  const rpcUrl = options.rpcUrl ?? ARC_RPC_URL;
  const id = readChainId(options.chainId ?? arcTestnet.id);
  return {
    ...arcTestnet,
    id,
    name: options.chainName?.trim() || (id === arcTestnet.id ? arcTestnet.name : "ENS Network"),
    rpcUrls: {
      default: { http: [rpcUrl] }
    }
  } as Chain;
}

export function createEnsClient(options: EnsNetworkOptions = {}) {
  const rpcUrl = options.rpcUrl ?? ARC_RPC_URL;
  return createPublicClient({
    chain: createEnsChain({ ...options, rpcUrl }),
    transport: http(rpcUrl)
  });
}

function readChainId(value: string | number): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error("ENS_CHAIN_ID invalid");
  return id;
}

export async function readDeal(
  client: PublicClient,
  escrow: Address,
  paymentId: Hex,
  endpoint = ""
): Promise<DealSnapshot> {
  const [buyer, seller, amount, deadline, specHash, responseHash, status] = await client.readContract({
    address: escrow,
    abi: t3TerminalEscrowAbi,
    functionName: "deals",
    args: [paymentId]
  });

  return {
    paymentId,
    endpoint,
    spec: { hash: specHash },
    specHash,
    responseHash: responseHash === zeroBytes32() ? undefined : responseHash,
    buyerAgent: buyer,
    sellerAgent: seller,
    amount,
    deadline: Number(deadline),
    status: statusNames[Number(status)] ?? "none"
  };
}

export async function readReputation(
  client: PublicClient,
  reputation: Address,
  subject: Address
): Promise<ReputationSnapshot> {
  const [agent, principalId, score] = await Promise.all([
    client.readContract({
      address: reputation,
      abi: reputationAbi,
      functionName: "agentRep",
      args: [subject]
    }),
    client.readContract({
      address: reputation,
      abi: reputationAbi,
      functionName: "principalOf",
      args: [subject]
    }),
    client.readContract({
      address: reputation,
      abi: reputationAbi,
      functionName: "startingTrust",
      args: [subject]
    })
  ]);

  const principal =
    principalId === zeroBytes32()
      ? undefined
      : await client.readContract({
          address: reputation,
          abi: reputationAbi,
          functionName: "principalRep",
          args: [principalId]
        });

  return {
    subject,
    score: Number(score),
    agent: toCounters(agent),
    principal: principal ? toCounters(principal) : undefined,
    principalId: principalId === zeroBytes32() ? undefined : principalId
  };
}

function toCounters(value: readonly [bigint, bigint, bigint]): RepCounters {
  return {
    won: Number(value[0]),
    lost: Number(value[1]),
    volume: value[2]
  };
}

function zeroBytes32(): Hex {
  return "0x0000000000000000000000000000000000000000000000000000000000000000";
}

export type ChainDealStatus = DealStatus;
