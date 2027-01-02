## 2027-01-02 — Getting started notices the work, and setup's import matches what you bring

**What was wrong.** A note buyer could import their notes, record a payment and log a note they wanted to buy, and the getting-started list on Today still read 0 of 3. It was counting leads, deals and the payments on loans the lender wrote, and none of those three jobs makes one. A tax investor had the same trouble with their list import and their first certificate. "Look up your first parcel" opened the map, and nothing opened on the map is saved, so that step could not tick either. In setup, every business type got the same "Import a CSV instead" button, which imports seller leads, under a sentence that promised notes, a rent roll or certificates. The one link that did open the note import left setup unfinished, and Today sent the customer back to the start of it.

**What changed.**
- The list counts notes, payments on bought notes, note purchases, certificates and tax-delinquent list imports. It counts the account's own records only, and not deleted ones or the sample book.
- The note steps open the note import, the note list and the new-purchase form. The tax step is "Add your first certificate" and opens that form.
- "Look up your first parcel" is now "Add your first parcel". It opens the add-property form, and ticks when the parcel is saved.
- A wholesaler's, flipper's or creative-finance investor's deal step opens their leads, where "Make this a deal" is. The new-deal form needs a property, which they do not have yet.
- Setup offers a note buyer their note import, a tax investor their certificate import, and the types who work from a seller list "Import seller leads". A landlord's rent roll needs a property first, so the button adds one and a line says where Import rent roll is after that.
- Those buttons finish setup before they open the page.
- The list asks again each time the customer comes back to Today, so a step ticks at once.

**Proof.** `gettingStartedTicks.realdb.test.ts` takes the real steps for Note, Tax, Wholesale, Buy-and-Hold and Land, does each one against a real database, and watches that step and no later one tick. The sample book, another account and deleted records tick nothing. `setupOffersTheRightImport.test.tsx` follows every step and every setup button, for all fifteen types, to a page that exists and reads the link, and presses the setup buttons in the real wizard. Thirty-eight deliberate breaks each fail a test. The tests around it: 2567 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- "Add your first lead or note", for an investor with both land and notes, still ticks on a lead only.
- A file brought in on the Data import page with its own "source" column keeps that source, so it does not tick the import step.
- The map still has no way to save a parcel you are looking at.
- Setup offers a landlord no direct way into the rent roll import, because that import starts from a property.
