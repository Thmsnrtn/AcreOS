## 2026-12-30 — A lapsed policy stays on the Compliance watch, and blanked note fields really clear

**What was wrong.**

- A bought note's hazard policy was listed on Tax readiness → Compliance watch for its last 60 days, then dropped off the list the day after it ran out. The note's own page showed a green "Verified" beside "1 day ago". Nothing changes the stored status when a policy ends.
- A note with no carrier, policy number or expiry date also read "Verified", because that is what the column starts as.
- If the insurance request failed, the watch said "All policies current." or didn't appear.
- The note's tax escrow "Balance" is typed by hand, and no payment moves it. The page didn't say so.
- Clearing a carrier, policy number, date, amount or tax authority and saving said "Saved" and kept the old value.

**What changed.**

- `shared/notes/hazardInsurance.ts` decides where a policy stands, from the expiry date and the organization's own day. The watch and the note's page both read it. A lapsed policy stays listed, first, with how long ago it lapsed, until a new date is entered. No schema change and no new job.
- A note with nothing on file reads "Not checked". The watch says how many open notes have no expiry date, since it can't warn about those. It no longer says "All policies current."
- A failed request on either half of the watch shows an error with a retry.
- The escrow figure reads "Balance you typed in", with the day it was last changed when the note's history has one. Beside it is the escrow in the note's recorded payments, bounced ones out, with a line saying not to add the two.
- Blank boxes clear those fields. A form opens on what the note holds now, so an old copy can't wipe a newer value. An amount that can't be read ("2.4k") is refused.
- The tax bill's "due" and "overdue" days are counted from the organization's day too.

**Proof.** `tests/unit/lapsedInsuranceStaysListed.realdb.test.ts` runs the real routes on a real database, `tests/unit/noteInsuranceAndEscrowScreens.test.tsx` renders both screens, and `tests/unit/hazardInsuranceStanding.test.ts` checks the rule and that no other file reads the stored status. Twenty deliberate breaks of the change each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Payments still don't move the escrow balance. Some lenders may be adding them by hand, so moving it for them could count the money twice. That needs a decision first.
- A force-placed policy stays "Force-placed" when the date on file has passed, because that date may be the borrower's old policy. It stays listed and says the date passed.
- A cleared escrow balance is saved as $0, because the column can't be empty.
- The investor-income batch drops the second of two identical share rows on a note. The investor share dates work replaces that code and counts both, so it is not changed here.
- On the note's page, a payment list that fails to load still reads "No payments recorded yet."
