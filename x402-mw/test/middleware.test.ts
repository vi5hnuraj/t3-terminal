import assert from "node:assert/strict";
import test from "node:test";
import { decodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import { Hono } from "hono";
import { createWalletClient, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { t3Terminal402 } from "../src/index.js";
import {
  ARC_CHAIN_ID,
  arcTestnet,
  decodeT3TerminalOffer,
  encodeT3TerminalPayment,
  hashDealAuthorization,
  hashResponse,
  signReceiveWithAuthorization
} from "@t3-terminal/sdk";

const escrow = "0x000000000000000000000000000000000000c1a0";
const seller = "0x00000000000000000000000000000000000a11ce";
const buyerAccount = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
);
const buyer = buyerAccount.address;
const buyerWallet = createWalletClient({ account: buyerAccount, chain: arcTestnet, transport: http() });
const dealSalt = "0x1111111111111111111111111111111111111111111111111111111111111111";
const specHash = "0x9999999999999999999999999999999999999999999999999999999999999999";
const validAfter = 0n;
const validBefore = BigInt(Math.floor(Date.now() / 1000) + 3_600);
const paymentId = hashDealAuthorization({
  buyer,
  seller,
  amount: 25_000_000n,
  window: 3600n,
  specHash,
  validAfter,
  validBefore,
  salt: dealSalt
});

test("unpaid request returns escrow-backed 402 offer", async () => {
  const app = new Hono();
  app.use(
    "/data",
    t3Terminal402({
      escrowAddress: escrow,
      seller,
      price: 25_000_000n,
      windowSeconds: 3600
    })
  );
  app.get("/data", (c) => c.json({ ok: true }));

  const response = await app.request("/data?market=nyc", {
    headers: {
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });
  const body = await response.json();
  const paymentRequired = response.headers.get("payment-required");
  assert.ok(paymentRequired);
  const offer = decodeT3TerminalOffer(paymentRequired);

  assert.equal(response.status, 402);
  assert.equal(body.paymentId, paymentId);
  assert.equal(offer.accepts[0]?.scheme, "t3-terminal");
  assert.equal(offer.accepts[0]?.payTo, escrow);
  assert.equal(offer.accepts[0]?.extra.seller, seller);
  assert.equal(offer.accepts[0]?.extra.paymentId, paymentId);
  assert.equal(offer.accepts[0]?.extra.dealSalt, dealSalt);
  assert.equal(offer.accepts[0]?.extra.specHash, specHash);
  assert.equal(offer.x402Version, 2);
});

test("paid request calls delivery hook with payment and response hashes", async () => {
  const settled: {
    paymentId: string;
    dealSalt: string;
    specHash: string;
    buyer: string;
    validBefore: bigint;
  }[] = [];
  const delivered: { paymentId: string; responseHash: string }[] = [];
  const app = new Hono();
  app.use(
    "/data",
    t3Terminal402({
      escrowAddress: escrow,
      seller,
      price: 25_000_000n,
      windowSeconds: 3600,
      onSettle: async (settlement) => {
        settled.push({
          paymentId: settlement.paymentId,
          dealSalt: settlement.dealSalt,
          specHash: settlement.specHash,
          buyer: settlement.authorization.buyer,
          validBefore: settlement.authorization.validBefore
        });
      },
      onDelivered: async (delivery) => {
        delivered.push(delivery);
      }
    })
  );
  app.get("/data", (c) => c.json({ ok: true }));

  const accepted = await getAccepted(app);
  const payment = await paymentHeader(accepted, paymentId);
  const response = await app.request("/data", {
    headers: {
      "payment-signature": payment,
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });

  assert.equal(response.status, 200);
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.paymentId, paymentId);
  assert.equal(settled[0]!.dealSalt, dealSalt);
  assert.equal(settled[0]!.specHash, specHash);
  assert.equal(settled[0]!.buyer, buyer);
  assert.equal(settled[0]!.validBefore, validBefore);
  const paymentResponse = response.headers.get("payment-response");
  assert.ok(paymentResponse);
  assert.equal(decodePaymentResponseHeader(paymentResponse).success, true);
  assert.equal(decodePaymentResponseHeader(paymentResponse).transaction, paymentId);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.paymentId, paymentId);
  assert.equal(delivered[0]!.responseHash, hashResponse({ ok: true }));
});

test("on-chain settlement rejects mismatched authorization nonce", async () => {
  const app = new Hono();
  app.use(
    "/data",
    t3Terminal402({
      escrowAddress: escrow,
      seller,
      price: 25_000_000n,
      windowSeconds: 3600,
      onSettle: async () => {}
    })
  );
  app.get("/data", (c) => c.json({ ok: true }));

  const accepted = await getAccepted(app);
  const payment = await paymentHeader(
    accepted,
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  );
  const response = await app.request("/data", {
    headers: {
      "payment-signature": payment,
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });

  assert.equal(response.status, 402);
  assert.equal(await paymentError(response), "invalid payment authorization");
});

test("on-chain settlement rejects altered deal terms", async () => {
  const app = new Hono();
  app.use(
    "/data",
    t3Terminal402({
      escrowAddress: escrow,
      seller: "0x0000000000000000000000000000000000000bad",
      price: 25_000_000n,
      windowSeconds: 3600,
      onSettle: async () => {}
    })
  );
  app.get("/data", (c) => c.json({ ok: true }));

  const accepted = await getAccepted(app);
  const payment = await paymentHeader(accepted, paymentId);
  const response = await app.request("/data", {
    headers: {
      "payment-signature": payment,
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });

  assert.equal(response.status, 402);
  assert.equal(await paymentError(response), "invalid payment authorization");
});

test("verification rejects invalid signatures before running the handler", async () => {
  let handled = false;
  let settled = false;
  const app = new Hono();
  app.use(
    "/data",
    t3Terminal402({
      escrowAddress: escrow,
      seller,
      price: 25_000_000n,
      windowSeconds: 3600,
      onSettle: async () => {
        settled = true;
      }
    })
  );
  app.get("/data", (c) => {
    handled = true;
    return c.json({ ok: true });
  });

  const accepted = await getAccepted(app);
  const payment = encodeT3TerminalPayment(
    {
      from: buyer,
      to: escrow,
      value: 25_000_000n,
      validAfter,
      validBefore,
      nonce: paymentId,
      v: 27,
      r: "0x2222222222222222222222222222222222222222222222222222222222222222",
      s: "0x3333333333333333333333333333333333333333333333333333333333333333"
    },
    accepted
  );
  const response = await app.request("/data", {
    headers: {
      "payment-signature": payment,
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });

  assert.equal(response.status, 402);
  assert.equal(await paymentError(response), "invalid payment signature");
  assert.equal(handled, false);
  assert.equal(settled, false);
});

async function getAccepted(app: Hono): Promise<PaymentRequirements> {
  const response = await app.request("/data", {
    headers: {
      "x-t3-terminal-payment-id": paymentId,
      "x-t3-terminal-deal-salt": dealSalt,
      "x-t3-terminal-spec-hash": specHash
    }
  });
  const header = response.headers.get("payment-required");
  assert.ok(header);
  const accepted = decodeT3TerminalOffer(header).accepts[0];
  assert.ok(accepted);
  return accepted;
}

async function paymentHeader(
  accepted: PaymentRequirements,
  nonce: `0x${string}`
): Promise<string> {
  return encodeT3TerminalPayment(
    await signReceiveWithAuthorization({
      wallet: buyerWallet,
      token: accepted.asset as Address,
      tokenName: "USDC",
      tokenVersion: "2",
      chainId: ARC_CHAIN_ID,
      message: {
        from: buyer,
        to: escrow,
        value: 25_000_000n,
        validAfter,
        validBefore,
        nonce
      }
    }),
    accepted
  );
}

async function paymentError(response: Response): Promise<string | undefined> {
  const header = response.headers.get("payment-required");
  assert.ok(header);
  return decodeT3TerminalOffer(header).error;
}
