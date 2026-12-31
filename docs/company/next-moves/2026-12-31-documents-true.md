## 2026-12-31 — A document says what the deal says, or it is not made

**What was wrong.**
- A contract or deed made for a sale printed what the customer had paid for the property as its price, and named the person they had bought it from as the seller.
- 29 of the fields the template editor offers were never filled in. A field nobody had filled in printed its own `{{name}}` on the finished document, and a template's required fields were never checked.
- A document package said "Complete" when documents in it had been refused, and nothing on the screen said which or why.
- Version history was always empty, because nothing wrote one. Saving a template twice quickly could also undo the first save.

**What changed.**
- `server/services/documents/fillTemplate.ts` fills a template in one pass or returns the list of what is missing. It knows the editor's names for the fields.
- `server/routes-doc-system.ts` works out which side of the deal the customer is on. On a sale their company is the seller, their buyer is the buyer, and the price is the deal's. On a property they own with no deal, the price and the seller are asked for. Assignments keep the original seller and price.
- A document with something missing is not made. The screen shows a box for each missing field, or says where in the app it is kept, and tries again with what was typed.
- A document that still has blanks can't be sent for signature.
- An assignment is checked against the state on the property's record and any state that was typed. If one of them blocks it, it is blocked.
- In a package, what is typed goes only to the document that asked for it. A value kept in one place in the app is asked for once and used wherever it prints.
- A package is complete only when everything in it was made. Each one that wasn't shows its reason, and "Generate the rest" makes only those.
- Saving a template or a draft keeps the wording it replaced, with who saved it. Saves of one template take turns. Only a draft can go back to an earlier version, and a built-in template is never rewritten.

**Proof.** `documentsFillOrRefuse.realdb.test.ts` runs the real routes over the built-in templates and a real database; `documentsSayWhatTheyNeed.test.tsx` uses the screens. Thirty-two deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. The tests around it: 6735 passed before the audit's fixes, and 6466 that touch documents after them. CI runs the rest.

**Left open.**
- Loan terms and earnest money are typed by the person making the document; they are not read from a note.
- A typed date prints as it was typed.
- Documents made before this keep what they printed.
- Going back to an earlier version does not check the state's assignment rule again.
- The templates' own legal wording is unchanged.
