## 2026-12-30 — A closed sale marks the property sold, and a sold rental stops charging rent

**What was wrong.** Closing a sale deal left its property "owned" or "listed", with no sold price or date, until somebody typed them in. A rental marked sold went on charging the tenant rent every month.

**What changed.**

- When a sale deal closes, its property is marked sold, at the agreed price and on the deal's closing date, and its listing comes down the way it does for a sale marked by hand (`server/storage/saleAtClose.ts`). It runs where every close is written (`dealRepo`), so the deal's form, the board, a bulk move, Pax, a workflow, the title company and a past sale added from a file all do it.
- Only blanks are filled. With no agreed price, or $0, the price stays blank. With no closing date, or one still ahead, the date stays blank. A price or date given on the deal after it closed is carried over, unless somebody changed the property since.
- The property is left alone when the records say it was not the organization's to sell: an agent's client deal, a contract assigned to a buyer, a purchase or the buying side of a double close that has not closed, or a parent property whose lots are sold separately.
- Undoing a bulk close, or signing an assignment on the sale afterwards, puts back only what the close wrote.
- The tax report counts the sale once, on the sale deal. A property marked sold with no date is no longer counted as an unrealized gain.
- No rent is charged for a month that starts after the sale (`planRentCharges`). The month the sale falls in is charged whole. This covers the daily job, Rent due, Pax, the rent roll import, the next due date on a receipt and the cash forecast. Charges already made stay, stay owed and can be paid.
- Take the sold mark off, or move the date later, and the next daily run charges the months in between.
- Sold with no date: nothing new is charged until the date is given. A month held back is charged by itself later; one charged by mistake stays on the tenant's account until somebody voids it.
- The Leases page, Rent due and Today tell the landlord the property was sold, that new rent has stopped, and to end the lease. With no sold date they ask for it, and Rent due links to the property to add it. The lease is never ended for them.

**Proof.** 40 of 41 deliberate breaks in the new code each fail a test. The other removes one of two checks that keep the Today notice to once per sold date; removing both fails a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Sales closed before this change are not filled in. Their properties still need marking by hand.
- Undoing a close does not put the listing back up. That was already so for a sale marked by hand.
- Deleting a closed sale deal, or pointing it at another property, leaves the first property sold.
- When a sale does not mark the property because the records say it was not theirs to sell, only the log says so. The person closing the deal is not told.
- A double close entered with the sale closed before the purchase ends as "owned", not sold.
- Rent already charged for months after the sale is not removed. The landlord voids it.
- The Today notice appears with the next daily check, not at once. The lease pages show it straight away.
