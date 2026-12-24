import {
  createArcClient,
  loadT3TerminalAddresses,
  readDeal,
  readReputation,
  type DealStatus
} from "@t3-terminal/sdk";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildProcess } from "node:child_process";
import type { Address, Hex, PublicClient } from "viem";
import { runBuyer, type BuyerMode } from "./buyer.js";
import { loadDotEnvIntoProcess } from "./env.js";
import { SERVICE_CHILD_ENV_KEYS } from "./childEnv.js";
import { startLocalDemoServices } from "./localServices.js";
import { start, stop } from "./proc.js";

loadDotEnvIntoProcess();

const mode: BuyerMode = process.argv[2] === "bad" ? "bad" : "honest";
const expectedStatus: DealStatus = mode === "bad" ? "refunded" : "released";
const timeoutMs = Number(process.env.T3_TERMINAL_LIVE_RESOLUTION_TIMEOUT_MS ?? 600_000);
const addresses = loadT3TerminalAddresses();
if (!addresses.escrow || !addresses.reputation) {
  throw new Error("T3_TERMINAL_ESCROW_ADDRESS and REPUTATION_ADDRESS required");
}

const services = await startLocalDemoServices();
const mirror =
  process.env.T3_TERMINAL_LIVE_SKIP_MIRROR === "1"
    ? undefined
    : start(
        "pnpm",
        ["--filter", "@t3-terminal/agents", "mirror"],
        {},
        SERVICE_CHILD_ENV_KEYS
      );
try {
  if (mirror) await waitForMirror(mirror);
  const run = await runBuyer(mode);
  const paymentId = run.purchase.paymentId as Hex;
  const client = createArcClient(process.env.ARC_RPC_URL) as unknown as PublicClient;
  const deal = await waitForStatus(client, addresses.escrow, paymentId, expectedStatus);
  const [sellerReputation, buyerReputation] = await Promise.all([
    readReputation(client, addresses.reputation, deal.sellerAgent),
    readReputation(client, addresses.reputation, deal.buyerAgent)
  ]);

  console.log(
    JSON.stringify(
      {
        mode,
        paymentId,
        status: deal.status,
        deal,
        sellerReputation,
        buyerReputation,
        activity: run.activity
      },
      bigintReplacer,
      2
    )
  );
  await sleep(Number(process.env.T3_TERMINAL_LIVE_MIRROR_SETTLE_MS ?? 15_000));
} finally {
  if (mirror) await stop(mirror);
  await services.stop();
}

async function waitForStatus(
  client: PublicClient,
  escrow: Address,
  paymentId: Hex,
  expected: DealStatus
) {
  const started = Date.now();
  let lastStatus: DealStatus | undefined;
  while (Date.now() - started < timeoutMs) {
    const deal = await readDeal(client, escrow, paymentId);
    if (deal.status !== lastStatus) {
      console.error(`deal ${paymentId}: ${deal.status}`);
      lastStatus = deal.status;
    }
    if (deal.status === expected) return deal;
    await sleep(2_000);
  }
  throw new Error(`deal ${paymentId} did not reach ${expected} within ${timeoutMs}ms`);
}

function bigintReplacer(_: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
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
