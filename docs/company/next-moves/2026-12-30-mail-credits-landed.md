## 2026-12-30 — Mail credits says "added" when the credits are there

**What was wrong.**

- After buying credits on the Mail credits tab the page said "Your credits land within a few seconds" and never looked again. Settings had the same fault and was put right on 2026-12-30; this tab was missed.
- The tab sells credits "on top of your monthly pool" but showed only the monthly pool, so nothing on it changed after a purchase.

**What changed.**

- The tab uses the same return handler as Settings. It says "Credits added" once this purchase is in the credit history, and after a minute without it says so and where to write.
- Stripe is asked to name the purchase in the address it returns to.
- The tab shows how many bought credits are left, from the same number the mail lane card uses.

**Proof.**

`linksOpenTheRecord.test.tsx` renders the tab: an older purchase is not taken for this one, and the count is read again when the credits arrive. Four deliberate breaks each fail a test.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Not tried against a real Stripe checkout.
