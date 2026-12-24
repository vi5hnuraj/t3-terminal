import {
  createArcClient,
  loadT3TerminalAddresses,
  readDeal,
  readReputation,
  type DealStatus
} from "@t3-terminal/sdk";
import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Address, Hex, PublicClient } from "viem";
import { runBuyer, type BuyerMode, type BuyerRunResult } from "./buyer.js";
import { SERVICE_CHILD_ENV_KEYS } from "./childEnv.js";
import { loadDotEnvIntoProcess } from "./env.js";
import { isHealthy, start, stop, waitForHttp } from "./proc.js";

loadDotEnvIntoProcess();

type ScenarioResult = {
  service: "good" | "bad";
  baseUrl: string;
  paymentId: Hex;
  filedDispute: boolean;
  statusAfterAgent: DealStatus;
  finalStatus: DealStatus;
  refundResolved: boolean;
  deal: Awaited<ReturnType<typeof readDeal>>;
  sellerReputation: Awaited<ReturnType<typeof readReputation>>;
  buyerReputation: Awaited<ReturnType<typeof readReputation>>;
  activity: BuyerRunResult["activity"];
};

const goodBaseUrl = process.env.T3_TERMINAL_GOOD_SELLER_BASE_URL ?? "http://127.0.0.1:4021";
const badBaseUrl = process.env.T3_TERMINAL_BAD_SELLER_BASE_URL ?? "http://127.0.0.1:4022";
const attesterBaseUrl = process.env.T3_TERMINAL_EVIDENCE_BASE_URL ?? "http://127.0.0.1:8787";
const statusTimeoutMs = Number(process.env.T3_TERMINAL_LIVE_RESOLUTION_TIMEOUT_MS ?? 600_000);
const refundTimeoutMs = Number(process.env.T3_TERMINAL_LIVE_REFUND_TIMEOUT_MS ?? 120_000);
const keepServicesAlive = process.env.T3_TERMINAL_LIVE_KEEP_SERVICES_ALIVE !== "0";
const addresses = loadT3TerminalAddresses();

if (!addresses.escrow || !addresses.reputation) {
  throw new Error("T3_TERMINAL_ESCROW_ADDRESS and REPUTATION_ADDRESS required");
}

const children: ChildProcess[] = [];
const client = createArcClient(process.env.ARC_RPC_URL) as unknown as PublicClient;

try {
  await startServices();
  const mirror =
    process.env.T3_TERMINAL_LIVE_SKIP_MIRROR === "1"
      ? undefined
      : start(
          "pnpm",
          ["--filter", "@t3-terminal/agents", "mirror"],
          {},
          SERVICE_CHILD_ENV_KEYS
        );
  if (mirror) {
    children.push(mirror);
    await waitForMirror(mirror);
  }

  const good = await runScenario("good", "honest", goodBaseUrl);
  const bad = await runScenario("bad", "bad", badBaseUrl);

  console.log(
    JSON.stringify(
      {
        services: {
          good: `${goodBaseUrl}/data`,
          bad: `${badBaseUrl}/data`,
          attester: attesterBaseUrl
        },
        good,
        bad
      },
      bigintReplacer,
      2
    )
  );

  await sleep(Number(process.env.T3_TERMINAL_LIVE_MIRROR_SETTLE_MS ?? 15_000));
  if (keepServicesAlive && children.length > 0) {
    console.error("live demo complete; services are still running. Press Ctrl-C to stop them.");
    await waitForShutdown();
  }
} finally {
  for (const child of children.reverse()) {
    await stop(child);
  }
}

async function startServices() {
  if (!(await isHealthy(`${attesterBaseUrl}/health`))) {
    children.push(
      start(
        "pnpm",
        ["--filter", "@t3-terminal/cre", "attester"],
        {
          T3_TERMINAL_ATTESTER_PORT: portFrom(attesterBaseUrl, "8787"),
          T3_TERMINAL_EVIDENCE_BASE_URL: attesterBaseUrl
        },
        SERVICE_CHILD_ENV_KEYS
      )
    );
  }

  if (!(await isHealthy(`${goodBaseUrl}/health`))) {
    children.push(
      start(
        "pnpm",
        ["--filter", "@t3-terminal/agents", "seller"],
        {
          SELLER_PORT: portFrom(goodBaseUrl, "4021"),
          SELLER_MODE: "good"
        },
        SERVICE_CHILD_ENV_KEYS
      )
    );
  }

  if (!(await isHealthy(`${badBaseUrl}/health`))) {
    children.push(
      start(
        "pnpm",
        ["--filter", "@t3-terminal/agents", "seller"],
        {
          SELLER_PORT: portFrom(badBaseUrl, "4022"),
          SELLER_MODE: "bad"
        },
        SERVICE_CHILD_ENV_KEYS
      )
    );
  }

  await Promise.all([
    waitForHttp(`${attesterBaseUrl}/health`),
    waitForHttp(`${goodBaseUrl}/health`),
    waitForHttp(`${badBaseUrl}/health`)
  ]);
  process.env.T3_TERMINAL_EVIDENCE_BASE_URL = attesterBaseUrl;
}

async function runScenario(
  service: "good" | "bad",
  mode: BuyerMode,
  baseUrl: string
): Promise<ScenarioResult> {
  console.error(`running buyer agent against ${service} service at ${baseUrl}/data`);
  const previous = snapshotEnv();
  Object.assign(process.env, {
    SELLER_BASE_URL: baseUrl,
    SELLER_X402_ENDPOINT: `${baseUrl}/data`,
    // Keep discovery pointed at the server under test, not the single ENS x402 endpoint.
    ENS_PUBLIC_RESOLVER_ADDRESS: ""
  });

  try {
    const run = await runBuyer(mode, {
      onActivity: (activity) =>
        console.error(`[${service}] ${activity.phase} ${activity.tool}: ${activity.detail}`)
    });
    const paymentId = run.purchase.paymentId as Hex;
    const statusAfterAgent =
      service === "bad"
        ? await waitForStatus(paymentId, "disputed", statusTimeoutMs)
        : await waitForStatus(paymentId, "released", statusTimeoutMs);
    const finalStatus =
      service === "bad"
        ? await waitForOptionalStatus(paymentId, "refunded", refundTimeoutMs)
        : statusAfterAgent;
    const deal = await readDeal(client, addresses.escrow as Address, paymentId);
    const [sellerReputation, buyerReputation] = await Promise.all([
      readReputation(client, addresses.reputation as Address, deal.sellerAgent),
      readReputation(client, addresses.reputation as Address, deal.buyerAgent)
    ]);

    return {
      service,
      baseUrl,
      paymentId,
      filedDispute: service === "bad",
      statusAfterAgent,
      finalStatus,
      refundResolved: finalStatus === "refunded",
      deal,
      sellerReputation,
      buyerReputation,
      activity: run.activity
    };
  } finally {
    restoreEnv(previous);
  }
}

async function waitForStatus(paymentId: Hex, expected: DealStatus, timeoutMs: number) {
  const started = Date.now();
  let lastStatus: DealStatus | undefined;
  while (Date.now() - started < timeoutMs) {
    const deal = await readDeal(client, addresses.escrow as Address, paymentId);
    if (deal.status !== lastStatus) {
      console.error(`deal ${paymentId}: ${deal.status}`);
      lastStatus = deal.status;
    }
    if (deal.status === expected) return deal.status;
    await sleep(2_000);
  }
  throw new Error(`deal ${paymentId} did not reach ${expected} within ${timeoutMs}ms`);
}

async function waitForOptionalStatus(paymentId: Hex, expected: DealStatus, timeoutMs: number) {
  const started = Date.now();
  let lastStatus: DealStatus | undefined;
  while (Date.now() - started < timeoutMs) {
    const deal = await readDeal(client, addresses.escrow as Address, paymentId);
    if (deal.status !== lastStatus) {
      console.error(`deal ${paymentId}: ${deal.status}`);
      lastStatus = deal.status;
    }
    if (deal.status === expected) return deal.status;
    await sleep(2_000);
  }
  return lastStatus ?? (await readDeal(client, addresses.escrow as Address, paymentId)).status;
}

async function waitForMirror(child: ChildProcess) {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("reputation mirror did not finish initial ENS sync")),
      Number(process.env.T3_TERMINAL_LIVE_MIRROR_READY_TIMEOUT_MS ?? 120_000)
    );
    const onData = (chunk: Buffer) => {
      if (!chunk.toString().includes("initial mirror complete")) return;
      clearTimeout(timeout);
      child.stderr?.off("data", onData);
      resolve();
    };
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`reputation mirror exited before initial sync: ${code}`));
    });
  });
}

async function waitForShutdown() {
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

function snapshotEnv() {
  return {
    SELLER_BASE_URL: process.env.SELLER_BASE_URL,
    SELLER_X402_ENDPOINT: process.env.SELLER_X402_ENDPOINT,
    ENS_PUBLIC_RESOLVER_ADDRESS: process.env.ENS_PUBLIC_RESOLVER_ADDRESS
  };
}

function restoreEnv(previous: ReturnType<typeof snapshotEnv>) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function portFrom(baseUrl: string, fallback: string): string {
  try {
    return new URL(baseUrl).port || fallback;
  } catch {
    return fallback;
  }
}

function bigintReplacer(_: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}
