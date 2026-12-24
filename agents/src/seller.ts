import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { ARC_USDC_ADDRESS, arcTestnet, createArcClient } from "@t3-terminal/sdk";
import { t3Terminal402, createEscrowDeliveryHook, createEscrowSettlementHook } from "@t3-terminal/x402-mw";
import { createWalletClient, http, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { badSellerResponse } from "./badSeller.js";
import { loadDotEnvIntoProcess } from "./env.js";
import { goodSellerResponse } from "./goodSeller.js";

loadDotEnvIntoProcess();

const app = new Hono();
const port = Number(process.env.SELLER_PORT ?? 4021);
const price = parseUnits(process.env.SELLER_PRICE_USDC ?? "25", 6);
const windowSeconds = 3_600;
const sellerAccount = process.env.SELLER_PRIVATE_KEY
  ? privateKeyToAccount(process.env.SELLER_PRIVATE_KEY as Hex)
  : undefined;
const seller = readAddress(
  process.env.SELLER_AGENT_ADDRESS,
  sellerAccount?.address ?? "0x00000000000000000000000000000000000A11CE"
);
const escrow = readAddress(
  process.env.T3_TERMINAL_ESCROW_ADDRESS,
  "0x000000000000000000000000000000000000C1A0"
);
const onchainHooks = buildOnchainHooks();

app.use(
  "/data",
  t3Terminal402({
    escrowAddress: escrow,
    seller,
    asset: readAddress(process.env.ARC_USDC_ADDRESS, ARC_USDC_ADDRESS),
    assetName: process.env.ARC_USDC_TOKEN_NAME || undefined,
    assetVersion: process.env.ARC_USDC_TOKEN_VERSION || undefined,
    chainId: Number(process.env.ARC_CHAIN_ID ?? arcTestnet.id),
    price,
    windowSeconds,
    ...onchainHooks,
    specFromRequest: (c) => ({
      artifact: "csv",
      market: c.req.query("market") ?? "nyc",
      rows: "at least 3"
    })
  })
);

app.get("/health", (c) => c.json({ ok: true }));

app.get("/data", (c) => {
  const mode = c.req.query("mode") ?? process.env.SELLER_MODE ?? "good";
  return c.json(mode === "bad" ? badSellerResponse() : goodSellerResponse());
});

serve({ fetch: app.fetch, port });
console.error(`seller listening on http://localhost:${port}`);

function readAddress(value: string | undefined, fallback: Address): Address {
  if (!value) return fallback;
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`invalid address: ${value}`);
  return value as Address;
}

function buildOnchainHooks() {
  if (!sellerAccount || !process.env.T3_TERMINAL_ESCROW_ADDRESS) return {};

  const walletClient = createWalletClient({
    account: sellerAccount,
    chain: arcTestnet,
    transport: http(process.env.ARC_RPC_URL ?? "https://rpc.testnet.arc.network")
  });
  const publicClient = createArcClient(process.env.ARC_RPC_URL);
  const settle = createEscrowSettlementHook({
    walletClient,
    escrowAddress: escrow,
    seller,
    amount: price,
    windowSeconds
  });
  const delivered = createEscrowDeliveryHook({
    walletClient,
    escrowAddress: escrow
  });

  return {
    onSettle: async (input: Parameters<typeof settle>[0]) => {
      const hash = await settle(input);
      await publicClient.waitForTransactionReceipt({ hash });
      return hash;
    },
    onDelivered: async (input: Parameters<typeof delivered>[0]) => {
      const hash = await delivered(input);
      await publicClient.waitForTransactionReceipt({ hash });
    }
  };
}
