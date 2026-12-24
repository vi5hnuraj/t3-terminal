import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hashResponse, hashSpec } from "@t3-terminal/sdk";
import { createAttesterApp } from "../src/attester.js";
import { confidentialAiVerdict, parseVerdictOutput } from "../src/confidentialAi.js";

const paymentId = "0x3333333333333333333333333333333333333333333333333333333333333333";
const apiKey = "test-key";
const spec = { artifact: "csv", market: "nyc", rows: "at least 3" };
const response = { format: "csv", market: "nyc", rows: [{ borough: "Queens", price: 515000 }] };

test("parseVerdictOutput reads strict JSON", () => {
  assert.deepEqual(parseVerdictOutput('{"deliveredOk": true, "reason": "ok"}'), {
    deliveredOk: true,
    reason: "ok"
  });
});

test("parseVerdictOutput tolerates markdown fences and surrounding prose", () => {
  const out = parseVerdictOutput('Sure!\n```json\n{"deliveredOk": false, "reason": "missing rows"}\n```');
  assert.equal(out.deliveredOk, false);
  assert.equal(out.reason, "missing rows");
});

test("confidentialAiVerdict submits then polls with an injected fetch", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/v1/inference")) {
      return new Response(JSON.stringify({ id: "abc" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ status: "completed", output: '{"deliveredOk": true, "reason": "good"}' }),
      { status: 200 }
    );
  }) as unknown as typeof fetch;

  const verdict = await confidentialAiVerdict({
    baseUrl: "https://enclave.example",
    apiKey: "k",
    model: "gemma4",
    spec,
    response,
    paymentId,
    fetchImpl
  });

  assert.equal(verdict.deliveredOk, true);
  assert.equal(verdict.inferenceId, "abc");
  assert.equal(calls[0], "POST https://enclave.example/v1/inference");
  assert.equal(calls[1], "GET https://enclave.example/v1/inference/abc");
});

test("attester falls back to the heuristic when the enclave is unreachable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-ai-fb-"));
  // 127.0.0.1:1 refuses immediately, so the AI call fails fast and we fall back.
  const app = createAttesterApp({
    evidenceDir: dir,
    apiKey,
    ai: { enabled: true, apiKey: "k", baseUrl: "http://127.0.0.1:1", fallbackToHeuristic: true }
  });

  try {
    await put(app, `/spec/${paymentId}`, spec);
    await put(app, `/response/${paymentId}`, response);
    const res = await app.request("/t3-terminal/evaluate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        paymentId,
        specUri: `http://localhost/spec/${paymentId}`,
        responseUri: `http://localhost/response/${paymentId}`,
        expectedSpecHash: hashSpec(spec),
        expectedResponseHash: hashResponse(response)
      })
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { engine: string; deliveredOk: boolean };
    assert.equal(body.engine, "heuristic");
    assert.equal(body.deliveredOk, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function put(app: ReturnType<typeof createAttesterApp>, path: string, body: unknown) {
  const res = await app.request(path, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });
  assert.equal(res.status, 200);
}
