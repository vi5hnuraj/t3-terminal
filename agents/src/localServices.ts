import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashResponse, hashSpec } from "@t3-terminal/sdk";
import type { Hex } from "viem";
import { SERVICE_CHILD_ENV_KEYS } from "./childEnv.js";
import { isHealthy, start, stop, waitForHttp } from "./proc.js";

export type AttesterVerdict = {
  deliveredOk: boolean;
  attestation: Hex;
  specHash: Hex;
  responseHash: Hex;
  engine?: string;
  reason?: string;
  receiptType?: string;
  signed?: boolean;
};

export type LocalDemoServices = {
  attesterBaseUrl: string;
  sellerBaseUrl: string;
  evaluate: (
    paymentId: string,
    expected?: { specHash: Hex; responseHash: Hex }
  ) => Promise<AttesterVerdict>;
  stop: () => Promise<void>;
};

export async function startLocalDemoServices(): Promise<LocalDemoServices> {
  const attesterBaseUrl = process.env.T3_TERMINAL_EVIDENCE_BASE_URL ?? "http://localhost:8787";
  const sellerBaseUrl = process.env.SELLER_BASE_URL ?? "http://localhost:4021";
  const children: ChildProcess[] = [];
  const attesterApiKey = ensureLocalAttesterKey();

  if (!(await isHealthy(`${attesterBaseUrl}/health`))) {
    children.push(
      start(
        "pnpm",
        ["--filter", "@t3-terminal/cre", "attester"],
        {
          T3_TERMINAL_ATTESTER_PORT: portFrom(attesterBaseUrl, "8787"),
          T3_TERMINAL_EVIDENCE_BASE_URL: attesterBaseUrl,
          T3_TERMINAL_ATTESTER_API_KEY: attesterApiKey
        },
        SERVICE_CHILD_ENV_KEYS
      )
    );
  }

  if (!(await isHealthy(`${sellerBaseUrl}/health`))) {
    children.push(
      start(
        "pnpm",
        ["--filter", "@t3-terminal/agents", "seller"],
        {
          SELLER_PORT: portFrom(sellerBaseUrl, "4021")
        },
        SERVICE_CHILD_ENV_KEYS
      )
    );
  }

  try {
    await Promise.all([
      waitForHttp(`${attesterBaseUrl}/health`),
      waitForHttp(`${sellerBaseUrl}/health`)
    ]);
    process.env.T3_TERMINAL_EVIDENCE_BASE_URL = attesterBaseUrl;
  } catch (error) {
    await stopChildren(children);
    throw error;
  }

  return {
    attesterBaseUrl,
    sellerBaseUrl,
    evaluate: (paymentId: string, expected?: { specHash: Hex; responseHash: Hex }) =>
      evaluate(attesterBaseUrl, paymentId, attesterApiKey, expected),
    stop: () => stopChildren(children)
  };
}

function ensureLocalAttesterKey(): string {
  const existing = process.env.T3_TERMINAL_ATTESTER_API_KEY?.trim();
  if (existing) return existing;
  const keyPath =
    process.env.T3_TERMINAL_LOCAL_ATTESTER_KEY_PATH ??
    resolve(dirname(fileURLToPath(import.meta.url)), "../.local-attester-key");
  try {
    const stored = readFileSync(keyPath, "utf8").trim();
    if (stored) {
      process.env.T3_TERMINAL_ATTESTER_API_KEY = stored;
      return stored;
    }
  } catch {
    // Generate a new local key below.
  }
  const generated = randomBytes(32).toString("hex");
  mkdirSync(dirname(keyPath), { recursive: true });
  if (!existsSync(keyPath)) writeFileSync(keyPath, `${generated}\n`, { mode: 0o600 });
  process.env.T3_TERMINAL_ATTESTER_API_KEY = generated;
  return generated;
}

async function stopChildren(children: ChildProcess[]) {
  for (const child of children.reverse()) {
    await stop(child);
  }
}

async function evaluate(
  attesterBaseUrl: string,
  paymentId: string,
  attesterApiKey: string,
  expected?: { specHash: Hex; responseHash: Hex }
): Promise<AttesterVerdict> {
  let specHash = expected?.specHash;
  let responseHash = expected?.responseHash;
  if (!specHash || !responseHash) {
    const [spec, delivery] = await Promise.all([
      fetchJson(`${attesterBaseUrl}/spec/${paymentId}`, attesterApiKey),
      fetchJson(`${attesterBaseUrl}/response/${paymentId}`, attesterApiKey)
    ]);
    specHash = hashSpec(spec);
    responseHash = hashResponse(delivery);
  }
  const response = await fetch(`${attesterBaseUrl}/t3-terminal/evaluate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${attesterApiKey}`
    },
    body: JSON.stringify({
      paymentId,
      specUri: `${attesterBaseUrl}/spec/${paymentId}`,
      responseUri: `${attesterBaseUrl}/response/${paymentId}`,
      expectedSpecHash: specHash,
      expectedResponseHash: responseHash
    })
  });
  if (!response.ok) throw new Error(`attester failed: ${response.status}`);
  return (await response.json()) as AttesterVerdict;
}

async function fetchJson(url: string, attesterApiKey: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${attesterApiKey}` }
  });
  if (!response.ok) throw new Error(`fetch failed ${response.status}: ${url}`);
  return response.json();
}

function portFrom(baseUrl: string, fallback: string): string {
  try {
    return new URL(baseUrl).port || fallback;
  } catch {
    return fallback;
  }
}
