import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { MCP_CHILD_ENV_KEYS, buildChildEnv } from "./childEnv.js";

type TextContent = { type: "text"; text: string };
export type BuyerMode = "honest" | "bad";
export type BuyerActivity = {
  tool: string;
  phase: "started" | "completed" | "failed";
  detail: string;
};
export type BuyerRunResult = {
  mode: BuyerMode;
  seller: unknown;
  preflightReputation: unknown;
  purchase: { paymentId: string; status: string };
  inspection: unknown;
  outcome: unknown;
  reputation: unknown;
  buyerReputation: unknown;
  activity: BuyerActivity[];
};
export type BuyerRunOptions = {
  onActivity?: (activity: BuyerActivity) => void;
  autoResolve?: boolean;
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

export async function runBuyer(
  mode: BuyerMode,
  options: BuyerRunOptions = {}
): Promise<BuyerRunResult> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(repoRoot, "mcp/dist/server.js")],
    cwd: repoRoot,
    env: buildChildEnv(process.env, MCP_CHILD_ENV_KEYS),
    stderr: "inherit"
  });
  const client = new Client({
    name: "t3-terminal-buyer-agent",
    version: "0.1.0"
  });
  const activity: BuyerActivity[] = [];
  const call = async <T = unknown>(name: string, args: Record<string, unknown>, detail: string) => {
    emitActivity({ tool: name, phase: "started", detail });
    try {
      const result = await tool<T>(client, name, args);
      emitActivity({ tool: name, phase: "completed", detail });
      return result;
    } catch (error) {
      emitActivity({
        tool: name,
        phase: "failed",
        detail: error instanceof Error ? error.message : detail
      });
      throw error;
    }
  };
  const emitActivity = (event: BuyerActivity) => {
    activity.push(event);
    options.onActivity?.(event);
  };

  await client.connect(transport);

  try {
    emitActivity({
      tool: "skill:paying-safely",
      phase: "completed",
      detail: "spec, reputation, price, and window selected"
    });
    const discovered = await call<
      { endpoint: string; price: string; sellerAgent: string; reputation: number; trustBadge?: string }[]
    >(
      "t3-terminal_discover",
      {
        query: mode === "bad" ? "bad nyc data api" : "nyc data api",
        minReputation: 100
      },
      "seller discovery completed"
    );
    const seller = discovered[0];
    if (!seller) throw new Error("no seller discovered");

    const preflightReputation = await call(
      "t3-terminal_get_reputation",
      { subject: "data-oracle.eth" },
      "seller reputation checked"
    );

    const purchase = await call<{ paymentId: string; status: string }>(
      "t3-terminal_purchase",
      {
        endpoint: seller.endpoint,
        spec: {
          artifact: "csv",
          market: "nyc",
          rows: "at least 3",
          requiredFields: ["borough", "price"]
        },
        maxPrice: seller.price,
        window: 3600
      },
      "escrow payment opened"
    );

    const inspection = await call<{
      specHash?: string;
      responseHash?: string;
      response?: unknown;
      specDiff: { deliveredOk: boolean; verdict: string; missingTerms: string[]; notes: string[] };
    }>(
      "t3-terminal_inspect_delivery",
      { paymentId: purchase.paymentId },
      "delivery inspected against spec"
    );

    emitActivity({
      tool: "skill:disputing-fairly",
      phase: "completed",
      detail: "delivery classified against stated spec"
    });
    let outcome: unknown;
    if (options.autoResolve === false) {
      emitActivity({
        tool: "escrow:hold",
        phase: "completed",
        detail: "escrow remains held until verification and settlement"
      });
      outcome = { paymentId: purchase.paymentId, status: "held" };
    } else if (inspection.specDiff.deliveredOk) {
      emitActivity({
        tool: "skill:building-trust",
        phase: "completed",
        detail: "satisfactory delivery released early"
      });
      outcome = await call(
        "t3-terminal_release",
        { paymentId: purchase.paymentId },
        "escrow released early"
      );
    } else {
      outcome = await call(
        "t3-terminal_dispute",
        {
          paymentId: purchase.paymentId,
          reason: `Delivery failed spec: ${inspection.specDiff.missingTerms.join(", ")}`
        },
        "spec violation disputed"
      );
    }

    const reputation = await call(
      "t3-terminal_get_reputation",
      { subject: seller.sellerAgent },
      "seller reputation refreshed"
    );
    const buyerReputation = await call(
      "t3-terminal_get_reputation",
      { subject: "buyer-principal.eth" },
      "buyer reputation refreshed"
    );

    return {
      mode,
      seller,
      preflightReputation,
      purchase,
      inspection,
      outcome,
      reputation,
      buyerReputation,
      activity
    };
  } finally {
    await client.close();
  }
}

async function tool<T = unknown>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const result = (await client.callTool({ name, arguments: args })) as { content?: unknown[] };
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.find((entry): entry is TextContent => isTextContent(entry))?.text;
  if (!text) throw new Error(`tool ${name} returned no text`);
  return JSON.parse(text) as T;
}

function isTextContent(value: unknown): value is TextContent {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

