## 2027-01-01 — A cancelled or deleted deal takes back its unsigned documents

**What was wrong.** A document sent for signature stays signable for thirty days, and the signing page looks only at the document. So after a deal was cancelled or deleted, its seller could still open the link and sign the purchase offer. The deal page also cancelled a deal the moment "Cancelled" was picked, though a cancelled deal can't be moved back. And deleting a closed deal left the commission its close had recorded counting as owed.

**What changed.**
- Cancelling a deal, one or several at once, now withdraws every document on it that is still out for signature, in the same save. Its links stop working, and the deal's timeline says so. Deleting a deal does the same, whether by hand, in bulk or with its property.
- What was signed stays signed. A document one person had signed keeps that signature, and only the remaining links stop.
- An assignment whose contract is withdrawn this way is marked cancelled with it. A signed assignment is left alone.
- The deal page asks before it cancels and says what goes with the deal. The bulk stage question and the delete questions say it too.
- Deleting a closed deal removes its commission record if nothing has been paid on it. One with a payment stays, so no payment is forgotten.
- The three ways a deal is deleted now go through one function (`server/storage/deleteDeals.ts`). Each had its own copy.

**Proof.** `dealCalledOffEndsItsSigning.realdb.test.ts` sends real signing links, calls the deal off each of the five ways and opens the links again, against a real database; another deal's links go on working. `dealPageClosesWithItemsOpen.test.tsx` covers the question on the deal page. Sixteen deliberate breaks, one at a time, each failed a test. The tests around it: 7254 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Undoing a bulk cancel puts the deals back, but not their signing links; the documents have to be sent again. The question says so.
- Nobody is emailed when a document is withdrawn. Someone who opens the old link is told the sender withdrew it or, if somebody had already signed, that the link has expired.
- Deals cancelled or deleted before this keep any links that are still out until those expire.
- A document can still be sent for signature on a deal that is already cancelled, if someone chooses to.
