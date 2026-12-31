## 2026-12-31 — An imported message says who said it and when, and an offer letter says the price you typed

**What was wrong.** The AI offer letter took its price from the first suggestion, not from the Offer Amount box: 12,000 typed, $18,000 offered to the seller. The message history import knew one word for the customer's own messages, "outbound"; a row saying "Sent" was stored as the seller's words, and a row whose date it could not find was stored as said today. An uploaded text could then count as a text the seller had just sent, which is what allows a reply without written consent. Rows that failed were counted but never explained, a lead saved as "Jane@Example.com" was not found, and uploading the file again stored everything twice. A ZIP written as it goes, as many tools do, failed with "unexpected end of file".

**What changed.**
- The letter uses the price in the box. Picking a suggestion fills the box, so the two cannot disagree. The letter is always written for the signed-in company, including when Pax writes it, so it uses that company's own saved writing style and AI allowance.
- A message row needs a direction (received or sent, and the usual other words for them), a channel and a date. A row without one is left out, and the import page lists it by row number with the reason. Dates in the future, before 1990 or that cannot be read are refused. A time with no time zone is read on the company's own clock.
- An uploaded text is never the text a reply answers. Only one received here is.
- A lead whose last word in the uploaded texts was STOP is marked do not contact, unless they agreed to be texted again later. The page says how many.
- Leads are matched whatever the capitals, and a deleted lead is never matched. Uploading the same file again adds only what is new; two messages that were really sent twice are both kept.
- Imported conversations carry the date of their last message, so the Inbox puts them in order.
- ZIPs are read by the list at their end, so the sizes in front of each file no longer matter. Folders and the hidden files a Mac adds are ignored. A damaged or locked file is named and the others are kept. A ZIP that is cut short, or unpacks to more than 500 MB, is refused in plain words.
- The import page now also lists the rows that failed in lead, property, deal and note files.

**Proof.** `messageHistoryImport.realdb.test.ts` runs the real worker and the real reply lookup against a real database; `messageRowAndZip.test.ts` reads the dates, words and ZIPs; `offerLetterSaysTheTypedPrice.test.tsx` uses the screen; `offerLetterIsForTheSignedInCompany.test.ts` uses the route. Nineteen deliberate breaks were each caught. The tests around it: 2780 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- There is no undo for an imported message history, as there is for documents.
- "Unsubscribe" in an imported email does not stop email to that lead. Only texts are read for STOP.
- Two leads with the same email address: the messages go to the older lead.
- Histories imported before this change keep what they were given.
- Not tried with a ZIP made by a real Mac, only with one written the same way.
