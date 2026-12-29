## 2026-12-28 — A closing that turns out differently puts its parcel right

**What was wrong.** Closing a purchase marks the parcel "owned" and fills its blank purchase price and date. Two later events prove that wrong, and nothing took it back:

- The assignment was signed after the deal had closed. The buyer took title, and the parcel still said the customer owned it.
- A bulk close was undone. The deal went back and the parcel did not.

Also: a signing link checked its document's expiry and never its status, so a cancelled document with no expiry could still be opened and signed. The profit by business line counted an assigned contract's price as a cost. The wholesaler dashboard counted signed assignment fees on cancelled and deleted deals.

**What changed.**

- Each close records in the audit log what it wrote on the parcel (`server/storage/parcelAtClose.ts`). Only that is ever put back, field by field, and only while the field still holds what the close wrote.
- When an assignment is signed on a closed deal, on the signing pages or on the deal page, the parcel goes where it goes when the assignment is signed first: back to Prospect, with no price or date from the close, and its listings withdrawn. A parcel is left alone if it was owned before, was bought in a double close or by another closed deal, or was edited since.
- Undoing a bulk close puts back the parcel's status, and blanks the price and date the close filled.
- Every signing route asks one rule whether a link may still be used (`server/services/esign/signingLinkRefusal.ts`). A document that is no longer out for signature is not shown, and records no consent and no signature. The signer reads "The sender withdrew this document, so it can't be signed." A signed copy can still be read. The sender's own signature on a cancelled or archived document is refused too.
- The profit by business line leaves assigned contracts out of cost. The two reports first named for this, the outcome card and the portfolio profit, already did (2026-12-21). `tests/unit/purchaseReadersSkipAssigned.test.ts` now lists every file that reads acquisition deals, and fails when a new one is not classified.
- The dashboard's assignment fees leave out cancelled and deleted deals, as Finance does.

**Proof.** `tests/unit/closingsTold.realdb.test.ts` runs 30 cases through the real routes and a real database. 25 cases in the three test files fail on the code before this. 31 deliberate breaks each fail a test; a 32nd showed one line did nothing, and it was deleted. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Deals closed before this have no record of what the close did, so an undo or a late assignment leaves their parcel as it is. The deal page already says how to correct it by hand. No old rows were changed.
- Undoing a close does not republish a listing that the close withdrew. That is for the customer to decide.
- A signature landing in the same instant as a withdrawal can still be recorded.
- The profit by business line still counts open and cancelled purchases as cost.
