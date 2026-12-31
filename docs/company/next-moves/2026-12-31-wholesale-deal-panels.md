## 2026-12-31 — Wholesalers get the assignment and follow-up panels on a deal

**What was wrong.** A deal's page has two panels made for wholesalers: one to record who the contract is assigned to and for what fee, and one to prepare seller follow-up drafts. Neither ever opened for a wholesaler starting out. Both asked the account's `settings` for its business type, and the app stores that in `onboardingData`. Nothing writes it to `settings`. There is no other screen to record an assignment. The tests passed because their made-up account had the type in the wrong place.

**What changed.**

- `AssignmentPanel` and `SellerFollowUpsPanel` read `onboardingData.businessType`, as the rest of the app does. The type cast that hid the mistake is gone, so the compiler now refuses the old read.
- If a deal's assignments can't be loaded, the panel says so and offers to try again. It used to show the empty form, which could record a second assignment on a deal that already had one.
- Other business types are as before: they see a panel only once the deal has something in it.
- The three tests with the wrong account shape now use the real one. New: `tests/unit/sellerFollowUpsPanelGate.test.tsx`.

**Proof.** Seven deliberate breaks, each caught by the tests, including putting the old read back. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Not looked at in a real browser.
- A non-wholesaler whose assignments can't be loaded sees no panel, as when there are none.
- No screen lets a customer enter their company phone, email or address, though contracts and the borrower portal print them. Separate work.
