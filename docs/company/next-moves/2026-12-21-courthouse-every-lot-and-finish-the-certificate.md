## 2026-12-21 — A phone at the auction offers every lot, and a win can be finished

### What was wrong
- **Lots were hidden at a live auction.** On a phone, tapping Pass, Outbid or Won jumped over the next parcel. With five lots the bidder saw three, then "you've worked through all 2 listings".
- **Taps froze with no signal.** When the phone knew it was offline, a tap was held in memory and the screen stayed on that lot. The queue that keeps offline taps never saw it.
- **The phone got only part of each lot.** Lots the user had discarded were offered again, and a max bid worked out from the rights stack read as "your typed number, no basis recorded".
- **"Owner-occupied at the sale" did nothing on a win.** A Texas homestead certificate got a 6-month redemption deadline instead of 24 months.
- **A win could be left with no certificate and no way to make one.** If the state's rule is not encoded AcreOS asks for the date. Close that window, or win from the phone, and nothing opened it again.
- **Importing the same lot list twice with "No sale" selected doubled every lot**, and there is no way to delete a lot.

### What changed
- Courthouse Mode keeps a fixed running order and moves on from the lot that was acted on. The win sheet belongs to one lot: if the card changes under it, it closes, so an amount cannot be recorded on the wrong parcel.
- Offline taps go out to the service worker, which keeps them.
- A failed refresh mid-auction keeps the lots already loaded and says so. It used to replace the card with an error and lose the bidder's place.
- "Capital left in this session" on the phone updates after a win.
- The owner-occupied tick goes to the certificate, from the desktop dialog and a new tick on the phone's win sheet. Not ticked is stored as not stated.
- A won lot with no certificate shows **Finish the certificate**, on its worksheet row and under the card in Courthouse Mode. It uses the recorded amount and the day of the win, and asks for the deadline only when AcreOS has no rule.
- With no sale selected, a row is refused as "already on this worksheet" when the organization already holds that parcel at the same sale date and from the same source. A later sale or an over-the-counter offer is still a new lot.

- **The lot count beside each sale in the sale picker** was wrong for every sale: the query compared a lot with itself. It is now a join, with a real-Postgres test (3 lots, 0 lots) that fails on the old query.

### Proof
- `tests/unit/courthouseEveryLotOffered.test.tsx` (16): the real pages against a fake server that changes the acted lot's status, so every tap refetches.
- `tests/unit/taxWonLotAndReimport.realdb.test.ts` (6): over HTTP against a real database.
- 15 mutations, one per rule, each turned a test red and was put back (old index into the shrinking list: 8 red).
- 27 neighbouring test files re-run and green: 231 tests.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- Certificates already created with the 6-month Texas deadline are not changed. They need the owner-occupied correction on the certificate clock.
- Lots already doubled by an earlier import stay doubled. There is still no way to delete a lot.
- Importing a list with no sale, then again into a sale, still makes a second copy in that sale. Refusing it would leave no way to attach the lots, because a lot cannot be moved into a sale.
- A win on a lot that is in no sale is dated the day it was recorded, not the sale date the county list states.
