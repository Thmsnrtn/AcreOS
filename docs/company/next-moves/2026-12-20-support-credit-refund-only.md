## 2026-12-20 — Cloud lane: support credits return only what a failed action cost

**Founder decision 2026-12-20** (Tom, in the cloud-lane chat, taking the recommendation): a support credit returns only what a failed platform action consumed. It is never a flat goodwill gesture the support pass chooses.

**What changed.** `supportBrain`'s `issue_courtesy_credit` playbook step used to add 100–200¢ on the model's own judgment, tied to no charge. That was a price decision made by a model, and farmable one case at a time (fraud lens FRAUD-010).

Built against the code, the refund-only version has nothing to refund through this step:
- Failures the platform detects are already refunded where they fail: undelivered Pax turns (`paxTurnFunding`), failed sends (`routes-campaigns`) and credit-pool refunds (`creditPool`).
- The ledger records no "failed but not refunded" charge this step could point at.

So the step now adds nothing. It records the refusal (`credit_adjustment`, amount 0, `success: false`) and fails, and a failed playbook step hands the case to a person through the playbook's failure path.

**Gates.**
- `tests/unit/supportCreditRefundOnly.test.ts` drives the real `executeAction` with any params, including `maxCents` 100000. It was red 6/6 on main's code. Four product-code mutations each turned it red: restoring the grant, granting as type `refund`, reporting success, recording a non-zero amount.
- `creditGrantPathsAreBounded` rule C no longer allows `support_credit` as an `addCredits` type, so a new goodwill grant fails there by name.
- `ESCALATION_THRESHOLDS.maxCreditAdjustment` had no reader left and is removed.

**Open, for a future session.** If customers report charges that failed without an automatic refund, the real fix is at the charge site: refund where the failure is detected. That keeps this step a refusal. If a per-charge refund from support is wanted later, it needs a recorded failure to point at, and that is a ledger change, not a support-step change.
