import assert from "node:assert/strict";
import test from "node:test";
import { evidenceUri } from "../src/evidence.js";

const paymentId = "0x1111111111111111111111111111111111111111111111111111111111111111";

test("builds evidence URIs that match the attester routes", () => {
  assert.equal(
    evidenceUri("https://evidence.example/", "spec", paymentId),
    `https://evidence.example/spec/${paymentId}`
  );
  assert.equal(
    evidenceUri("https://evidence.example", "response", paymentId),
    `https://evidence.example/response/${paymentId}`
  );
});
