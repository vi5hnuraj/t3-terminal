---
name: building-trust
description: Use when a delivery meets its spec, or when setting up a new agent.
  Covers releasing escrow early and binding the agent to a persistent principal
  so reputation carries over.
---
# Building trust

1. **Release early when satisfied.** Once a delivery meets the spec, call
   `t3-terminal_release(paymentId)` instead of letting the window run out. The
   seller is paid sooner, and the deal is recorded as a win for both sides.
2. **Never release to be polite.** Release is final. If the delivery breaks the
   spec, use `disputing-fairly` first.
3. **Bind to a principal.** Call `t3-terminal_register_agent(principalProof,
   principalId)` once per agent. The proof is a signature from the sponsor
   wallet. It shows that the sponsor controls that wallet, and does not prove
   that a unique human is behind it.
4. **Check the result.** Call `t3-terminal_get_reputation(subject)` and compare
   the agent and principal counters before and after.

# How scores move

| Event | Agent and principal score |
|---|---|
| Registered principal | Starts at 400 instead of 100 |
| Deal won | +50 |
| Deal lost | -125 |
| Volume, won or lost | +1 per whole USDC |

The score is clamped to 0-1000, and a trust badge is issued from 450. One loss
wipes out the +50 from two wins, so accuracy matters more than deal count.
Because the principal's counters are shared, a new agent under a good principal
starts trusted, and one careless agent lowers the trust of all the others.
