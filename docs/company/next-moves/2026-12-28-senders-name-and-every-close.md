## 2026-12-28 — The sender's own name, and commission on every close

Two founder decisions from 2026-12-28, plus a leftover on how long browsers keep our icons.

**What was wrong.**

- Loan statement emails and the document signing page led with RangeMeridian. The borrower or signer knows the lender or sender, not us.
- An agent's commission was recorded only when a deal was closed by hand. A deal closed by Pax, a workflow or the title company credited nobody.
- Phone icons and splash pictures were kept by browsers for a year, so a changed icon would not show.

**What changed.**

- The statement email's subject, heading and first line carry the lender's name. The signing page shows the sender's name where our logo was. When no name is saved it says "The sender".
- The commission is recorded in the deal repository, where every close is saved, so one rule covers them all. It keeps the old conditions: an assigned agent, a client deal, saved commission rates, an agreed price, and only on the move to closed. The deal routes no longer do it themselves.
- `pwa-*.png`, `apple-touch-icon.png` and `apple-splash-*.png` are kept for an hour, like the logo.

**Proof.** `dealStageCloseCommission.realdb.test.ts` closes deals by each path against a real database and counts the recordings: one per close, none on a repeat. The statement and signing tests read what the borrower and signer see. Thirteen of fourteen deliberate breaks fail a test. The fourteenth, passing no previous status, changes nothing because the call already sits where the status is known to have changed. All 69 neighbouring test files pass. `npm run check`: rc 0.

**Left open.**

- An account's commission records are one saved list with no lock, so two deals closed in the same instant could lose one record. This was already so.
- The statement email's small print still says "Sent by … via RangeMeridian", with a placeholder where the postal address goes. Both wait for the legal wording.
- Deals closed before this by Pax, a workflow or the title company are not credited after the fact.
