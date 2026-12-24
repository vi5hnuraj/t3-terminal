import {
  buildReputationTextRecords,
  buildRevokeTrustedSubnameCall,
  isWrappedName,
  issueTrustedSubname,
  writeT3TerminalTextRecords
} from "@t3-terminal/ens";
import { feedbackHash, giveDisputeFeedback } from "@t3-terminal/erc8004";
import {
  ARC_RPC_URL,
  arcTestnet,
  createArcClient,
  createEnsChain,
  createEnsClient,
  readReputation,
  reputationAbi
} from "@t3-terminal/sdk";
import { createWalletClient, http, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadDotEnvIntoProcess } from "./env.js";
import {
  resolveMirrorAgent,
  resolvePrincipalRecordReference,
  resolveSellerX402Endpoint
} from "./mirrorConfig.js";

loadDotEnvIntoProcess();

const env = process.env;
const arcRpcUrl = env.ARC_RPC_URL ?? ARC_RPC_URL;
const ensRpcUrl = env.ENS_RPC_URL || arcRpcUrl;
const reputationAddress = readAddress("REPUTATION_ADDRESS");
const resolverAddress = optionalAddress("ENS_PUBLIC_RESOLVER_ADDRESS");
const nameWrapperAddress = optionalAddress("ENS_NAME_WRAPPER_ADDRESS");
const erc8004Reputation = optionalAddress("ERC8004_REPUTATION_REGISTRY");
const agentName = env.ENS_AGENT_NAME;
const principalName = env.ENS_PRINCIPAL_NAME;
const agentId = env.ERC8004_AGENT_ID ? BigInt(env.ERC8004_AGENT_ID) : undefined;
const badgeThreshold = Number(env.ENS_TRUST_BADGE_THRESHOLD ?? 450);
const mirrorKey = env.MIRROR_PRIVATE_KEY || env.SELLER_PRIVATE_KEY;
const mirrorAgent = resolveMirrorAgent(env);
const sellerX402Endpoint = resolveSellerX402Endpoint(env);

if (!mirrorKey) throw new Error("MIRROR_PRIVATE_KEY or SELLER_PRIVATE_KEY required");

const account = privateKeyToAccount(mirrorKey as Hex);
const publicClient = createArcClient(arcRpcUrl);
const arcWallet = createWalletClient({
  account,
  chain: arcTestnet,
  transport: http(arcRpcUrl)
});
const ensNetwork = {
  rpcUrl: ensRpcUrl,
  chainId: env.ENS_CHAIN_ID || env.ARC_CHAIN_ID,
  chainName: env.ENS_CHAIN_NAME
};
const ensClient = createEnsClient(ensNetwork);
const ensWallet = createWalletClient({
  account,
  chain: createEnsChain(ensNetwork),
  transport: http(ensRpcUrl)
});

console.error(`watching reputation ${reputationAddress} for ${mirrorAgent}`);
await syncRecords(mirrorAgent);
console.error(`initial mirror complete for ${mirrorAgent}`);

publicClient.watchContractEvent({
  address: reputationAddress,
  abi: reputationAbi,
  eventName: "Recorded",
  onLogs: (logs) => {
    for (const log of logs) {
      const args = log.args as {
        agent?: Address;
        principalId?: Hex;
        won?: boolean;
        amount?: bigint;
      };
      if (
        args.agent?.toLowerCase() === mirrorAgent.toLowerCase() &&
        typeof args.won === "boolean" &&
        args.amount !== undefined
      ) {
        void mirror(args.agent, args.won, args.amount).catch((error) => console.error(error));
      }
    }
  }
});

async function mirror(agent: Address, won: boolean, amount: bigint) {
  const rep = await syncRecords(agent);

  if (won && agentName && resolverAddress && nameWrapperAddress && rep.score >= badgeThreshold) {
    await issueTrustedSubname({
      wallet: ensWallet,
      nameWrapper: nameWrapperAddress,
      parentName: agentName,
      label: "trusted",
      owner: ensWallet.account.address,
      resolver: resolverAddress,
      expiry: badgeExpiry()
    });
  }

  if (
    !won &&
    agentName &&
    nameWrapperAddress &&
    (await isWrappedName(
      ensClient as unknown as PublicClient,
      nameWrapperAddress,
      `trusted.${agentName}`
    ))
  ) {
    const revoke = buildRevokeTrustedSubnameCall({
      nameWrapper: nameWrapperAddress,
      parentName: agentName,
      label: "trusted"
    });
    await ensWallet.sendTransaction({
      to: revoke.to,
      data: revoke.data,
      chain: ensWallet.chain ?? null,
      account: ensWallet.account
    });
  }

  if (erc8004Reputation && agentId !== undefined) {
    await giveDisputeFeedback(arcWallet, erc8004Reputation, {
      agentId,
      deliveredOk: won,
      endpoint: sellerX402Endpoint,
      feedbackHash: feedbackHash({
        agent,
        won,
        amount: amount.toString(),
        score: rep.score
      })
    });
  }

  console.error(`mirrored ${agent}: won=${won}`);
}

async function syncRecords(agent: Address) {
  const rep = await readReputation(publicClient as unknown as PublicClient, reputationAddress, agent);

  if (resolverAddress && agentName && rep.agent) {
    const hash = await writeT3TerminalTextRecords(
      ensWallet,
      resolverAddress,
      agentName,
      buildReputationTextRecords({
        score: rep.score,
        won: rep.agent.won,
        lost: rep.agent.lost,
        volume: rep.agent.volume,
        x402Endpoint: sellerX402Endpoint,
        principal: resolvePrincipalRecordReference(env, optionalBytes32(rep.principalId))
      })
    );
    await ensClient.waitForTransactionReceipt({ hash });
  }

  if (resolverAddress && principalName && rep.principal && rep.principalId) {
    const hash = await writeT3TerminalTextRecords(
      ensWallet,
      resolverAddress,
      principalName,
      buildReputationTextRecords({
        score: rep.score,
        won: rep.principal.won,
        lost: rep.principal.lost,
        volume: rep.principal.volume,
        x402Endpoint: "",
        principal: rep.principalId
      })
    );
    await ensClient.waitForTransactionReceipt({ hash });
  }

  return rep;
}

function readAddress(key: string): Address {
  const value = env[key];
  if (!value || !/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`${key} required`);
  return value as Address;
}

function optionalAddress(key: string): Address | undefined {
  const value = env[key];
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`${key} invalid`);
  return value as Address;
}

function optionalBytes32(value?: string): Hex | undefined {
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{64}$/.test(value)) throw new Error("principal id invalid");
  return value as Hex;
}

function badgeExpiry(): bigint {
  if (env.ENS_TRUST_BADGE_EXPIRY) return BigInt(env.ENS_TRUST_BADGE_EXPIRY);
  return BigInt(Math.floor(Date.now() / 1000) + 31_536_000);
}
