## 2027-01-01 — A rent step stays once rent was charged with it, and asking Pax again isn't past your limit

**What was wrong.** Two small rules shipped earlier today had a gap each, found by audit.
- A rent step could still be removed after rent was charged with it, if a later step that sets the rent was typed after that charge. The ledger then held a rent nobody could explain.
- Asking Pax a second time for a batch that already waits for a tap was refused as past the daily limit. The waiting batch itself was what filled the limit.

**What changed.**
- A later step excuses an earlier one only for rent charged after that later step was there.
- Asking again for exactly what already waits hands back the one that waits, and counts nothing new. This holds for every daily limit on asks.
- Two more tests. Saving your own Twilio login twice at the same moment keeps both saves, in turn. A late fee on a tenant's share is never worked out on more than the charge still owes.

**Proof.** The new cases run through the real code on a real database. Nine deliberate breaks each fail a test. The tests around it: 1842 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A step typed again for the same month keeps the day it was first typed. If it was a percentage and became a set rent after a charge, it still counts as having been there.
- Two different batches asked for at the very same moment can each fit the limit and together pass it.
