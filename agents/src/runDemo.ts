import { runBuyer, type BuyerMode } from "./buyer.js";
import { startLocalDemoServices } from "./localServices.js";

const mode: BuyerMode = process.argv[2] === "bad" ? "bad" : "honest";
const services = await startLocalDemoServices();

try {
  const run = await runBuyer(mode);
  const verdict = await services.evaluate(run.purchase.paymentId);
  const expected = mode === "honest";
  if (verdict.deliveredOk !== expected) {
    throw new Error(`attester verdict mismatch: expected ${expected}, got ${verdict.deliveredOk}`);
  }

  console.log(
    JSON.stringify(
      {
        mode,
        paymentId: run.purchase.paymentId,
        status: run.purchase.status,
        outcome: run.outcome,
        attester: verdict
      },
      null,
      2
    )
  );
} finally {
  await services.stop();
}
