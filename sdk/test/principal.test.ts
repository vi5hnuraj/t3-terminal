import assert from "node:assert/strict";
import test from "node:test";
import { createWalletClient, custom, recoverMessageAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  encodeWalletPrincipalProof,
  signWalletPrincipalProof,
  walletPrincipalId,
  walletPrincipalRegistrationHash
} from "../src/index.js";

const sponsor = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
);
const wallet = createWalletClient({
  account: sponsor,
  transport: custom({ request: async () => null })
});
const reputation = "0x0000000000000000000000000000000000000e11";
const agent = "0x000000000000000000000000000000000000a11c";

test("signs a wallet-sponsored principal registration", async () => {
  const result = await signWalletPrincipalProof({
    wallet,
    chainId: 5042002,
    reputation,
    agent
  });
  const hash = walletPrincipalRegistrationHash({
    chainId: 5042002,
    reputation,
    agent,
    principalId: result.principalId
  });
  const signature = await sponsor.signMessage({ message: { raw: hash } });

  assert.equal(result.sponsor, sponsor.address);
  assert.equal(result.principalId, walletPrincipalId(sponsor.address));
  assert.equal(result.principalProof, encodeWalletPrincipalProof(sponsor.address, signature));
  assert.equal(
    await recoverMessageAddress({ message: { raw: hash }, signature }),
    sponsor.address
  );
});

test("rejects a principal id that does not match the sponsor", async () => {
  await assert.rejects(
    signWalletPrincipalProof({
      wallet,
      chainId: 5042002,
      reputation,
      agent,
      principalId: `0x${"9".repeat(64)}` as Hex
    }),
    /does not match sponsor/
  );
});
