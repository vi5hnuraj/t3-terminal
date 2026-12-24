import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashResponse, hashSpec } from "@t3-terminal/sdk";
import { createAttesterApp } from "../src/attester.js";

const paymentId = "0x1111111111111111111111111111111111111111111111111111111111111111";
const apiKey = "test-key";
const goodSpec = { artifact: "csv", market: "nyc", rows: "at least 3" };
const goodResponse = {
  format: "csv",
  market: "nyc",
  rows: [{ borough: "Queens", price: 515000 }]
};
const badResponse = { status: "error", body: "junk response" };

test("requires a non-empty API key outside test mode", () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousKey = process.env.T3_TERMINAL_ATTESTER_API_KEY;
  try {
    process.env.NODE_ENV = "production";
    delete process.env.T3_TERMINAL_ATTESTER_API_KEY;
    assert.throws(() => createAttesterApp({ apiKey: "" }), /T3_TERMINAL_ATTESTER_API_KEY is required/);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousKey === undefined) delete process.env.T3_TERMINAL_ATTESTER_API_KEY;
    else process.env.T3_TERMINAL_ATTESTER_API_KEY = previousKey;
  }
});

test("stores evidence and evaluates an honest response with local hash binding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });

  try {
    await put(app, `/spec/${paymentId}`, goodSpec);
    await put(app, `/response/${paymentId}`, goodResponse);

    const verdict = await evaluate(app, {
      expectedSpecHash: hashSpec(goodSpec),
      expectedResponseHash: hashResponse(goodResponse)
    });
    assert.equal(verdict.deliveredOk, true);
    assert.equal(verdict.engine, "heuristic");
    assert.equal(verdict.receiptType, "local-unsigned-hash");
    assert.equal(verdict.signed, false);
    assert.equal("t3" in verdict, false);
    assert.equal("verifierIdentity" in verdict, false);
    assert.match(verdict.attestation, /^0x[a-fA-F0-9]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("flags junk response as bad delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });

  try {
    await put(app, `/spec/${paymentId}`, goodSpec);
    await put(app, `/response/${paymentId}`, badResponse);

    const verdict = await evaluate(app, {
      expectedSpecHash: hashSpec(goodSpec),
      expectedResponseHash: hashResponse(badResponse)
    });
    assert.equal(verdict.deliveredOk, false);
    assert.ok(verdict.missingTerms.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects evidence that does not match expected hashes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });

  try {
    await put(app, `/spec/${paymentId}`, goodSpec);
    await put(app, `/response/${paymentId}`, badResponse);

    const response = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        paymentId,
        specUri: `http://localhost/spec/${paymentId}`,
        responseUri: `http://localhost/response/${paymentId}`,
        expectedSpecHash: hashSpec(goodSpec),
        expectedResponseHash: hashResponse(goodResponse)
      })
    });

    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, "evidence hash mismatch");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects missing and wrong credentials on every evidence and evaluate route", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });

  try {
    const write = await app.request(`/spec/${paymentId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(goodSpec)
    });
    assert.equal(write.status, 401);

    const writeWrong = await app.request(`/spec/${paymentId}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-key"
      },
      body: JSON.stringify(goodSpec)
    });
    assert.equal(writeWrong.status, 401);

    const read = await app.request(`/spec/${paymentId}`);
    assert.equal(read.status, 401);

    const readWrong = await app.request(`/spec/${paymentId}`, {
      headers: { authorization: "Bearer wrong-key" }
    });
    assert.equal(readWrong.status, 401);

    const evaluateMissing = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(evaluateMissing.status, 401);

    const evaluateWrong = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-key"
      },
      body: "{}"
    });
    assert.equal(evaluateWrong.status, 401);

    await put(app, `/spec/${paymentId}`, goodSpec);
    const readOk = await app.request(`/spec/${paymentId}`, {
      headers: { authorization: `Bearer ${apiKey}` }
    });
    assert.equal(readOk.status, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("returns 400 for malformed JSON, missing fields, and bad payment ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });
  const auth = { authorization: `Bearer ${apiKey}` };

  try {
    const badJson = await app.request(`/spec/${paymentId}`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: "{"
    });
    assert.equal(badJson.status, 400);

    const badPaymentId = await app.request("/spec/not-a-payment", {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(goodSpec)
    });
    assert.equal(badPaymentId.status, 400);

    const badEvaluateJson = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "{"
    });
    assert.equal(badEvaluateJson.status, 400);

    const missingFields = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ paymentId })
    });
    assert.equal(missingFields.status, 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("returns 404 when evidence is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });
  const auth = { authorization: `Bearer ${apiKey}` };

  try {
    const read = await app.request(`/response/${paymentId}`, { headers: auth });
    assert.equal(read.status, 404);

    const evaluateMissing = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        paymentId,
        specUri: `http://localhost/spec/${paymentId}`,
        responseUri: `http://localhost/response/${paymentId}`,
        expectedSpecHash: hashSpec(goodSpec),
        expectedResponseHash: hashResponse(goodResponse)
      })
    });
    assert.equal(evaluateMissing.status, 404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fails closed with 503 when T3 settlement backend is selected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-evidence-"));
  const app = createAttesterApp({ evidenceDir: dir, apiKey });
  const previous = process.env.T3_TERMINAL_VERIFIER_BACKEND;

  try {
    await put(app, `/spec/${paymentId}`, goodSpec);
    await put(app, `/response/${paymentId}`, goodResponse);
    process.env.T3_TERMINAL_VERIFIER_BACKEND = "t3";

    const response = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        paymentId,
        specUri: `http://localhost/spec/${paymentId}`,
        responseUri: `http://localhost/response/${paymentId}`,
        expectedSpecHash: hashSpec(goodSpec),
        expectedResponseHash: hashResponse(goodResponse)
      })
    });

    assert.equal(response.status, 503);
    const body = (await response.json()) as { error?: string };
    assert.equal(body.error, "t3_settlement_verdicts_disabled");
  } finally {
    if (previous === undefined) delete process.env.T3_TERMINAL_VERIFIER_BACKEND;
    else process.env.T3_TERMINAL_VERIFIER_BACKEND = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

async function put(app: ReturnType<typeof createAttesterApp>, path: string, body: unknown) {
  const response = await app.request(path, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 200);
}

async function evaluate(
  app: ReturnType<typeof createAttesterApp>,
  options: { expectedSpecHash: string; expectedResponseHash: string }
) {
  const response = await app.request("/t3-terminal/evaluate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      paymentId,
      specUri: `http://localhost/spec/${paymentId}`,
      responseUri: `http://localhost/response/${paymentId}`,
      expectedSpecHash: options.expectedSpecHash,
      expectedResponseHash: options.expectedResponseHash
    })
  });
  assert.equal(response.status, 200);
  return (await response.json()) as {
    deliveredOk: boolean;
    attestation: string;
    missingTerms: string[];
    engine: string;
    receiptType: string;
    signed: boolean;
  };
}
