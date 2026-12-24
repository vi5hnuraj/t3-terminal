import {
  encodeFunctionData,
  keccak256,
  parseAbi,
  toBytes,
  type Address,
  type Hex,
  type WalletClient
} from "viem";

export const ERC8004_SEPOLIA_IDENTITY_REGISTRY =
  "0x8004A818BFB912233c491871b3d84c89A494BD9e" as Address;
export const ERC8004_SEPOLIA_REPUTATION_REGISTRY =
  "0x8004B663056A597Dffe9eCcC1965A193B7388713" as Address;

export const identityRegistryAbi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function register() returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId,string newURI)",
  "function setMetadata(uint256 agentId,string metadataKey,bytes metadataValue)",
  "function getMetadata(uint256 agentId,string metadataKey) view returns (bytes)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId,string agentURI,address indexed owner)"
]);

export const reputationRegistryAbi = parseAbi([
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
  "function getSummary(uint256 agentId,address[] clientAddresses,string tag1,string tag2) view returns (uint64 count,int128 summaryValue,uint8 summaryValueDecimals)",
  "function readFeedback(uint256 agentId,address clientAddress,uint64 feedbackIndex) view returns (int128 value,uint8 valueDecimals,string tag1,string tag2,bool isRevoked)",
  "event NewFeedback(uint256 indexed agentId,address indexed clientAddress,uint64 feedbackIndex,int128 value,uint8 valueDecimals,string indexed indexedTag1,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)"
]);

export type AgentCard = {
  type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
  name: string;
  description: string;
  image: string;
  services: { name: string; endpoint: string; version?: string }[];
  x402Support: boolean;
  active: boolean;
  registrations: { agentId?: number; agentRegistry: string }[];
  supportedTrust: string[];
};

export function agentRegistryId(chainId: number | bigint, identityRegistry: Address): string {
  return `eip155:${chainId.toString()}:${identityRegistry}`;
}

export function buildAgentCard(input: {
  name: string;
  description: string;
  image: string;
  services: AgentCard["services"];
  agentRegistry: string;
  agentId?: number;
}): AgentCard {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: input.name,
    description: input.description,
    image: input.image,
    services: input.services,
    x402Support: true,
    active: true,
    registrations: [{ agentId: input.agentId, agentRegistry: input.agentRegistry }],
    supportedTrust: ["reputation", "tee-attestation"]
  };
}

export function dataUriFromAgentCard(card: AgentCard): string {
  const json = JSON.stringify(card);
  return `data:application/json;base64,${Buffer.from(json).toString("base64")}`;
}

export async function registerAgent(
  wallet: WalletClient,
  identityRegistry: Address,
  agentURI: string
) {
  return wallet.writeContract({
    address: identityRegistry,
    abi: identityRegistryAbi,
    functionName: "register",
    chain: wallet.chain ?? null,
    account: wallet.account ?? null,
    args: [agentURI]
  });
}

export function buildRegistrationCall(identityRegistry: Address, agentURI: string) {
  return {
    to: identityRegistry,
    data: encodeFunctionData({
      abi: identityRegistryAbi,
      functionName: "register",
      args: [agentURI]
    })
  };
}

export async function setAgentMetadata(
  wallet: WalletClient,
  identityRegistry: Address,
  agentId: bigint,
  key: string,
  value: Hex
) {
  return wallet.writeContract({
    address: identityRegistry,
    abi: identityRegistryAbi,
    functionName: "setMetadata",
    chain: wallet.chain ?? null,
    account: wallet.account ?? null,
    args: [agentId, key, value]
  });
}

export function buildSetAgentMetadataCall(
  identityRegistry: Address,
  agentId: bigint,
  key: string,
  value: Hex
) {
  return {
    to: identityRegistry,
    data: encodeFunctionData({
      abi: identityRegistryAbi,
      functionName: "setMetadata",
      args: [agentId, key, value]
    })
  };
}

export async function giveDisputeFeedback(
  wallet: WalletClient,
  reputationRegistry: Address,
  input: DisputeFeedbackInput
) {
  const feedback = buildDisputeFeedback(input);
  return wallet.writeContract({
    address: reputationRegistry,
    abi: reputationRegistryAbi,
    functionName: "giveFeedback",
    chain: wallet.chain ?? null,
    account: wallet.account ?? null,
    args: [
      input.agentId,
      feedback.value,
      feedback.valueDecimals,
      feedback.tag1,
      feedback.tag2,
      feedback.endpoint,
      feedback.feedbackURI,
      feedback.feedbackHash
    ]
  });
}

export type DisputeFeedbackInput = {
  agentId: bigint;
  deliveredOk: boolean;
  endpoint: string;
  feedbackURI?: string;
  feedbackHash?: Hex;
};

export function buildDisputeFeedback(input: DisputeFeedbackInput) {
  return {
    value: input.deliveredOk ? 100n : -100n,
    valueDecimals: 0,
    tag1: "t3-terminal.dispute",
    tag2: input.deliveredOk ? "seller-won" : "buyer-won",
    endpoint: input.endpoint,
    feedbackURI: input.feedbackURI ?? "",
    feedbackHash: input.feedbackHash ?? zeroBytes32()
  };
}

export function feedbackHash(value: unknown): Hex {
  return keccak256(toBytes(JSON.stringify(value)));
}

function zeroBytes32(): Hex {
  return "0x0000000000000000000000000000000000000000000000000000000000000000";
}
