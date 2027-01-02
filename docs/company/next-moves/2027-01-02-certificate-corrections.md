## 2027-01-02 — A tax certificate typed wrongly can be put right, and the redemption clock shows them all

**What was wrong.** Once a tax certificate was saved, its amount, sale date, parcel, county and rate could not be changed on any screen. Cancelling it and adding the right one only worked if the parcel, county or sale date was the wrong part: with those the same, the cancelled one stood in the way. And the redemption clock listed the first 500 certificates and said nothing about the rest, while the counts on top included them.

**What changed.**
- The clock panel has a new button, "Correct what was typed", for owners and admins, the same people who can update a status. It corrects the amount paid, sale date, parcel, county, rate, certificate number and type. Interest and the redemption amount follow.
- A deadline RangeMeridian worked out from the sale date is worked out again by the same rule as before, and the screen says the old and new date. One entered from the county's records is kept unless a new one is entered with where it came from, and the screen says it was kept. No state rule changed.
- A certificate cancelled only because it was typed wrongly is corrected and made active again in the same form. Adding or importing the same one again now says that. It is still one certificate, so its notices and payments stay with it.
- A correction that would match another certificate is refused in plain words, and nothing is changed.
- Redeemed: what the county paid and the day stay as recorded. Deed held: a date that would still let the owner redeem is refused. Linked to a property: the parcel and county can only be corrected to match that property, which keeps its own price and date. A quiet-title case follows the new parcel.
- A notice already on record keeps what it said and is marked as having the old figures. A corrected notice can be sent the same day.
- Each correction, with the old and new values, is in the audit log and on the position record. A new deadline is also on the tax calendar. Alerts follow the new parcel and deadline.
- The clock shows 100 certificates at a time with the full count, and a search by parcel, county or certificate number, on a computer and a phone.

**Proof.** A new file of 29 tests runs the real page, routes and nightly job on a database. 46 deliberate breaks were each caught; seven got past the first version of the tests, which were made stricter. The tests around it: 1481 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The state can't be corrected, because each state has its own rules. Cancel it and add it again in the right state.
- The certificate picker for a quiet-title case still reads only the first 500 of each status.
- Corrections are kept in the audit log, so they leave the position record when old audit entries are cleared.
- Changing "owner-occupied at the sale" still moves the deadline overnight, not at once.
