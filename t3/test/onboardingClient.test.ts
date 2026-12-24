import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  classifyProbeError,
  classifyProbeSuccess,
  getCreditBalance,
  getOrCreateVisitorDid,
  verifyT3ContractVersion,
  type LiveT3Sdk
} from "../src/index.js";
import * as publicApi from "../src/index.js";

test("probe classification confirms denial only for HTTP 403 function_not_delegated", () => {
  assert.deepEqual(classifyProbeError({ httpStatus: 403, reason: "function_not_delegated" }), {
    outcome: "confirmed_denied",
    httpStatus: 403,
    reason: "function_not_delegated"
  });

  for (const error of [
    { httpStatus: 402, reason: "insufficient_credit" },
    { httpStatus: 403, reason: "insufficient_credit" },
    { httpStatus: 403, reason: "other_denial" },
    { httpStatus: 500, reason: "internal_error" },
    { message: "network timeout" }
  ]) {
    const result = classifyProbeError(error);
    assert.notEqual(result.outcome, "confirmed_denied");
    assert.equal(result.outcome, "inconclusive");
  }
  assert.equal(classifyProbeSuccess().outcome, "succeeded");
});

test("public exports contain no raw mutation client or gated bridge factory", () => {
  const forbidden = /GatedLiveBridge|LiveOnboardingT3|createDefaultLiveT3Sdk|createGatedLiveBridge|BridgeAuthorizer/;
  assert.equal("LiveOnboardingT3" in publicApi, false);
  assert.equal("createDefaultLiveT3Sdk" in publicApi, false);
  assert.equal("createGatedLiveBridge" in publicApi, false);
  for (const key of Object.keys(publicApi)) {
    assert.doesNotMatch(key, forbidden);
  }
});

test("legacy T3 helpers fail closed regardless of environment flags", async () => {
  const saved = process.env;
  try {
    process.env = {
      ...saved,
      T3_TERMINAL_T3_BACKEND: "live",
      T3_TERMINAL_T3_LIVE_ENABLED: "1"
    };
    await assert.rejects(() => getOrCreateVisitorDid("visitor"), /legacy ungated T3 operations are not available/);
    await assert.rejects(() => verifyT3ContractVersion(), /legacy ungated T3 operations are not available/);
    await assert.rejects(() => getCreditBalance(), /legacy ungated T3 operations are not available/);
  } finally {
    process.env = saved;
  }
});

test("package exports expose only the root entrypoint", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    exports?: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(pkg.exports ?? {}), ["."]);
});

test("generated t3 output contains no raw mutation wrapper", () => {
  const distFile = fileURLToPath(new URL("../dist/onboardingClient.js", import.meta.url));
  if (existsSync(distFile)) {
    const output = readFileSync(distFile, "utf8");
    assert.doesNotMatch(output, /class LiveOnboardingT3|createDefaultLiveT3Sdk/);
  }
  // Type shape is exported for the trusted agents adapter only.
  const sdkTypeShape: Partial<LiveT3Sdk> = {};
  assert.equal(typeof sdkTypeShape, "object");
});
