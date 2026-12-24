import {
  ARC_RPC_URL,
  ARC_WS_URL,
  arcTestnet,
  t3TerminalEscrowAbi,
  readDeal,
  readReputation,
  type DealStatus
} from "@t3-terminal/sdk";
import {
  createPublicClient,
  fallback,
  http,
  webSocket,
  type Address,
  type Hex,
  type PublicClient
} from "viem";

export type DashboardEnv = Record<string, string | undefined>;

export type DashboardChainConfig = {
  rpcUrl: string;
  wsUrl?: string;
  escrow: Address;
  reputation?: Address;
};

export type DashboardChainUpdate = {
  event: string;
  paymentId: Hex;
  status: DealStatus;
  responseHash?: Hex;
  deliveredOk?: boolean;
  buyerScore?: number;
  sellerScore?: number;
  principalScore?: number;
  buyerVolume?: string;
  sellerVolume?: string;
};

export function loadDashboardChainConfig(env: DashboardEnv): DashboardChainConfig | undefined {
  const escrow = optionalAddress(env.VITE_T3_TERMINAL_ESCROW_ADDRESS, "VITE_T3_TERMINAL_ESCROW_ADDRESS");
  if (!escrow) return undefined;
  const rpcUrl = validateUrl(
    env.VITE_ARC_RPC_URL ?? ARC_RPC_URL,
    ["http:", "https:"],
    "VITE_ARC_RPC_URL"
  );

  return {
    rpcUrl,
    wsUrl: env.VITE_ARC_WS_URL
      ? validateUrl(env.VITE_ARC_WS_URL, ["ws:", "wss:"], "VITE_ARC_WS_URL")
      : rpcUrl === ARC_RPC_URL
        ? ARC_WS_URL
        : undefined,
    escrow,
    reputation: optionalAddress(env.VITE_REPUTATION_ADDRESS, "VITE_REPUTATION_ADDRESS")
  };
}

export function watchDashboardChain(
  env: DashboardEnv,
  onUpdate: (update: DashboardChainUpdate) => void,
  onError: (error: Error) => void
): (() => void) | undefined {
  let config: DashboardChainConfig | undefined;
  try {
    config = loadDashboardChainConfig(env);
  } catch (error) {
    onError(toError(error));
    return undefined;
  }
  if (!config) return undefined;

  const client = createPublicClient({
    chain: arcTestnet,
    transport: config.wsUrl
      ? fallback([webSocket(config.wsUrl), http(config.rpcUrl)])
      : http(config.rpcUrl)
  }) as unknown as PublicClient;

  return client.watchContractEvent({
    address: config.escrow,
    abi: t3TerminalEscrowAbi,
    onLogs: (logs) => {
      for (const log of logs) {
        const args = log.args as { id?: Hex; deliveredOk?: boolean };
        if (!args.id) continue;
        void readDashboardChainUpdate(client, config, log.eventName, args.id, args.deliveredOk).then(
          onUpdate,
          (error) => onError(toError(error))
        );
      }
    },
    onError: (error) => onError(toError(error))
  });
}

async function readDashboardChainUpdate(
  client: PublicClient,
  config: DashboardChainConfig,
  event: string,
  paymentId: Hex,
  deliveredOk?: boolean
): Promise<DashboardChainUpdate> {
  const deal = await readDeal(client, config.escrow, paymentId);
  const [buyer, seller] = config.reputation
    ? await Promise.all([
        readReputation(client, config.reputation, deal.buyerAgent),
        readReputation(client, config.reputation, deal.sellerAgent)
      ])
    : [];

  return {
    event,
    paymentId,
    status: deal.status,
    responseHash: deal.responseHash,
    deliveredOk,
    buyerScore: buyer?.score,
    sellerScore: seller?.score,
    principalScore: seller?.score,
    buyerVolume: buyer?.principal?.volume.toString(),
    sellerVolume: seller?.principal?.volume.toString()
  };
}

function optionalAddress(value: string | undefined, key: string): Address | undefined {
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`${key} invalid`);
  return value as Address;
}

function validateUrl(value: string, protocols: string[], key: string): string {
  const url = new URL(value);
  if (!protocols.includes(url.protocol)) throw new Error(`${key} invalid`);
  return value;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
