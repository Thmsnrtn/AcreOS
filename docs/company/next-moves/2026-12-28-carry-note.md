## 2026-12-28 — A note carried from a sale gets its buyer, its late fee and the loan terms that were agreed

**What was wrong.**

- "Carry this note" asked for no buyer and no late fee, and no screen could add them afterwards. The server's edit route took all three, but nothing called it. So reminders were refused, the borrower couldn't sign in to the portal, Form 1098 had no borrower and a late fee was never charged.
- The screen filled in the buyer's loan from the ROI calculator's record of the investor's own purchase: what they paid down, and how many months they meant to hold the land. With no analysis it offered $0 down, 0% and 120 months. It said "Everything is pre-filled". A $20,000 sale with $2,000 down at 9% over 120 months is $228.02 a month; the screen offered $2,500.00 or $166.67. The server read the same fields, so its check for missing terms never stopped one.
- The card was offered on closed purchases too, where the customer owes the loan rather than holds it.

**What changed.**

- The down payment, rate and term start blank and are required, on the screen and on the server. No deal, offer or listing records terms agreed with a buyer, so there is nothing true to fill in. A typed 0% or $0 down is still allowed.
- The screen shows the monthly payment before saving. It uses the function the server stores the payment with, now in `shared/notes/monthlyPayment.ts`.
- The screen asks for the buyer, the late fee and the grace days. The buyer starts as the one recorded on the property, if there is one, never the seller, and can be left for later. A blank grace period is saved as "none stated", not as 10 days.
- Only a closed sale can be carried. A note already carried from a purchase is still linked and still returned.
- The Finance note drawer has a control to set or change the borrower, the late fee and the grace days. It sends only what was changed, and shows the server's reason when it refuses.
- `PUT /api/notes/:id` leaves every field it isn't sent as it was. That was already true and is now tested. It now refuses a member limited to their own leads when the note or the new borrower isn't theirs, a deleted lead, and a late fee or grace period that isn't a real amount or number of days.
- A borrower can always be put on a note that has none. Changing or removing one is refused when they have payments, messages, a bank account or card, a started card payment, an ability-to-repay record or an open portal sign-in on the note. All of those belong to the note, so the next person would see or use them. The one exception to the first rule is a note that still has an erased borrower's bank authorization: only the same person can go back on it.
- When a borrower is changed, notices still waiting to go to the old one are cancelled.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

No migration, and no stored notes were changed.

**Proof.** `tests/unit/carriedNoteGetsItsBorrower.realdb.test.ts` carries a sale and edits the note through the real routes on a real database: the terms, buyer, late fee and grace arrive as typed, a missing term and a purchase are refused, unsent fields stay as they were, and each thing a borrower can leave on a note blocks a change. `tests/unit/carryNoteScreen.test.tsx` and `tests/unit/noteDrawerSetsBorrower.test.tsx` render the two screens and check what they show and send, including $228.02 on the example above. `carryNoteFromDeal`, `creativeFinanceSupportDrills` and `hybridSupportDrills` pinned the old mapping and were rewritten to the new rule. Of 32 deliberate breaks, 31 are caught. The other one removes the new organization check on the borrower, and the storage layer's own check still answers with the same 404. More than 200 neighbouring test files pass. Two registers list the new files, and the copy file the onboarding wizard loads was regenerated.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Notes carried before this keep the terms they were saved with. Some may hold the investor's purchase figures. The rate can't be edited on any screen, so a wrong one has to be deleted and carried again.
- A borrower whose loan is taken over by someone else needs a new note. There is no way to pass a note on and keep both histories.
- The statement cookie (30 minutes, separate from the portal sign-in) isn't recorded anywhere, so a borrower who has just been taken off a note could read its statement until it runs out.
- The edit route checks the state's rate limit on every save, so a note already over the limit can't be given a borrower either.
- The closing checklist (`dealIsSellerFinanced`) still takes the rate in the ROI calculator as a sign that a deal is seller-financed.
- The check for what a borrower left on a note and the change itself are not one transaction, so something arriving in the same instant is missed.
