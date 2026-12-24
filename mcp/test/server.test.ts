import assert from "node:assert/strict";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type TextContent = { type: "text"; text: string };

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const buyerAgent = "0x0000000000000000000000000000000000000B01";

test("MCP server drives purchase, inspect, release, and resources", async () => {
  const client = new Client({ name: "t3-terminal-mcp-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(repoRoot, "mcp/dist/server.js")],
    cwd: repoRoot,
    env: { ...stringEnv(process.env), BUYER_AGENT_ADDRESS: buyerAgent },
    stderr: "pipe"
  });

  await client.connect(transport);

  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "t3-terminal_purchase"));
    assert.ok(tools.tools.some((tool) => tool.name === "t3-terminal_dispute"));

    const discovered = await callTool<
      { endpoint: string; price: string; sellerAgent: string; reputation: number }[]
    >(client, "t3-terminal_discover", { query: "nyc data api", minReputation: 100 });
    assert.ok(discovered[0]);

    const purchase = await callTool<{ paymentId: string; status: string }>(
      client,
      "t3-terminal_purchase",
      {
        endpoint: discovered[0]!.endpoint,
        spec: { artifact: "csv", market: "nyc", rows: "at least 3" },
        maxPrice: discovered[0]!.price,
        window: 3600
      }
    );
    assert.equal(purchase.status, "held");

    const inspection = await callTool<{ specDiff: { deliveredOk: boolean } }>(
      client,
      "t3-terminal_inspect_delivery",
      { paymentId: purchase.paymentId }
    );
    assert.equal(inspection.specDiff.deliveredOk, true);

    const release = await callTool<{ status: string }>(client, "t3-terminal_release", {
      paymentId: purchase.paymentId
    });
    assert.equal(release.status, "released");

    assert.match(
      await callToolError(client, "t3-terminal_get_status", { paymentId: "0x1234" }),
      /invalid paymentId/
    );
    assert.match(
      await callToolError(client, "t3-terminal_register_agent", {
        principalProof: "0x1234",
        principalId: "0x1234"
      }),
      /invalid principalId/
    );

    const registration = await callTool<{ agent: string; principalId: string }>(
      client,
      "t3-terminal_register_agent",
      {
        principalProof: "0x1234",
        principalId: "0x9999999999999999999999999999999999999999999999999999999999999999"
      }
    );
    assert.equal(registration.agent, buyerAgent);

    const resource = await client.readResource({
      uri: `t3-terminal://deal/${purchase.paymentId}`
    });
    const text = resource.contents.find((entry) => "text" in entry)?.text;
    assert.ok(text);
    assert.equal(JSON.parse(text).status, "released");
  } finally {
    await client.close();
  }
});

async function callTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const result = (await client.callTool({ name, arguments: args })) as { content?: unknown[] };
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.find((entry): entry is TextContent => isTextContent(entry))?.text;
  if (!text) throw new Error(`${name} returned no text content`);
  return JSON.parse(text) as T;
}

async function callToolError(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content?: unknown[];
    isError?: boolean;
  };
  assert.equal(result.isError, true);
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.find((entry): entry is TextContent => isTextContent(entry))?.text;
  if (!text) throw new Error(`${name} returned no error text content`);
  return text;
}

function isTextContent(value: unknown): value is TextContent {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}
