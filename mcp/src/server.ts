#!/usr/bin/env node
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ARC_CHAIN_ID,
  ARC_RPC_URL,
  ARC_USDC_ADDRESS,
  arcTestnet,
  createArcClient,
  createT3TerminalClient,
  createEnsClient,
  evaluateDelivery,
  loadT3TerminalAddresses,
  type ChainClientOptions,
  type EnsDiscoveryOptions,
  type Address,
  type Hex,
  type PaymentSigningOptions
} from "@t3-terminal/sdk";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const liveOptions = buildLiveOptions();
const buyerAgent = configuredBuyerAgent();
const client = createT3TerminalClient({
  buyerAgent,
  sellerAgent: configuredSellerAgent(),
  sellerPrice: process.env.SELLER_PRICE_USDC
    ? parseUnits(process.env.SELLER_PRICE_USDC, 6)
    : undefined,
  sellerBaseUrl: process.env.SELLER_BASE_URL,
  evidenceBaseUrl: process.env.T3_TERMINAL_EVIDENCE_BASE_URL,
  evidenceApiKey: process.env.T3_TERMINAL_ATTESTER_API_KEY,
  payment: liveOptions.payment,
  chain: liveOptions.chain,
  ens: liveOptions.ens
});
const knownPayments = new Set<Hex>();

export function createServer() {
  const server = new McpServer({
    name: "t3-terminal-mcp",
    version: "0.1.0"
  });

  server.registerTool(
    "t3-terminal_discover",
    {
      title: "Discover t3-terminal-protected sellers",
      description: "Find sellers and rank them by live T3 Terminal reputation before paying.",
      inputSchema: {
        query: z.string(),
        minReputation: z.number().optional()
      }
    },
    async ({ query, minReputation }) => json(await client.discover(query, minReputation))
  );

  server.registerTool(
    "t3-terminal_purchase",
    {
      title: "Purchase through escrow",
      description:
        "Buy from an endpoint with an explicit spec. Funds are held in T3 Terminal escrow during the dispute window.",
      inputSchema: {
        endpoint: z.string().url(),
        spec: z.unknown(),
        maxPrice: z.union([z.string(), z.number()]),
        window: z.number().int().positive().optional()
      }
    },
    async ({ endpoint, spec, maxPrice, window }) => {
      const result = await client.purchase(endpoint, spec, toAmount(maxPrice), window);
      knownPayments.add(result.paymentId);
      return json(result);
    }
  );

  server.registerTool(
    "t3-terminal_inspect_delivery",
    {
      title: "Inspect delivery",
      description: "Compare the delivered response against the spec stated at purchase time.",
      inputSchema: {
        paymentId: z.string()
      }
    },
    async ({ paymentId }) => json(await client.inspectDelivery(asBytes32(paymentId, "paymentId")))
  );

  server.registerTool(
    "t3-terminal_dispute",
    {
      title: "Dispute delivery",
      description:
        "Open a dispute only for clear spec violations. A Confidential AI Attester adjudicates; losing a dispute is recorded against this agent and its persistent principal.",
      inputSchema: {
        paymentId: z.string(),
        reason: z.string().min(8),
        evidenceUri: z.string().optional()
      }
    },
    async ({ paymentId, reason, evidenceUri }) =>
      json(await client.dispute(asBytes32(paymentId, "paymentId"), reason, evidenceUri))
  );

  server.registerTool(
    "t3-terminal_release",
    {
      title: "Release escrow",
      description: "Release funds early when the delivery is satisfactory and build reputation.",
      inputSchema: {
        paymentId: z.string()
      }
    },
    async ({ paymentId }) => json(await client.release(asBytes32(paymentId, "paymentId")))
  );

  server.registerTool(
    "t3-terminal_get_status",
    {
      title: "Get deal status",
      description: "Read the latest T3 Terminal escrow state for a payment.",
      inputSchema: {
        paymentId: z.string()
      }
    },
    async ({ paymentId }) => json(await client.getStatus(asBytes32(paymentId, "paymentId")))
  );

  server.registerTool(
    "t3-terminal_get_reputation",
    {
      title: "Get reputation",
      description: "Read agent or principal reputation by address, ENS name, or principal id.",
      inputSchema: {
        subject: z.string()
      }
    },
    async ({ subject }) => json(await client.getReputation(subject))
  );

  server.registerTool(
    "t3-terminal_register_agent",
    {
      title: "Register agent principal",
      description: "Bind this agent to an authorized persistent principal so reputation accrues to both tiers.",
      inputSchema: {
        principalProof: z.string(),
        agent: z.string().optional(),
        principalId: z.string()
      }
    },
    async ({ principalProof, agent, principalId }) => {
      const proof = asHex(principalProof);
      return json(
        await client.registerAgent({
          agent: agent ? requiredAddress(agent) : buyerAgent,
          principalId: asBytes32(principalId, "principalId"),
          principalProof: proof
        })
      );
    }
  );

  server.registerResource(
    "deal",
    new ResourceTemplate("t3-terminal://deal/{paymentId}", { list: undefined }),
    {
      title: "T3 Terminal deal",
      mimeType: "application/json"
    },
    async (uri, variables) => {
      const paymentId = asBytes32(String(variables.paymentId), "paymentId");
      return resource(uri, await client.getStatus(paymentId));
    }
  );

  server.registerResource(
    "reputation",
    new ResourceTemplate("t3-terminal://reputation/{subject}", { list: undefined }),
    {
      title: "T3 Terminal reputation",
      mimeType: "application/json"
    },
    async (uri, variables) => resource(uri, await client.getReputation(String(variables.subject)))
  );

  server.registerResource(
    "open-disputes",
    "t3-terminal://disputes/open",
    {
      title: "Open T3 Terminal disputes",
      mimeType: "application/json"
    },
    async (uri) => {
      const deals = await Promise.all([...knownPayments].map((paymentId) => client.getStatus(paymentId)));
      return resource(
        uri,
        deals.filter((deal) => deal.status === "disputed")
      );
    }
  );

  server.registerPrompt(
    "evaluate-delivery",
    {
      title: "Evaluate delivery",
      description: "Produce a consistent meets-spec verdict and draft dispute reason.",
      argsSchema: {
        spec: z.string(),
        response: z.string()
      }
    },
    ({ spec, response }) => {
      const verdict = evaluateDelivery(spec, response);
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: JSON.stringify(
                {
                  verdict,
                  draftDisputeReason: verdict.deliveredOk
                    ? ""
                    : `Delivery does not meet the stated spec. Missing: ${verdict.missingTerms.join(", ")}`
                },
                null,
                2
              )
            }
          }
        ]
      };
    }
  );

  return server;
}

export async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

// Compare resolved paths so the entrypoint check also matches on Windows,
// where `file://${argv[1]}` never equals the file:/// import URL.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

function json(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value, bigintReplacer, 2)
      }
    ]
  };
}

function resource(uri: URL, value: unknown) {
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(value, bigintReplacer, 2)
      }
    ]
  };
}

function bigintReplacer(_: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}

function asHex(value: string): Hex {
  if (!/^0x[a-fA-F0-9]+$/.test(value)) throw new Error(`invalid hex: ${value}`);
  return value as Hex;
}

function asBytes32(value: string, label: string): Hex {
  const hex = asHex(value);
  if (!/^0x[a-fA-F0-9]{64}$/.test(hex)) throw new Error(`invalid ${label}: expected bytes32`);
  return hex;
}

function toAmount(value: string | number): bigint {
  return typeof value === "number" ? BigInt(Math.trunc(value)) : BigInt(value);
}

function buildLiveOptions(): {
  payment?: PaymentSigningOptions;
  chain?: ChainClientOptions;
  ens?: EnsDiscoveryOptions;
} {
  const rpcUrl = process.env.ARC_RPC_URL ?? ARC_RPC_URL;
  const ens = buildEnsDiscoveryOptions(rpcUrl);
  const privateKey = process.env.BUYER_PRIVATE_KEY;
  if (!privateKey) return { ens };

  const addresses = loadT3TerminalAddresses();
  const tokenName = process.env.ARC_USDC_TOKEN_NAME;
  const tokenVersion = process.env.ARC_USDC_TOKEN_VERSION;

  if (!addresses.escrow || !tokenName || !tokenVersion) {
    throw new Error(
      "T3_TERMINAL_ESCROW_ADDRESS, ARC_USDC_TOKEN_NAME, and ARC_USDC_TOKEN_VERSION are required when BUYER_PRIVATE_KEY is set"
    );
  }

  const wallet = createWalletClient({
    account: privateKeyToAccount(privateKey as Hex),
    chain: arcTestnet,
    transport: http(rpcUrl)
  });
  const payment: PaymentSigningOptions = {
    wallet,
    escrow: addresses.escrow,
    token: addresses.usdc ?? ARC_USDC_ADDRESS,
    tokenName,
    tokenVersion,
    chainId: Number(process.env.ARC_CHAIN_ID ?? ARC_CHAIN_ID)
  };
  const chain =
    addresses.reputation && addresses.escrow
      ? {
          wallet,
          publicClient: createArcClient(rpcUrl) as unknown as ChainClientOptions["publicClient"],
          escrow: addresses.escrow,
          reputation: addresses.reputation
        }
      : undefined;

  return { payment, chain, ens };
}

function buildEnsDiscoveryOptions(rpcUrl: string): EnsDiscoveryOptions | undefined {
  const resolver = optionalAddress(process.env.ENS_PUBLIC_RESOLVER_ADDRESS);
  const sellerName = process.env.ENS_AGENT_NAME;
  if (!resolver || !sellerName) return undefined;

  return {
    publicClient: createEnsClient({
      rpcUrl: process.env.ENS_RPC_URL || rpcUrl,
      chainId: process.env.ENS_CHAIN_ID || process.env.ARC_CHAIN_ID,
      chainName: process.env.ENS_CHAIN_NAME
    }) as unknown as EnsDiscoveryOptions["publicClient"],
    resolver,
    sellerName
  };
}

function optionalAddress(value: string | undefined): Address | undefined {
  if (!value) return undefined;
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) throw new Error(`invalid address: ${value}`);
  return value as Address;
}

function requiredAddress(value: string): Address {
  const address = optionalAddress(value);
  if (!address) throw new Error("address required");
  return address;
}

function configuredBuyerAgent(): Address {
  const configured = optionalAddress(process.env.BUYER_AGENT_ADDRESS);
  if (configured) return configured;
  if (process.env.BUYER_PRIVATE_KEY) {
    return privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as Hex).address;
  }
  return "0x0000000000000000000000000000000000000b0b";
}

function configuredSellerAgent(): Address | undefined {
  const configured = optionalAddress(process.env.SELLER_AGENT_ADDRESS);
  if (configured) return configured;
  if (process.env.SELLER_PRIVATE_KEY) {
    return privateKeyToAccount(process.env.SELLER_PRIVATE_KEY as Hex).address;
  }
  return undefined;
}
