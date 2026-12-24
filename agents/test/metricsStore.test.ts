import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendMetricsEvent,
  readMetrics,
  readMetricsEvents,
  type MetricsEvent
} from "../src/metricsStore.js";

test("concurrent metric writes do not lose or corrupt events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-terminal-metrics-"));
  const previous = process.env.T3_TERMINAL_METRICS_PATH;
  process.env.T3_TERMINAL_METRICS_PATH = join(dir, "metrics.jsonl");

  try {
    const events: MetricsEvent[] = Array.from({ length: 20 }, (_, index) => ({
      runId: `run-${index}`,
      preset: index === 0 ? "confidential" : "honest",
      did: `did:t3n:test-${index}`,
      paymentId: `0x${index.toString(16).padStart(64, "0")}`,
      verdict: "meets-spec",
      escrowStatus: index === 0 ? "held" : "released",
      creditChargeDelta: index === 0 ? 999 : index === 1 ? 10 : 0,
      creditMeasured: index !== 0,
      timestamp: new Date().toISOString(),
      specHash: `0x${"1".repeat(64)}`,
      responseHash: `0x${"2".repeat(64)}`
    }));

    await Promise.all(events.map((event) => appendMetricsEvent(event)));
    const stored = await readMetricsEvents();
    assert.equal(stored.length, 20);
    assert.equal(new Set(stored.map((event) => event.runId)).size, 20);

    const snapshot = await readMetrics();
    assert.equal(snapshot.t3CreditsConsumed, 10);
    assert.equal(snapshot.confidentialVerificationsRun, 1);
    assert.equal(snapshot.escrowsReleased, 19);
  } finally {
    if (previous === undefined) delete process.env.T3_TERMINAL_METRICS_PATH;
    else process.env.T3_TERMINAL_METRICS_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
