## 2027-01-02 — A contract that no longer matches the deal says so

**What was wrong.** A contract keeps the price, closing date and seller it was made with. When one of those was corrected on the deal or the seller, nothing said that the contract still had the old one. A draft went out with the old price, and one already out stayed open to sign. A closed purchase had the same gap: correcting its price or closing date left the property's purchase price and date as they were, and profit counted the old cost.

**What changed.**
- Where documents are listed, a contract says what no longer matches: "This contract says $50,000. The deal now says $45,000." It does this for the price, the closing date, and the seller's name and address.
- Sending a draft that no longer matches asks first. Nothing goes out unless the person chooses "Send it as written".
- After such a correction, the deal page, the leads page and the lead's own page show each contract that is out for signature with old details, next to the Withdraw button that was already there. Nothing is withdrawn by itself, and no document's words are changed.
- Only what can be known is said. A document that kept no values, doesn't print the value, or was rewritten by hand gets no mark. A signed, filed, withdrawn or expired one gets none either.
- A price saved at the moment a draft is being sent is seen before it goes out.
- A closed purchase that is corrected moves the property's purchase price and date, as a sale already did. A figure somebody typed on the property stays.

**Proof.** Real routes and a real database for the marks, the question before sending, two things happening at once, and the purchase corrections; the real pages for the marks, the offer and the question. 37 deliberate breaks were each caught. The tests around it: 2190 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The buyer's name on a sale contract is not compared, nor is a value the deal no longer has.
- A PDF offer letter keeps no values, so it never gets a mark.
- Moving a deal's stage on the board can also set its price or date. The offer to withdraw then shows on the deal page, not on the board.
- A purchase closed before we kept a record of what the close wrote has nothing to compare, so its property still has to be corrected by hand.
