import assert from "node:assert/strict";
import test from "node:test";
import { ARC_RPC_URL, arcTestnet, createEnsChain, createEnsClient } from "../src/index.js";

test("builds ENS chain settings from explicit network configuration", () => {
  const chain = createEnsChain({
    rpcUrl: "https://sepolia.example",
    chainId: "11155111",
    chainName: "Sepolia"
  });

  assert.equal(chain.id, 11_155_111);
  assert.equal(chain.name, "Sepolia");
  assert.deepEqual(chain.rpcUrls.default.http, ["https://sepolia.example"]);
});

test("defaults ENS network settings to Arc", () => {
  const client = createEnsClient();

  assert.equal(client.chain?.id, arcTestnet.id);
  assert.equal(client.chain?.name, arcTestnet.name);
  assert.deepEqual(client.chain?.rpcUrls.default.http, [ARC_RPC_URL]);
});

test("rejects invalid ENS chain ids", () => {
  assert.throws(() => createEnsChain({ chainId: "0" }), /ENS_CHAIN_ID invalid/);
  assert.throws(() => createEnsChain({ chainId: "not-a-number" }), /ENS_CHAIN_ID invalid/);
});
