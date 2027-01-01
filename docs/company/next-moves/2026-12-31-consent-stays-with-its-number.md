## 2026-12-31 — Consent to call or text stays with the number it was given for

**What was wrong.** When a lead's phone number was changed, their consent stayed on the record with its date and source. The new number then counted as consented in writing, on the old number's evidence, so a marketing text could go to someone who had never agreed. A number filled in later by a skip trace or a merge was treated the same way. A tenant's texting consent carried over too. Separately, a lease could go live with nobody on it if its only tenant was taken off at the moment it was activated. The audit of 1806 found the tenant half and the lease.

**What changed.**
- Changing a lead's number takes the consent, its date and its source off the lead, whoever makes the change: the lead form, the public API, a skip trace, a workflow, a bulk edit or a merge.
- Writing the same number another way, such as adding +1, changes nothing.
- Consent given in the same edit counts from today, as the operator's word. That allows a call, not a marketing text.
- A do-not-contact stays when the number changes. A later START can't bring back consent that was given for another number.
- The lead form says the consent was for the old number before you save. The tenant form takes the tick off when the number changes, says why, and puts it back if you put the number back.
- Activating a lease holds it while the tenants are counted, as taking a tenant off already does.

**Proof.** The real routes and repository are tested over a real database, and both forms are tested as rendered. 17 deliberate breaks, all caught. The tests around it: 1576 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Leads and tenants whose number was changed before this keep the consent they have. Nothing on the record says which number it was given for.
- When a merge brings over the duplicate's number, the duplicate's own consent for it is not brought over, as before.
- The consent history doesn't get a line of its own when a number change takes consent off. For an edit made on the lead form, the audit log keeps the values before and after.
