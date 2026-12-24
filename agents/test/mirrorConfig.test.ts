import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  resolveMirrorAgent,
  resolvePrincipalRecordReference,
  resolveSellerX402Endpoint
} from "../src/mirrorConfig.js";

test("uses the explicit mirror agent before the seller fallback", () => {
  assert.equal(
    resolveMirrorAgent({
      MIRROR_AGENT_ADDRESS: "0x00000000000000000000000000000000000000A1",
      SELLER_AGENT_ADDRESS: "0x00000000000000000000000000000000000000B2"
    }),
    "0x00000000000000000000000000000000000000A1"
  );
});

test("derives the mirror agent from the seller key", () => {
  const privateKey = `0x${"11".repeat(32)}` as const;
  assert.equal(resolveMirrorAgent({ SELLER_PRIVATE_KEY: privateKey }), privateKeyToAccount(privateKey).address);
});

test("requires an agent address or seller key for scoped mirroring", () => {
  assert.throws(() => resolveMirrorAgent({}), /SELLER_PRIVATE_KEY required/);
});

test("uses the explicit seller x402 endpoint", () => {
  assert.equal(
    resolveSellerX402Endpoint({
      SELLER_X402_ENDPOINT: "https://seller.example/custom?market=nyc",
      SELLER_BASE_URL: "https://ignored.example"
    }),
    "https://seller.example/custom?market=nyc"
  );
});

test("derives the paid data route from the seller base URL", () => {
  assert.equal(
    resolveSellerX402Endpoint({ SELLER_BASE_URL: "https://seller.example/api/" }),
    "https://seller.example/api/data"
  );
});

test("rejects non-http seller endpoints", () => {
  assert.throws(
    () => resolveSellerX402Endpoint({ SELLER_X402_ENDPOINT: "ftp://seller.example/data" }),
    /must use http or https/
  );
});

test("links agent records to a configured principal ENS name", () => {
  assert.equal(
    resolvePrincipalRecordReference(
      { ENS_PRINCIPAL_NAME: "alice.people.t3-terminal.eth" },
      "0x1111111111111111111111111111111111111111111111111111111111111111"
    ),
    "alice.people.t3-terminal.eth"
  );
});

test("falls back to the registered principal id", () => {
  const principalId = "0x1111111111111111111111111111111111111111111111111111111111111111";
  assert.equal(resolvePrincipalRecordReference({}, principalId), principalId);
  assert.equal(resolvePrincipalRecordReference({ ENS_PRINCIPAL_NAME: "alice.people.t3-terminal.eth" }), "");
});
