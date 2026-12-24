import assert from "node:assert/strict";
import test from "node:test";
import {
  agentRegistryId,
  buildAgentCard,
  buildDisputeFeedback,
  buildSetAgentMetadataCall,
  dataUriFromAgentCard,
  feedbackHash
} from "../src/index.js";

test("builds ERC-8004 agent card data URI", () => {
  const registry = agentRegistryId(11_155_111, "0x8004A818BFB912233c491871b3d84c89A494BD9e");
  const card = buildAgentCard({
    name: "data-oracle",
    description: "T3 Terminal-protected data seller",
    image: "https://example.com/agent.png",
    services: [{ name: "MCP", endpoint: "https://mcp.example", version: "2025-06-18" }],
    agentRegistry: registry,
    agentId: 7
  });
  const uri = dataUriFromAgentCard(card);
  const encoded = uri.replace("data:application/json;base64,", "");
  const decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));

  assert.equal(decoded.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(decoded.registrations[0].agentId, 7);
  assert.equal(decoded.x402Support, true);
});

test("builds dispute feedback payloads", () => {
  const loss = buildDisputeFeedback({
    agentId: 1n,
    deliveredOk: false,
    endpoint: "https://seller.example"
  });
  const win = buildDisputeFeedback({
    agentId: 1n,
    deliveredOk: true,
    endpoint: "https://seller.example"
  });

  assert.equal(loss.value, -100n);
  assert.equal(loss.tag2, "buyer-won");
  assert.equal(win.value, 100n);
  assert.match(feedbackHash({ deliveredOk: false }), /^0x[a-fA-F0-9]{64}$/);
});

test("builds principal metadata calls", () => {
  const call = buildSetAgentMetadataCall(
    "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    7n,
    "t3-terminal.principal",
    "0x9999999999999999999999999999999999999999999999999999999999999999"
  );

  assert.equal(call.to, "0x8004A818BFB912233c491871b3d84c89A494BD9e");
  assert.match(call.data, /^0x[a-fA-F0-9]+$/);
});
