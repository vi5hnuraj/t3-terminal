import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type PresetName = "honest" | "bad" | "confidential";

export type MetricsEvent = {
  runId: string;
  preset: PresetName;
  did: string;
  paymentId: string;
  verdict: string;
  escrowStatus: string;
  creditChargeDelta: number;
  creditMeasured?: boolean;
  timestamp: string;
  specHash?: string;
  responseHash?: string;
  buyerDid?: string;
  sellerDid?: string;
  verifierDid?: string;
};

export type MetricsSnapshot = {
  generatedAt: string;
  uniqueDids: number;
  confidentialVerificationsRun: number;
  escrowsReleased: number;
  escrowsRefunded: number;
  t3CreditsConsumed: number;
  t3CreditsUnit: string;
  source: "persisted-demo-store";
};

export type ProofSummary = {
  paymentId: string;
  verdict: string;
  status: string;
  specHash: string;
  responseHash: string;
  buyerDid: string;
  sellerDid: string;
  verifierDid: string;
  timestamp: string;
  shareText: string;
};

const here = dirname(fileURLToPath(import.meta.url));
const defaultPath = resolve(here, "../.metrics.jsonl");

export function metricsPath(): string {
  return process.env.T3_TERMINAL_METRICS_PATH ?? defaultPath;
}

let metricsLock: Promise<unknown> = Promise.resolve();

function withMetricsLock<T>(operation: () => Promise<T>): Promise<T> {
  const next = metricsLock.then(operation, operation);
  metricsLock = next.catch(() => undefined);
  return next;
}

export async function appendMetricsEvent(event: MetricsEvent): Promise<void> {
  return withMetricsLock(async () => {
    const path = metricsPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(event)}\n`, "utf8");
  });
}

export async function readMetricsEvents(): Promise<MetricsEvent[]> {
  return withMetricsLock(async () => {
    try {
      const text = await readFile(metricsPath(), "utf8");
      const events: MetricsEvent[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as MetricsEvent);
        } catch {
          // Skip malformed lines; each line is an independent event.
        }
      }
      return events;
    } catch {
      return [];
    }
  });
}

export function summarizeMetrics(events: MetricsEvent[]): MetricsSnapshot {
  const dids = new Set<string>();
  let confidentialVerificationsRun = 0;
  let escrowsReleased = 0;
  let escrowsRefunded = 0;
  let t3CreditsConsumed = 0;

  for (const event of events) {
    if (event.did) dids.add(event.did);
    if (event.preset === "confidential" && event.verdict) confidentialVerificationsRun += 1;
    if (event.escrowStatus === "released") escrowsReleased += 1;
    if (event.escrowStatus === "refunded") escrowsRefunded += 1;
    if (event.creditMeasured !== false && Number.isFinite(event.creditChargeDelta)) {
      t3CreditsConsumed += event.creditChargeDelta;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    uniqueDids: dids.size,
    confidentialVerificationsRun,
    escrowsReleased,
    escrowsRefunded,
    t3CreditsConsumed,
    t3CreditsUnit: "base units (1 credit = 1000000)",
    source: "persisted-demo-store"
  };
}

export async function readMetrics(): Promise<MetricsSnapshot> {
  return summarizeMetrics(await readMetricsEvents());
}

export async function readProof(paymentId: string): Promise<ProofSummary | undefined> {
  const events = await readMetricsEvents();
  const match = [...events]
    .reverse()
    .find((event) => event.paymentId.toLowerCase() === paymentId.toLowerCase());
  if (!match) return undefined;
  return buildProof(match);
}

export function buildProof(event: MetricsEvent): ProofSummary {
  const proof = {
    paymentId: event.paymentId,
    verdict: event.verdict,
    status: event.escrowStatus,
    specHash: event.specHash ?? "",
    responseHash: event.responseHash ?? "",
    buyerDid: event.buyerDid ?? "",
    sellerDid: event.sellerDid ?? "",
    verifierDid: event.verifierDid ?? "",
    timestamp: event.timestamp
  };
  return { ...proof, shareText: buildShareText(proof) };
}

export function buildShareText(proof: {
  paymentId: string;
  verdict: string;
  status: string;
  specHash: string;
  responseHash: string;
  buyerDid: string;
  sellerDid: string;
  verifierDid: string;
}): string {
  const settled = proof.status === "released" || proof.status === "refunded";
  const parts = [
    `T3 Terminal ${settled ? "settled" : "recorded"} a delivery on Arc: ${proof.verdict} (${proof.status}).`,
    `deal ${short(proof.paymentId)}`,
    proof.specHash ? `spec ${short(proof.specHash)}` : "",
    proof.responseHash ? `response ${short(proof.responseHash)}` : "",
    proof.verifierDid ? `verified by ${shortDid(proof.verifierDid)}` : "",
    "@terminal3io"
  ].filter(Boolean);
  return parts.join(" | ");
}

function short(value: string): string {
  if (!value) return "";
  if (value.length <= 14) return value;
  return `${value.slice(0, 8)}...${value.slice(-6)}`;
}

function shortDid(did: string): string {
  return `${did.slice(0, 16)}...${did.slice(-6)}`;
}
