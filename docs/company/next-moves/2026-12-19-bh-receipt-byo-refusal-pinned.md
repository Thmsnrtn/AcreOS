## 2026-12-19 — Buy-and-hold walk pins the provisioned rent receipt's BYO refusal

**What shipped (draft PR, cloud lane):** the follow-up pin named in `2026-12-18-self-test-walk-cures.md`.
- BH-2 provisions `tpl_landlord_rent_received_receipt`, which emails the tenant on every `rent.received`. The tenant is a counterparty, and counterparty mail goes out only under the org's own connected identity (founder decision 2026-07-17). The walk org connects none.
- The walk's `record-payment` leg now reads that receipt's own run for the payment it records. It requires:
  - exactly one run for that payment;
  - the email step `unavailable`, with `emailSent: false` and the connect-your-email reason;
  - the in-app notice step `completed`;
  - the run ending `completed_with_gaps`, never `completed`.
- On staging the receipt must be in the provisioning manifest. An empty manifest there fails, so the leg cannot pass over nothing. The rehearsal provisions no templates, records `{ provisioned: false }`, and the harness pins that shape.

**Proof:**
- `tests/unit/buyAndHoldReceiptByoRefusal.test.ts`, 24 tests. The leg runs against a fake walk context. Three of the cases feed it the run the REAL engine produces for the REAL template:
  - no identity → passes;
  - a real send → fails;
  - a compliance refusal → fails.
- Mutations of the leg, all red: dropping the staging-must-provision clause, accepting a completed email, dropping the run-status check, removing the call, dropping the payment filter, and dropping the reason check (the last one only after I added a wrong-reason case; with only an empty reason it survived).
- The real-database rehearsal `tests/journey/buy-and-hold.harness.test.ts` passes.

**Where it stops:** only the next nightly staging walk proves the leg end to end against staging's real email rail. If staging ever gives the walk org a sending identity, or the counterparty lane falls back to the platform sender, the leg goes red. That is the point of it.
