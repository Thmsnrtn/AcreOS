## 2027-01-01 — A December closing entered in January is December's commission, and five smaller wrong answers

**What was wrong.** A commission was dated by when Close was pressed, not by the deal's closing date. A December closing entered in January counted in the new year, in the year's totals, the statement and the rate tier. Pax also answered about deleted properties, called a buyer's "pre-approved" tick proof of funds, and sent customers to a screen for setting commission rates that doesn't exist. Given a date like February 31, it answered a rent payment with a database error. The earnest money page said RangeMeridian would hold back a payout until the wire was verified, though RangeMeridian never holds or sends the deposit.

**What changed.**
- A commission is dated by the deal's closing date where the account is. A closing date still ahead counts as the day Close was pressed.
- Pax's parcel passport, listing text, stays and stay performance refuse a property that has been deleted.
- Pax says a buyer is marked pre-approved, and no longer says proof of funds.
- Pax says there is no screen for commission rates yet, as the Commissions page already does.
- A rent payment dated on a day that doesn't exist is refused in plain words, and nothing is recorded.
- The earnest money page says RangeMeridian doesn't hold or send the deposit, so nothing there can stop a wire sent to the wrong account.

**Proof.** `dealStageCloseCommission.realdb.test.ts` closes a deal dated last December, one at a time and in bulk, and reads both years. `paxLooksUpWhatIsThere.realdb.test.ts` asks each Pax lookup about a live and a deleted property, against a real database. Seven deliberate breaks, one at a time, each failed a test. The tests around it: 1332 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Commissions recorded before this keep the date Close was pressed.
- Changing a closed deal's closing date doesn't move its commission.
- Commission rates still have no screen; they are set through the API.
