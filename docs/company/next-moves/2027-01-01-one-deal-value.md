## 2027-01-01 — Open deals come to one figure, and the export holds what it says

**What was wrong.** Three screens added up the same open deals three ways. Today read the offer, the Deals header the agreed price, and the Deals card the offer first. A book of three deals came to $30K, $12K and $30,000, and a book of offers showed no value in the header at all. A note's interest rate was exported through the money formatter, so 9.875% left as 9.88. The account archive said it held email history and held only texts. The comparison pages carried a rating and a switching time that nobody had measured. The Data export page stopped waiting after three minutes and offered only to start again, though the finished file was kept for a week.

**What changed.**
- An open deal is worth its agreed price, or its offer until there is one (`shared/deals/dealValue.ts`). Today, the Deals header, the Deals card, Reports, Pax and the connected-assistant summary all use it. The header and the card say how many open deals have no price.
- Pax and the connected-assistant summary no longer count closed or cancelled deals as open pipeline.
- A note's rate is exported as it is stored. Every other column that goes through the money formatter is money.
- The archive adds emails, inbox messages, lead activity (call notes), offers and offer letters. Its README and the Data export page say what is in it and what is left out.
- The archive reads those five tables a page at a time and compresses each page as it goes, so a large mailbox doesn't have to fit in memory. An email's HTML goes in only when it has no text. If the files together would pass 100 MB compressed, the one that doesn't fit is left out whole with a note in its place, and the rest is still built.
- The README says that a deleted lead's texts, emails, call notes and offers are still in their files.
- The rating and the switching time are gone. A test reads every place structured data is built and fails if one carries a rating or review.
- The Data export page offers the newest finished archive with its date, says when one is still being built or didn't finish, and takes over when the page stops waiting.

**Proof.** `openDealsAreWorthOneFigure.realdb.test.ts` asks each screen's own route for the same book. `exportedRatesAreExact.realdb.test.ts` exports notes and imports the same file. `dataExportOffersTheFinishedArchive.test.tsx` runs the page, and `noRatingOfOurOwn.test.tsx` reads the source and the rendered comparison pages. 24 deliberate breaks, all caught; the one in the Pax nudge is caught by a test that reads the source, not by running it. The tests around it: 3233 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

After the audit: the archive's own tests open the finished ZIP at 400 and 1,005 rows, at the size limit and one byte under it, and a failed look at a build is no longer untested. 13 deliberate breaks were each caught by a test. The tests around the audit's fixes: 1314 passed.

**Left open.**
- The texts file and the activity log in the archive are still read whole, as before.
- The morning email still adds up deals its own way. It can use `openDealsValue` from `shared/deals/dealValue.ts`.
- Portfolio profit and loss by stage still uses the offer alone.
- Today leaves sample deals out and the Deals page counts them, so an account with sample data can still see two figures.
- The archive does not hold Pax conversations, per-person copies of campaign and sequence emails, call transcripts, postal mail history, rehab budgets, buyers or due diligence checklists. It says so.
- A comparison page says imported mail-touch notes land on each lead's timeline; the importer saves them as the lead's notes.
