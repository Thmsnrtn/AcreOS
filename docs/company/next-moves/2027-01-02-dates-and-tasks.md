## 2027-01-02 — Earnest money uses the contract's date, and cancelled tasks leave Today

**What was wrong.**
- Recording earnest money asked for the deposit day and a number of days, and added them up. A contract usually counts from its own date, so money sent three days later showed a last refundable day three days too late. The date couldn't be corrected, even when the seller gave more time.
- A cancelled task stayed on Today and turned overdue the next morning. "Open task" opened the pipeline, which shows no tasks. An urgent task ranked below a high one.
- A task about a deleted property or deal looked like any other.
- On a phone, the leads list has no export, bulk changes or stage and person filters, and nothing said that the full page has them.

**What changed.**
- The form asks for the "Refundable until" date. When the deal has a contract date on its assignment record, the person can type the inspection days and take the date that gives. Otherwise they type it. It is never worked out from the deposit day, which stays as a record.
- Each deposit still held has "Change the date". The server refuses a day that isn't on the calendar, and a change to a deposit already released, refunded or forfeited, also when that happens at the same moment.
- Old deposits keep their date. Where it is still the deposit day plus the days, the row says so and asks the person to check the contract.
- Today shows only tasks that are pending or in progress, with urgent ones above high. "Open task" opens that task on the Tasks page.
- A task whose property, deal or lead was deleted says so on Today and on the Tasks page.
- The phone's leads list has a "Full view" button, like a single lead and a single property.

**Proof.** Real routes and database for the deposit dates and for Today's tasks; the real pages for the form, the task link and the phone list. 27 deliberate breaks were each caught. The tests around it: 1812 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The contract date is known only for a deal with an assignment record. Other deals have nowhere to keep one, so the date is typed.
- A deposit recorded on or after 2027-01-02 but before this change was live has the old date without the note.
- Changing the date leaves no line in the deposit's history, which records changes of status only.
- Release, refund and forfeit don't check whether the deposit is already finished.
