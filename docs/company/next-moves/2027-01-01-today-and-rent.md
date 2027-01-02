## 2027-01-01 — Done on Today hides one event, and a landlord sees their rent

**What was wrong.** Done and Dismiss on Today were saved by record, for good. A bought note whose February payment was handled never came back when July was missed, and a lead followed up once was never suggested again. Today also gave every recent offer an expiry time 72 hours after it went out, which nobody had set, and did it for offers already accepted or cancelled. Its alerts counted deleted deals and properties. The top card called every open deal a contract to assign, showed a wholesaler's prices as spread, and told a note investor with no notes that every note was current. A landlord's Today and Finance never mentioned rent: Finance opened on four zero note totals and a project profit card. The first-deal card stayed up for landlords and tax investors who already held one, with no way to put it away.

**What changed.**
- A row's saved id now names the event as well as the record: the missed due date, the last contact, the offer, the task's day. Done hides that event; a later one is a new row.
- Counts of the whole book ("40 leads with no activity") rest for 30 days instead. The matured-notes alert opens again when another note passes maturity.
- An offer with no answer says the day it went out. The expiry time is gone from Today and from Pax's insights.
- Alerts leave out deleted deals and properties, and people who opted out are not suggested for a follow-up.
- The top card separates agreed deals from open offers and names what is being bought.
- A landlord's rent leads Today and Finance: collected and charged this month, and what is late on how many leases (`server/services/rental/rentSnapshot.ts`, one read for both). The sample lease is left out, and Finance says so. The note totals show only to people with a note book.
- A lease or a tax certificate on file ends the first-deal card, and anyone can put it away in their browser.

**Proof.** `todayHidesOneEvent.realdb.test.ts` presses Done through the real route, moves the record on and reads Today again. `todayCardsSayWhatIsSo.test.tsx` and `financeHeroHonestEmpty.test.tsx` draw the cards. 40 deliberate breaks were each caught by a test. The tests around it: 3109 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Rows already marked done come back once, because their old ids named only the record.
- Putting the first-deal card away holds in that browser only.
- Late fees and commercial pass-through charges on a lease count in the rent card.
