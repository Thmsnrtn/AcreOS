## 2026-12-21 — An assigned contract is not a purchase, and a buyer who backs out can be replaced

## What was wrong

- A wholesaler who assigned a contract and closed the deal was told they owned the land, at a price they never paid. The parcel could then be listed or sent to buyers again.
- Once an assignment was out for signature or signed, the deal page had no way to cancel it, so the next buyer could not be entered. A signed buyer who walked stayed in Finance's pending fees.
- The signing links showed once. Leaving the page before copying them lost them.

## What changed

- **Closing.** When a deal has a signed assignment, closing it puts the parcel back to Prospect, the status Pass uses, takes its listings down, and fills no purchase price or date. The rule is in the two places every close passes through (`server/storage/dealRepo.ts`, `server/storage/assignedAway.ts`), so the deal page, the board, the swipe, bulk moves, workflows, Pax and agent actions all follow it.
- **Still a purchase.** A deal whose assignment is a draft, unsigned or cancelled closes as before. So does a double close: it is its own record, by property. If a deal has both a signed assignment and a double close whose first side closed after the assignment was made, the parcel is owned.
- **A parcel marked Listed** goes back to Prospect too, unless it has a purchase date. One already marked Owned or Sold is left alone, as before.
- **Cancelling.** The deal page offers Cancel until the deal is closed. The confirm names the buyer and the fee and says what happens to the document. The server refuses a cancel after the close, and refuses to bring a cancelled assignment back. Cancelled ones stay listed on the deal. Nobody is contacted.
- **The document.** The signing pages refuse only an expired document, not one marked cancelled. So cancelling an assignment expires its document at once and the links stop working. If nobody had signed, the document is also marked cancelled. A signed document is not touched, and the confirm says so.
- **Signing links.** "Show signing links" returns the same links again, for whoever has not signed. Links are computed from the document, the signer and the signing key; nothing new is stored. The new route `POST /api/generated-documents/:id/signing-links` is open to the same people as sending for signature.
- **On the deal page.** A closed deal with a signed assignment says "Assigned to <buyer>; you did not take title." If the parcel is still marked owned, it says that instead and how to correct it.
- Finance's assignment-fee figures are unchanged. No migration.

## Proof

- New `tests/unit/assignedContracts.realdb.test.ts` (24): the real routes, signing pages and database. Eight ways to close a deal, each with an assigned contract and with an ordinary purchase; then the double close, the cancels, the links and Finance's fees.
- `tests/unit/assignmentPanel.test.tsx` (19): the real panel. One old check said a signed assignment has no Cancel; that was the defect, so it now says the opposite, with a dated comment.
- New `tests/unit/dealPageAssignmentPanel.test.tsx` (2): the real deal page passes the deal and parcel status to the panel.
- Neighbours: 147 test files, 2,243 passed, 1 skipped.
- Twelve mutations, each put back alone, each turned a test red, each restored: an assigned close marks the parcel owned; the same for bulk closes only; price and date filled anyway; any assignment counts, not only a signed one; the double close ignored; links left working after a cancel; a closed deal's assignment can be cancelled; links shown for a document that is not out; links route readable by viewers; Cancel only before sending; Cancel shown on a closed deal; the page not passing the statuses.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- Deals that were closed before this change keep the wrong parcel status and price. The deal page now points at the status; nothing is corrected automatically.
- If the deal is closed first and the assignment is signed afterwards, the parcel stays owned. The deal page says so.
- Undoing a bulk close puts the deal back but not the parcel's earlier status. That was already true for purchases.
- The signing pages check a document's expiry, not whether it is cancelled. This change expires what it cancels, and no other screen cancels a document, but the pages should check the status too.
- Two other reports count every closed acquisition deal as bought, assigned ones included: the outcome card's "bought" count (`shared/outcomes/customerOutcome.ts`) and the acquisition cost in `server/services/portfolioPnl.ts`.
