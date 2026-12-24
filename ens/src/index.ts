import {
  encodeFunctionData,
  namehash,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient
} from "viem";

export const t3TerminalTextKeys = [
  "t3-terminal.score",
  "t3-terminal.disputes.won",
  "t3-terminal.disputes.lost",
  "t3-terminal.volume",
  "agent.x402",
  "agent.principal"
] as const;

export type T3TerminalTextKey = (typeof t3TerminalTextKeys)[number];

export const publicResolverAbi = parseAbi([
  "function text(bytes32 node,string key) view returns (string)",
  "function setText(bytes32 node,string key,string value)",
  "function multicall(bytes[] data) returns (bytes[] results)"
]);

export const nameWrapperAbi = parseAbi([
  "function setSubnodeRecord(bytes32 parentNode,string label,address owner,address resolver,uint64 ttl,uint32 fuses,uint64 expiry)",
  "function setRecord(bytes32 node,address owner,address resolver,uint64 ttl)",
  "function isWrapped(bytes32 node) view returns (bool)"
]);

export type ReputationTextInput = {
  score: number;
  won: number;
  lost: number;
  volume: bigint;
  x402Endpoint: string;
  principal: string;
};

export type SubnameParts = {
  name: string;
  label: string;
  parentName: string;
};

export function buildReputationTextRecords(input: ReputationTextInput): Record<T3TerminalTextKey, string> {
  return {
    "t3-terminal.score": String(input.score),
    "t3-terminal.disputes.won": String(input.won),
    "t3-terminal.disputes.lost": String(input.lost),
    "t3-terminal.volume": input.volume.toString(),
    "agent.x402": input.x402Endpoint,
    "agent.principal": input.principal
  };
}

export function splitSubname(name: string): SubnameParts {
  const normalized = name.trim();
  const [label, ...parentParts] = normalized.split(".");
  if (!label || parentParts.length < 2 || parentParts.some((part) => part.length === 0)) {
    throw new Error(`expected a full ENS subname: ${name}`);
  }

  return {
    name: normalized,
    label,
    parentName: parentParts.join(".")
  };
}

export function buildRegisterSubnameCall(input: {
  nameWrapper: Address;
  name: string;
  owner: Address;
  resolver: Address;
  ttl?: bigint;
  fuses?: number;
  expiry: bigint;
}) {
  const { label, parentName } = splitSubname(input.name);
  return {
    to: input.nameWrapper,
    data: encodeFunctionData({
      abi: nameWrapperAbi,
      functionName: "setSubnodeRecord",
      args: [
        namehash(parentName),
        label,
        input.owner,
        input.resolver,
        input.ttl ?? 0n,
        input.fuses ?? 0,
        input.expiry
      ]
    })
  };
}

export function buildSetTextCalls(
  resolver: Address,
  name: string,
  records: Record<T3TerminalTextKey, string>
) {
  const node = namehash(name);
  return t3TerminalTextKeys.map((key) => ({
    to: resolver,
    data: encodeFunctionData({
      abi: publicResolverAbi,
      functionName: "setText",
      args: [node, key, records[key]]
    })
  }));
}

export async function readT3TerminalTextRecords(
  client: PublicClient,
  resolver: Address,
  name: string
): Promise<Record<T3TerminalTextKey, string>> {
  const node = namehash(name);
  const entries = await Promise.all(
    t3TerminalTextKeys.map(async (key) => {
      const value = await client.readContract({
        address: resolver,
        abi: publicResolverAbi,
        functionName: "text",
        args: [node, key]
      });
      return [key, value] as const;
    })
  );

  return Object.fromEntries(entries) as Record<T3TerminalTextKey, string>;
}

export async function writeT3TerminalTextRecords(
  wallet: WalletClient,
  resolver: Address,
  name: string,
  records: Record<T3TerminalTextKey, string>
) {
  const node = namehash(name);
  const calls = t3TerminalTextKeys.map((key) =>
    encodeFunctionData({
      abi: publicResolverAbi,
      functionName: "setText",
      args: [node, key, records[key]]
    })
  );
  return wallet.writeContract({
    address: resolver,
    abi: publicResolverAbi,
    functionName: "multicall",
    chain: wallet.chain ?? null,
    account: wallet.account ?? null,
    args: [calls]
  });
}

export async function issueTrustedSubname(input: {
  wallet: WalletClient;
  nameWrapper: Address;
  parentName: string;
  label: string;
  owner: Address;
  resolver: Address;
  expiry: bigint;
}) {
  return registerWrappedSubname({
    wallet: input.wallet,
    nameWrapper: input.nameWrapper,
    name: `${input.label}.${input.parentName}`,
    owner: input.owner,
    resolver: input.resolver,
    expiry: input.expiry
  });
}

export async function registerWrappedSubname(input: {
  wallet: WalletClient;
  nameWrapper: Address;
  name: string;
  owner: Address;
  resolver: Address;
  ttl?: bigint;
  fuses?: number;
  expiry: bigint;
}) {
  const { label, parentName } = splitSubname(input.name);
  return input.wallet.writeContract({
    address: input.nameWrapper,
    abi: nameWrapperAbi,
    functionName: "setSubnodeRecord",
    chain: input.wallet.chain ?? null,
    account: input.wallet.account ?? null,
    args: [
      namehash(parentName),
      label,
      input.owner,
      input.resolver,
      input.ttl ?? 0n,
      input.fuses ?? 0,
      input.expiry
    ]
  });
}

export async function isWrappedName(client: PublicClient, nameWrapper: Address, name: string) {
  return client.readContract({
    address: nameWrapper,
    abi: nameWrapperAbi,
    functionName: "isWrapped",
    args: [namehash(name)]
  });
}

export function buildRevokeTrustedSubnameCall(input: {
  nameWrapper: Address;
  parentName: string;
  label: string;
}) {
  return {
    to: input.nameWrapper,
    data: encodeFunctionData({
      abi: nameWrapperAbi,
      functionName: "setRecord",
      args: [namehash(`${input.label}.${input.parentName}`), zeroAddress(), zeroAddress(), 0n]
    })
  };
}

export function trustedBadgeName(label: string, parentName: string): string {
  return `trusted.${label}.${parentName}`;
}

function zeroAddress(): Address {
  return "0x0000000000000000000000000000000000000000";
}
