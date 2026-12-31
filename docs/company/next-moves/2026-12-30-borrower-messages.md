## 2026-12-30 — A borrower's message can be read and answered

**What was wrong.** A borrower can write to their lender from the payment portal, and the lender gets a notice. The notice opened the page for bought notes, which said "Note not found", and the thread was drawn only on that page, for notes whose payers have no portal. No screen showed a borrower's message. On a bought note the panel also asked the server for the messages of another record: a bought note's id is a long code, and the server read only the digits it starts with, so `42af…` was read as the lender's own loan 42. A message typed there could have gone to that loan's borrower. It never crossed to another company.

**What changed.**
- The thread is now in the loan's details on the Finance page, and is gone from the bought-note page. With no messages it takes one line and a "Write to the borrower" button.
- The notice, the notification list and Pax's "Open note" link open the loan. An older notice's link (`/notes/12`) is sent on to it.
- Nobody can answer a thread that did not load, and a teammate who may not open the borrower sees no panel instead of an error.
- `server/utils/originatedNoteId.ts` reads a loan's id only when it is entirely a whole number. Ten readings in nine routes that shortened an id now answer "not found": borrower messages, autopay, delinquency, collection enrollment, escrow, loan-to-value, payment health and risk score.

**Proof.** `borrowerMessagesOpenForTheLender.test.tsx` mounts the real Finance and bought-note pages; `borrowerMessageVisibility.test.ts` runs both sides' real routes and shows a bought note's id reaches no loan. A sweep fails if any route under `server/` shortens a note id again. The notice was followed in a running copy of the app at phone width, before and after. Fourteen deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The Finance list does not mark which loans have an unread message; the notice is the only signal.
- A borrower is not told by email when the lender answers; they see it the next time they open the portal.
- Routes for other records still read ids with `parseInt`. None of them shares an address with records whose ids are codes.
