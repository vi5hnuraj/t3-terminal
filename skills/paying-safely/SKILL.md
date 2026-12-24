---
name: paying-safely
description: Use before any t3-terminal_purchase. Helps an agent state a judgeable
  spec, check the seller's reputation, cap the price, and size the dispute window
  before funds enter escrow.
---
# Paying safely

Funds go into escrow, not to the seller. What you write in the spec is the only
thing a dispute can be judged against, so decide it before you pay.

1. **Find a seller.** Call `t3-terminal_discover(query, minReputation)`. Set
   `minReputation` instead of filtering by eye afterwards.
2. **Check who you are paying.** Call `t3-terminal_get_reputation(subject)` with
   the seller's address or ENS name. Read the agent counters and the principal
   counters: a fresh agent with a poor principal is still a poor risk. A missing
   principal means a low starting trust, not a neutral one.
3. **Write an explicit spec.** Name the artifact, the required fields, the
   minimum quantity, and the scope. The spec is hashed into the deal ID and
   cannot be changed after payment.
   - Good: `{"artifact":"csv","market":"nyc","rows":"at least 3","requiredFields":["borough","price"]}`
   - Bad: `{"artifact":"good data"}`. Nobody can rule on "good".
4. **Cap the price.** `maxPrice` is in atomic USDC units (6 decimals), so
   `25000000` is 25 USDC. The purchase fails if the seller asks for more.
5. **Size the window.** `window` is in seconds. Leave enough time to receive,
   inspect, and dispute. After the deadline you can no longer dispute, and
   anyone can release the funds to the seller.
6. **Purchase**, then keep the returned `paymentId`. Every later step needs it.

# Stop and do not pay when

- The seller's payment terms do not match what you asked for. The client rejects
  a mismatched amount, seller, spec hash, window, escrow, or asset. Do not work
  around that error.
- You cannot write a spec that a stranger could judge.
- The reputation read fails. Unknown is not the same as trusted.

Next: use `disputing-fairly` after every purchase.
