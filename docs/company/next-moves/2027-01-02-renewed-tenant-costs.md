## 2027-01-02 — A tenant who renewed mid-year gets one yearly cost statement

**What was wrong.** Renewing a lease makes a second lease, and a shared-cost (CAM) statement looked at one lease only. So a shop that was there all twelve months, and renewed in July on the same terms, was refused its year on both leases. The advice was to use shorter pools. A lease with a base-year stop was refused those too, so its statement could not be made at all.

**What changed.**
- A lease and its renewals are settled as one when no day is missing and every CAM term the sum uses is the same on each: lease type, share, base-year stop and unit, and the rented area when the share comes from it. The stop is taken once for the year.
- What was billed for CAM is added up over all of those leases. When the ledger has CAM charges on some of them and none on another, it asks for the billed total first, so months billed elsewhere are not billed again.
- It is one statement, whichever lease it is made from, also when both are pressed at once. It is kept under the last lease of the period, and shown on each of the tenant's leases. A statement made before the renewal is replaced, not joined by a second one.
- It can be deleted from any of those leases. The rule that one expense is billed once now looks across them as well.
- When a term changed or days are missing, it is still refused, and the message names the term, before and after, or the days.
- The statement lists the lease dates it covers. Pax finds it from any of the leases.

**Proof.** The real renewal and statement routes on a real database: a changed share, lease type, area, stop and unit, missing days, two renewals in one year, another account's lease, both pressed at once, a renewal during the save, and undoing. 30 deliberate breaks each fail a test. The tests around it: 1968 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A statement still posts no charge or credit, as before. The landlord sends it and bills the difference themselves.
- A period with two sets of terms is not split. Use one pool for each part. A lease with a base-year stop has no such way out, because its stop is a yearly figure.
- If CAM charges are on the ledger for only some months, the statement counts those as all that was billed. That was so before. It is asked about only when one of the tenant's leases has none at all.
- Two different pools that share an expense, settled at the very same moment, can still both be saved.
