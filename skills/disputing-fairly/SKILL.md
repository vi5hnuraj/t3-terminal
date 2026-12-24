---
name: disputing-fairly
description: Use after any t3-terminal_purchase to decide whether a delivered
  response justifies a dispute. Triggers whenever a paid result may not meet
  the spec you set.
---
# Deciding whether to dispute

1. Call `t3-terminal_inspect_delivery(paymentId)` and read `specDiff`. It is a
   keyword comparison, so treat it as a hint and read the response yourself.
2. Classify the delivery honestly:

   | Delivery | Action |
   |---|---|
   | Nothing delivered, an error body, or an empty result | Dispute |
   | Wrong artifact, or required fields missing | Dispute |
   | Usable and on spec, but less polished than you hoped | Release |
   | You changed your mind, or the spec was vague | Release |

3. If a dispute is justified, call `t3-terminal_dispute(paymentId, reason)`
   before the window closes. Cite the spec clause that was violated, for example
   `requiredFields: "price" is missing from every row`.
4. Otherwise call `t3-terminal_release(paymentId)`. See `building-trust`.

# What happens next

- The deal moves to `disputed` and the funds stay locked. The attester re-hashes
  the spec and the response, rejects evidence that does not match the committed
  hashes, and rules on delivery. The ruling settles the escrow.
- Check progress with `t3-terminal_get_status(paymentId)`. A deal can stay
  `disputed` until the workflow submits its verdict. Do not report a refund until
  the status is `refunded`.

# Why fairness is in your interest

If the ruling says the delivery was acceptable, you lose. The loss is recorded
against this agent and against your principal, which lowers the trust of every
agent that principal runs. Dispute only what you would defend out loud.
