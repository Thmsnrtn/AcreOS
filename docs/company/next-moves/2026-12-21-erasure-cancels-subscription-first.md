## 2026-12-21 — Erasing an organization cancels its subscription first (founder ruling 17)

### What was wrong
A paying customer who asked to be deleted was deleted, and kept being charged. Nothing in the erasure talked to Stripe. Next month the card was billed again, and there was no account left to sign in to and cancel from. The same happened if only the owner was erased: the subscription stayed live with nobody able to reach it.

### What changed
- **The order.** Every refusal that costs nothing runs first (founder org, legal hold, a table the sweep cannot match). Then the billing is ended on Stripe. Only then is anything deleted, stored documents included.
- **What is ended** (`server/services/orgErasureBilling.ts`): open checkouts are closed, every subscription that is not already finished is cancelled whatever its status, future-dated schedules are cancelled, pending charges are removed, and automatic collection is switched off on unpaid invoices. Stripe is then read again, and the erasure goes on only if nothing is live.
- **If it cannot be proven, nothing is erased.** Stripe down, not configured, refusing, or not knowing the customer: the founder gets a 409 saying why, every row and document is still there, and the refusal is in the audit log. Running it again is safe.
- **No Stripe account, no Stripe call.** A free organization is still erasable where Stripe is not configured.
- **A checkout finished mid-erasure** is cancelled too before the organization row goes. If that fails, the row is kept.
- **The owner as a person.** Erasing an owner is refused while an organization they own has a live subscription, or when Stripe cannot say. The refusal says what to do: erase the organization, transfer it, or cancel. This is founder ruling 19 (2026-12-21): refuse while the subscription is live, open once it is cancelled or ownership is transferred. Nothing is cancelled for them.
- **Webhooks.** Stripe events that arrive after the organization is gone are acknowledged and write nothing for it. The cancellation's own event is ignored while the erasure runs, so the owner no longer gets "your data is preserved" in the middle of being deleted. A checkout that completes for an erased organization raises a critical founder alert instead of failing for days.
- Customers' own connected Stripe accounts are never touched.

### Proof
- `tests/unit/orgErasureEndsBilling.realdb.test.ts`: 36 tests on real Postgres with real rows and a fake Stripe (no key, no network). One recorded sequence holds every Stripe write, document delete and SQL delete, so the order is read off it. Ten failure cases each compare the organization, its leads and its stored documents before and after.
- `tests/unit/orgDeletion.test.ts` gains a check that nothing else in `server/` deletes an organization row.
- Ruling 19 is pinned both ways: refused while live or when Stripe cannot say, and erased once the subscription has ended or the organization is gone. A member who owns nothing is erased without asking Stripe.
- 29 mutations, one at a time, all went red. The first puts the original defect back: 16 tests fail.
- Neighbours (erasure, privacy requests, webhooks, legal holds, billing): 56 files, 614 tests passed.
- `subscriptionEndStampsTheClock` now lists the erasure as a writer that ends a subscription, and `dsarErasureRegistryEquivalence` scripts the new read of owned organizations. Neither assertion was loosened.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
Founder's call, reported on each erasure and not done:
- Refunds or proration for the unused part of a paid period.
- Deleting the Stripe customer record. It keeps the billing name, email and card.
- Voiding unpaid invoices. They stop collecting on their own but stay open, and a customer could still pay one from an old link.

Not handled:
- A bank debit already in progress when the erasure starts will still settle.
- Two organizations on one Stripe customer: the erasure refuses, and separating them is a hand edit.
- A person who deletes their own sign-in in Clerk, if that is switched on there, does not reach any of this code.
- The privacy settings page does not say that deletion ends the subscription.
