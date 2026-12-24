import assert from "node:assert/strict";
import test from "node:test";
import {
  T3_SETTLEMENT_VERDICTS_ENABLED,
  assertContractVersionMatches,
  createCreditMeter,
  runConfidentialCheck
} from "../src/index.js";

test("T3 settlement verdicts are disabled and fail closed", async () => {
  assert.equal(T3_SETTLEMENT_VERDICTS_ENABLED, false);
  await assert.rejects(
    runConfidentialCheck({
      paymentId: `0x${"1".repeat(64)}`,
      specHash: `0x${"2".repeat(64)}`,
      responseHash: `0x${"3".repeat(64)}`
    }),
    /T3 settlement verdicts are disabled/
  );
});

test("contract version mismatch is rejected", () => {
  assert.doesNotThrow(() => assertContractVersionMatches("0.1.0", "0.1.0"));
  assert.throws(
    () => assertContractVersionMatches("9.9.9", "0.1.0"),
    /T3 contract version mismatch/
  );
  assert.throws(() => assertContractVersionMatches("0.1.0", ""), /actual contract version is empty/);
});

test("credit meter serializes concurrent measurements", async () => {
  let balance = 1_000;
  let active = 0;
  let maxActive = 0;
  const measure = createCreditMeter(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return balance;
  });

  const operation = async (cost: number) => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    balance -= cost;
    return cost;
  };

  const [first, second] = await Promise.all([
    measure(() => operation(40)),
    measure(() => operation(60))
  ]);

  assert.equal(maxActive, 1);
  assert.equal(first.delta + second.delta, 100);
  assert.equal(balance, 900);
});

test("credit meter throws instead of reporting zero when balance read fails", async () => {
  const failed = createCreditMeter(async () => {
    throw new Error("balance unavailable");
  });
  await assert.rejects(() => failed(async () => "ok"), /balance unavailable/);

  const invalid = createCreditMeter(async () => Number.NaN);
  await assert.rejects(() => invalid(async () => "ok"), /credit balance read failed/);
});

test("credit meter does not report a negative delta", async () => {
  const values = [100, 120];
  const measure = createCreditMeter(async () => values.shift() ?? 120);
  const result = await measure(async () => "done");
  assert.equal(result.delta, 0);
});
