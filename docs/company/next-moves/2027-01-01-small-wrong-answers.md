## 2027-01-01 — A December closing entered in January is December's commission, and six smaller wrong answers

**What was wrong.** A commission was dated by when Close was pressed, not by the deal's closing date. A December closing entered in January counted in the new year, in the year's totals, the statement and the rate tier. Pax also answered about deleted properties, called a buyer's "pre-approved" tick proof of funds, and sent customers to a screen for setting commission rates that doesn't exist. Given a date like February 31, it answered a rent payment with a database error. The earnest money page said RangeMeridian would hold back a payout until the wire was verified, though RangeMeridian never holds or sends the deposit. And saving a property with the same pin written differently (35.10 for 35.1) looked everything about it up again.

**What changed.**
- A commission is dated by the deal's closing date where the account is. A closing date still ahead counts as the day Close was pressed.
- When rates step up with the number of deals, every deal already recorded for that agent in the same period counts, whatever order the closings are entered in.
- Pax's parcel passport, listing text, stays and stay performance refuse a property that has been deleted.
- Pax says a buyer is marked pre-approved, and no longer says proof of funds.
- Pax says there is no screen for commission rates yet, as the Commissions page already does.
- A rent payment dated on a day that doesn't exist is refused in plain words, and nothing is recorded.
- The earnest money page says RangeMeridian doesn't hold or send the deposit, so nothing there can stop a wire sent to the wrong account.
- A property is looked up again only when its pin really moved. The rule is now one function (`shared/property/samePin.ts`), used by the save and by the lookup.

**Proof.** `dealStageCloseCommission.realdb.test.ts` closes a deal dated last December, one at a time and in bulk, and reads both years. It also closes two deals in date order, newest first, with no date and with a date still ahead: the second is always paid at the second deal's rate (an audit found it paid at the first's). And it checks that the year is the account's own. `paxLooksUpWhatIsThere.realdb.test.ts` asks each Pax lookup about a live and a deleted property, against a real database. Seven deliberate breaks, one at a time, each failed a test. `propertyReadingsFollowThePin.realdb.test.ts` counts the lookups after such a save; it failed now and then in CI before this, and fails every time if the old comparison comes back. `commercialMistakesCanBeUndone.realdb.test.ts` also failed now and then: when a statement beat the delete sent with it, its next round asked for a second pool with the same dates, which is refused. Each round has its own year now, and the test passes whichever wins. The tests around it: 1332 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The first deal entered gets the first deal's rate, even if its closing date is later. A commission already recorded isn't worked out again.
- Commissions recorded before this keep the date Close was pressed.
- Changing a closed deal's closing date doesn't move its commission.
- Commission rates still have no screen; they are set through the API.
