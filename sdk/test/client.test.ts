import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import test from "node:test";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import {
  ARC_CHAIN_ID,
  ARC_USDC_ADDRESS,
  ChainT3TerminalClient,
  createT3TerminalClient,
  decodeT3TerminalPayment,
  hashDealAuthorization,
  splitSignature
} from "../src/index.js";
import { namehash, type Hex, type PublicClient, type WalletClient } from "viem";

test("honest purchase releases and records both principals", async () => {
  const client = createT3TerminalClient({ fetchDelivery: false });
  const [seller] = await client.discover("nyc data api", 100);
  assert.ok(seller);

  const purchase = await client.purchase(
    seller.endpoint,
    { artifact: "csv", market: "nyc", rows: "at least 3" },
    seller.price
  );
  const inspection = await client.inspectDelivery(purchase.paymentId);
  assert.equal(inspection.specDiff.deliveredOk, true);

  const release = await client.release(purchase.paymentId);
  assert.equal(release.status, "released");

  const reputation = await client.getReputation(seller.sellerAgent);
  assert.equal(reputation.agent?.won, 1);
  assert.equal(reputation.principal?.won, 1);
});

test("bad purchase disputes and records seller loss", async () => {
  const client = createT3TerminalClient({ fetchDelivery: false });
  const [seller] = await client.discover("bad nyc data api", 100);
  assert.ok(seller);

  const purchase = await client.purchase(
    seller.endpoint,
    { artifact: "csv", market: "nyc", rows: "at least 3" },
    seller.price
  );
  const dispute = await client.dispute(purchase.paymentId, "junk response");
  assert.equal(dispute.status, "refunded");
  assert.equal(dispute.deliveredOk, false);

  const reputation = await client.getReputation(seller.sellerAgent);
  assert.equal(reputation.agent?.lost, 1);
  assert.equal(reputation.principal?.lost, 1);
});

test("identical deal terms receive distinct signed ids", async () => {
  const client = createT3TerminalClient({ fetchDelivery: false });
  const [seller] = await client.discover("nyc data api", 100);
  assert.ok(seller);

  const first = await client.purchase(seller.endpoint, { artifact: "csv" }, seller.price);
  const second = await client.purchase(seller.endpoint, { artifact: "csv" }, seller.price);

  assert.notEqual(first.paymentId, second.paymentId);
});

test("discover uses configured seller base URL", async () => {
  const client = createT3TerminalClient({
    fetchDelivery: false,
    sellerBaseUrl: "http://127.0.0.1:4121"
  });

  const [seller] = await client.discover("bad nyc data api", 100);

  assert.equal(seller?.endpoint, "http://127.0.0.1:4121/data?mode=bad");
});

test("discover and purchase use the configured seller price", async () => {
  const client = createT3TerminalClient({ fetchDelivery: false, sellerPrice: 1_000_000n });
  const [seller] = await client.discover("nyc data api", 100);
  assert.equal(seller?.price, 1_000_000n);

  await assert.rejects(
    client.purchase(seller!.endpoint, { artifact: "csv" }, 999_999n),
    /maxPrice below seller price/
  );
  const purchase = await client.purchase(seller!.endpoint, { artifact: "csv" }, seller!.price);
  assert.equal((await client.getStatus(purchase.paymentId)).amount, 1_000_000n);
});

test("splitSignature normalizes y parity", () => {
  const signature =
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01";
  const parts = splitSignature(signature);
  assert.equal(parts.v, 28);
  assert.equal(parts.r, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(parts.s, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
});

test("purchase publishes evidence with bearer auth when configured", async () => {
  const writes = new Map<string, unknown>();
  const authHeaders = new Map<string, string>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      writes.set(request.url ?? "", JSON.parse(Buffer.concat(chunks).toString("utf8")));
      authHeaders.set(request.url ?? "", request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const client = createT3TerminalClient({
      fetchDelivery: false,
      evidenceBaseUrl: `http://127.0.0.1:${address.port}`,
      evidenceApiKey: "test-attester-key"
    });
    const [seller] = await client.discover("nyc data api", 100);
    assert.ok(seller);

    const purchase = await client.purchase(
      seller.endpoint,
      { artifact: "csv", market: "nyc" },
      seller.price
    );

    assert.ok(writes.has(`/spec/${purchase.paymentId}`));
    assert.ok(writes.has(`/response/${purchase.paymentId}`));
    assert.equal(authHeaders.get(`/spec/${purchase.paymentId}`), "Bearer test-attester-key");
    assert.equal(
      authHeaders.get(`/response/${purchase.paymentId}`),
      "Bearer test-attester-key"
    );
    const inspection = await client.inspectDelivery(purchase.paymentId);
    assert.match(inspection.specHash ?? "", /^0x[a-fA-F0-9]{64}$/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("purchase sends signed payment authorization when configured", async () => {
  let paidHeader: string | null = null;
  let paidDealSalt: string | null = null;
  let paidSpecHash: string | null = null;
  let signedMessage: unknown;
  const server = createServer((request, response) => {
    paidHeader = request.headers["payment-signature"]?.toString() ?? null;
    paidDealSalt = request.headers["x-t3-terminal-deal-salt"]?.toString() ?? null;
    paidSpecHash = request.headers["x-t3-terminal-spec-hash"]?.toString() ?? null;
    if (!paidHeader) {
      response.writeHead(402, {
        "content-type": "application/json",
        "payment-required": paymentRequiredHeader(request)
      });
      response.end(JSON.stringify({ error: "payment required" }));
      return;
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        format: "csv",
        market: "nyc",
        rows: [{ borough: "Manhattan", price: 725000 }]
      })
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const buyer = "0x0000000000000000000000000000000000000B0b";
    const wallet = {
      account: buyer,
      signTypedData: async (input: { message: unknown }) => {
        signedMessage = input.message;
        return "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01";
      }
    } as unknown as WalletClient;
    const client = createT3TerminalClient({
      payment: {
        wallet,
        escrow: "0x000000000000000000000000000000000000C1A0",
        token: "0x3600000000000000000000000000000000000000",
        tokenName: "USDC",
        tokenVersion: "2",
        chainId: ARC_CHAIN_ID
      }
    });

    const purchase = await client.purchase(
      `http://127.0.0.1:${address.port}/data`,
      { artifact: "csv", market: "nyc" },
      25_000_000n
    );

    assert.ok(paidHeader);
    assert.ok(paidDealSalt);
    assert.ok(paidSpecHash);
    const authorization = decodeT3TerminalPayment(paidHeader);
    assert.equal(authorization.buyer, buyer);
    assert.equal(authorization.nonce, purchase.paymentId);
    assert.equal((signedMessage as { value?: bigint }).value, 25_000_000n);
    assert.equal(
      hashDealAuthorization({
        buyer,
        seller: "0x00000000000000000000000000000000000a11ce",
        amount: 25_000_000n,
        window: 3_600n,
        specHash: paidSpecHash as Hex,
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
        salt: paidDealSalt as Hex
      }),
      purchase.paymentId
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("signed purchase surfaces settlement failure", async () => {
  const server = createServer((request, response) => {
    response.writeHead(402, {
      "content-type": "application/json",
      "payment-required": paymentRequiredHeader(
        request,
        request.headers["payment-signature"] ? "invalid payment authorization" : "Payment required"
      )
    });
    response.end(JSON.stringify({ error: "invalid payment authorization" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const wallet = {
      account: "0x0000000000000000000000000000000000000B0b",
      signTypedData: async () =>
        "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb01"
    } as unknown as WalletClient;
    const client = createT3TerminalClient({
      payment: {
        wallet,
        escrow: "0x000000000000000000000000000000000000C1A0",
        token: "0x3600000000000000000000000000000000000000",
        tokenName: "USDC",
        tokenVersion: "2",
        chainId: ARC_CHAIN_ID
      }
    });

    await assert.rejects(
      client.purchase(
        `http://127.0.0.1:${address.port}/data`,
        { artifact: "csv", market: "nyc" },
        25_000_000n
      ),
      /delivery request failed 402/
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

function paymentRequiredHeader(request: IncomingMessage, error = "Payment required"): string {
  const paymentId = String(request.headers["x-t3-terminal-payment-id"]);
  const dealSalt = String(request.headers["x-t3-terminal-deal-salt"]);
  const specHash = String(request.headers["x-t3-terminal-spec-hash"]);
  return encodePaymentRequiredHeader({
    x402Version: 2,
    error,
    resource: { url: "http://seller.test/data" },
    accepts: [
      {
        scheme: "t3-terminal",
        network: `eip155:${ARC_CHAIN_ID}`,
        asset: ARC_USDC_ADDRESS,
        amount: "25000000",
        payTo: "0x000000000000000000000000000000000000C1A0",
        maxTimeoutSeconds: 300,
        extra: {
          paymentId,
          dealSalt,
          specHash,
          seller: "0x00000000000000000000000000000000000a11ce",
          disputeWindow: 3600
        }
      }
    ]
  });
}

test("discover can use ENS reputation text records", async () => {
  const records = new Map<string, string>([
    ["t3-terminal.score", "475"],
    ["t3-terminal.disputes.won", "3"],
    ["t3-terminal.disputes.lost", "0"],
    ["t3-terminal.volume", "75000000"],
    ["agent.x402", "https://seller.example/data"],
    ["agent.principal", "data-principal.eth"]
  ]);
  const publicClient = {
    readContract: async (input: { args?: readonly unknown[] }) => {
      const key = String(input.args?.[1] ?? "");
      return records.get(key) ?? "";
    }
  } as unknown as PublicClient;
  const client = createT3TerminalClient({
    ens: {
      publicClient,
      resolver: "0x0000000000000000000000000000000000000E45",
      sellerName: "data-oracle.agents.t3-terminal.eth"
    }
  });

  const [seller] = await client.discover("nyc data api", 450);

  assert.ok(seller);
  assert.equal(seller.endpoint, "https://seller.example/data");
  assert.equal(seller.reputation, 475);
  assert.equal(seller.trustBadge, "trusted.data-oracle.agents.t3-terminal.eth");
});

test("getReputation can use ENS reputation text records", async () => {
  const agentName = "data-oracle.agents.t3-terminal.eth";
  const principalName = "alice.people.t3-terminal.eth";
  const principalId = "0x9999999999999999999999999999999999999999999999999999999999999999";
  const records = new Map<string, string>([
    [`${namehash(agentName)}:t3-terminal.score`, "475"],
    [`${namehash(agentName)}:t3-terminal.disputes.won`, "3"],
    [`${namehash(agentName)}:t3-terminal.disputes.lost`, "0"],
    [`${namehash(agentName)}:t3-terminal.volume`, "75000000"],
    [`${namehash(agentName)}:agent.x402`, "https://seller.example/data"],
    [`${namehash(agentName)}:agent.principal`, principalName],
    [`${namehash(principalName)}:t3-terminal.score`, "525"],
    [`${namehash(principalName)}:t3-terminal.disputes.won`, "4"],
    [`${namehash(principalName)}:t3-terminal.disputes.lost`, "1"],
    [`${namehash(principalName)}:t3-terminal.volume`, "125000000"],
    [`${namehash(principalName)}:agent.x402`, ""],
    [`${namehash(principalName)}:agent.principal`, principalId]
  ]);
  const publicClient = {
    readContract: async (input: { args?: readonly unknown[] }) =>
      records.get(`${String(input.args?.[0] ?? "")}:${String(input.args?.[1] ?? "")}`) ?? ""
  } as unknown as PublicClient;
  const client = createT3TerminalClient({
    ens: {
      publicClient,
      resolver: "0x0000000000000000000000000000000000000E45",
      sellerName: agentName
    }
  });

  const agent = await client.getReputation(agentName);
  assert.equal(agent.score, 475);
  assert.equal(agent.agent?.won, 3);
  assert.equal(agent.principalId, principalName);
  assert.equal(agent.trustBadge, "trusted.data-oracle.agents.t3-terminal.eth");

  const principal = await client.getReputation(principalName);
  assert.equal(principal.score, 525);
  assert.equal(principal.principal?.lost, 1);
  assert.equal(principal.principal?.volume, 125_000_000n);
  assert.equal(principal.principalId, principalId);
});

test("ChainT3TerminalClient writes contract actions", async () => {
  const calls: { functionName: string; args: unknown[] }[] = [];
  const wallet = {
    chain: null,
    account: null,
    writeContract: async (input: { functionName: string; args: unknown[] }) => {
      calls.push({ functionName: input.functionName, args: input.args });
      return "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    }
  } as unknown as WalletClient;
  const escrow = "0x000000000000000000000000000000000000C1A0";
  const reputation = "0x0000000000000000000000000000000000000E11";
  const seller = "0x0000000000000000000000000000000000005E11";
  const client = new ChainT3TerminalClient({
    wallet,
    escrow,
    reputation
  });
  const paymentId = "0x1111111111111111111111111111111111111111111111111111111111111111";
  const dealSalt = "0x6666666666666666666666666666666666666666666666666666666666666666";
  const specHash = "0x2222222222222222222222222222222222222222222222222222222222222222";
  const nonce = "0x3333333333333333333333333333333333333333333333333333333333333333";
  const r = "0x4444444444444444444444444444444444444444444444444444444444444444";
  const s = "0x5555555555555555555555555555555555555555555555555555555555555555";

  await client.open({
    paymentId,
    dealSalt,
    seller,
    amount: 123n,
    windowSeconds: 60n,
    specHash,
    authorization: {
      from: "0x000000000000000000000000000000000000BEEF",
      to: escrow,
      value: 123n,
      validAfter: 1n,
      validBefore: 2n,
      nonce,
      v: 28,
      r,
      s
    }
  });

  await client.dispute(paymentId);
  await client.release(paymentId);
  await client.markDelivered(paymentId, specHash);
  await client.registerAgent(seller, nonce, "0x1234");

  assert.deepEqual(
    calls.map((call) => call.functionName),
    ["open", "dispute", "release", "markDelivered", "registerAgent"]
  );
  assert.deepEqual(calls[0]?.args, [
    {
      id: paymentId,
      salt: dealSalt,
      seller,
      amount: 123n,
      window: 60n,
      specHash,
      buyer: "0x000000000000000000000000000000000000BEEF",
      validAfter: 1n,
      validBefore: 2n,
      nonce,
      v: 28,
      r,
      s
    }
  ]);
  assert.deepEqual(calls[4]?.args, [seller, nonce, "0x1234"]);
});

test("T3TerminalClient routes settlement actions to chain when configured", async () => {
  const calls: string[] = [];
  const wallet = {
    chain: null,
    account: null,
    writeContract: async (input: { functionName: string }) => {
      calls.push(input.functionName);
      return "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    }
  } as unknown as WalletClient;
  const client = createT3TerminalClient({
    fetchDelivery: false,
    chain: {
      wallet,
      escrow: "0x000000000000000000000000000000000000C1A0",
      reputation: "0x0000000000000000000000000000000000000E11"
    }
  });
  const [honestSeller] = await client.discover("nyc data api", 100);
  assert.ok(honestSeller);
  const honest = await client.purchase(
    honestSeller.endpoint,
    { artifact: "csv", market: "nyc" },
    honestSeller.price
  );

  const release = await client.release(honest.paymentId);
  assert.equal(release.status, "released");
  assert.equal(release.txHash, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  const [badSeller] = await client.discover("bad nyc data api", 100);
  assert.ok(badSeller);
  const bad = await client.purchase(
    badSeller.endpoint,
    { artifact: "csv", market: "nyc" },
    badSeller.price
  );
  const dispute = await client.dispute(bad.paymentId, "junk response");
  assert.equal(dispute.status, "disputed");
  assert.equal(dispute.deliveredOk, false);

  await client.registerAgent({
    agent: "0x0000000000000000000000000000000000000B0b",
    principalId: "0x9999999999999999999999999999999999999999999999999999999999999999",
    principalProof: "0x1234"
  });

  assert.deepEqual(calls, ["release", "dispute", "registerAgent"]);
});

test("T3TerminalClient reads chain status and reputation when configured", async () => {
  const paymentId = "0x1111111111111111111111111111111111111111111111111111111111111111";
  const principalId = "0x9999999999999999999999999999999999999999999999999999999999999999";
  const publicClient = {
    readContract: async (input: { functionName: string }) => {
      switch (input.functionName) {
        case "deals":
          return [
            "0x0000000000000000000000000000000000000B0b",
            "0x00000000000000000000000000000000000A11CE",
            25_000_000n,
            42n,
            "0x2222222222222222222222222222222222222222222222222222222222222222",
            "0x3333333333333333333333333333333333333333333333333333333333333333",
            1
          ];
        case "agentRep":
          return [2n, 1n, 75_000_000n];
        case "principalOf":
          return principalId;
        case "startingTrust":
          return 475n;
        case "principalRep":
          return [3n, 1n, 100_000_000n];
        default:
          throw new Error(`unexpected read ${input.functionName}`);
      }
    }
  } as unknown as PublicClient;
  const wallet = {
    chain: null,
    account: null,
    writeContract: async () => "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  } as unknown as WalletClient;
  const client = createT3TerminalClient({
    chain: {
      wallet,
      publicClient,
      escrow: "0x000000000000000000000000000000000000C1A0",
      reputation: "0x0000000000000000000000000000000000000E11"
    }
  });

  const status = await client.getStatus(paymentId);
  assert.equal(status.status, "held");
  assert.equal(status.amount, 25_000_000n);

  const reputation = await client.getReputation("data-oracle.eth");
  assert.equal(reputation.subject, "data-oracle.eth");
  assert.equal(reputation.score, 475);
  assert.equal(reputation.agent?.won, 2);
  assert.equal(reputation.principal?.volume, 100_000_000n);
});
