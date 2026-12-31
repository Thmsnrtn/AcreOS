## 2026-12-31 — A customer can set the phone, email and address on their documents

**What was wrong.** Borrower statements, offer letters, contracts and flyers print the customer's phone, email and address. The server has always accepted them, but no screen set them, so every document went out without them. A borrower holding a statement had no way to reach their lender from it.

**What changed.**

- Settings → Organization has a Company contact details card. Owners and admins change the three; everyone else reads them. Quick find lists it.
- It says that the same email and phone receive the notice when a payment for the customer's plan fails, because `dunning.ts` already prefers them.
- Only these three are sent, so saving doesn't put back a teammate's change to another setting. The screen's other switches still send the whole set.
- `PATCH /api/organization` trims them and refuses an email that can't receive mail, since plan notices go there. A blank clears it.
- The offer letter made from a deal left the address out even when one was stored. It prints it now.

**Proof.** `companyContactCard.test.tsx` renders the card through a save, a bad email, a member's view and each read failing. `accountViewDtos.test.ts` covers the route, and `offerLetterPrintsCompanyContact.realdb.test.ts` the letter. 10 deliberate breaks, each caught by a failing test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The address is one line, so a document prints it as typed. The return address on mail is separate, under Mail Settings.
- Documents already sent keep what they had.
- Not looked at in a real browser.
