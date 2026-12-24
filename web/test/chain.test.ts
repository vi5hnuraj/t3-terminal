import assert from "node:assert/strict";
import test from "node:test";
import { ARC_RPC_URL, ARC_WS_URL } from "@t3-terminal/sdk";
import { applyChainUpdate, type PanelState } from "../src/App.js";
import { loadDashboardChainConfig } from "../src/chain.js";

test("disables chain watching without an escrow address", () => {
  assert.equal(loadDashboardChainConfig({}), undefined);
});

test("loads direct dashboard chain configuration", () => {
  assert.deepEqual(
    loadDashboardChainConfig({
      VITE_T3_TERMINAL_ESCROW_ADDRESS: "0x0000000000000000000000000000000000000001",
      VITE_REPUTATION_ADDRESS: "0x0000000000000000000000000000000000000002"
    }),
    {
      rpcUrl: ARC_RPC_URL,
      wsUrl: ARC_WS_URL,
      escrow: "0x0000000000000000000000000000000000000001",
      reputation: "0x0000000000000000000000000000000000000002"
    }
  );
});

test("rejects invalid direct dashboard configuration", () => {
  assert.throws(
    () => loadDashboardChainConfig({ VITE_T3_TERMINAL_ESCROW_ADDRESS: "not-an-address" }),
    /VITE_T3_TERMINAL_ESCROW_ADDRESS invalid/
  );
});

test("does not mix a custom RPC with the default Arc websocket", () => {
  assert.equal(
    loadDashboardChainConfig({
      VITE_T3_TERMINAL_ESCROW_ADDRESS: "0x0000000000000000000000000000000000000001",
      VITE_ARC_RPC_URL: "http://127.0.0.1:8547"
    })?.wsUrl,
    undefined
  );
});

test("keeps a firehose when the watched payment changes", () => {
  const current: PanelState = {
    mode: "honest",
    paymentId: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    buyerScore: 900,
    sellerScore: 900,
    principalScore: 900,
    buyerVolume: "100",
    sellerVolume: "100",
    status: "released",
    verdict: "meets-spec",
    responseHash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    feed: [{ tool: "old", detail: "old" }],
    transactions: [
      {
        paymentId: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        status: "released",
        event: "Released",
        mode: "honest",
        responseHash: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        verdict: "meets-spec",
        updatedAt: "12:00:00"
      }
    ]
  };

  const next = applyChainUpdate(current, {
    event: "Opened",
    paymentId: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    status: "held"
  });

  assert.equal(next.buyerScore, 900);
  assert.equal(next.sellerVolume, "100");
  assert.equal(next.responseHash, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(next.verdict, "meets-spec");
  assert.deepEqual(next.feed.map((entry) => entry.tool), ["old", "chain.Opened"]);
  assert.deepEqual(
    next.transactions.map((transaction) => transaction.paymentId),
    [
      "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    ]
  );
});
