## 2026-12-21 — A lease can be ended and renewed, a rented property can't be deleted out from under its leases, and a repair invoice can be entered

Rental hunt findings 1, 3 and 4.

### What was wrong

- **A tenancy could never end.** An active lease had no End or Renew button. After a tenant moved out they were charged every month, the unit stayed "occupied", and the deposit deadline never appeared.
- **The routes that existed were not safe to put behind a button.** Changing one field of a lease reset its deposits, rent day, liability and Section 8 flag. Renewing twice made two active leases, and renewing dropped the commercial and late-fee terms and stopped charging the old lease at once.
- **Deleting a property left its leases charging.** Rent was still posted, and called late, for a building that was gone.
- **A repair invoice could not be entered.** "Mark done" never asked. "Roll in maintenance" therefore found nothing, every time, and said it had worked.

### What changed

- **End lease** (`POST /api/leases/:id/end`, a button on each active or awaiting-signature row).
  - Takes the move-out date (today or earlier) and how the lease ended.
  - Rent stops, the unit reads vacant, and the tenant becomes "former" unless they are on another running lease.
  - The deposit record opens from the amount already on the lease and its deadline is computed. No amount is assumed, and nothing is written or sent to the tenant.
  - Rent already posted for later months is listed in the result and stays on the ledger. There is no way to void a rent charge, only a payment.
  - A move-out part-way through a month names the full month that was posted. AcreOS does not prorate it.
- **Renew** (a button on each active row; `POST /api/leases/:id/renew` rebuilt).
  - Two clicks make one renewal.
  - The old lease keeps charging until the day before the new term, then stops. No month is charged on both.
  - All terms carry over, at the rent in force on the day (a stepped commercial rent included).
  - The result says what still needs a person: a changeover month neither lease will post, a voucher split that no longer adds up, later rent steps that were not copied, and prepaid rent held on the old lease.
- **Partial updates** to a lease, a tenant or a unit change only what was sent. The tenant one was resetting status to "applicant" and dropping texting consent.
- **Activating a lease** makes its applicants "active", as the Tenants page already said it did.
- **Deleting a property**, one or in bulk, is refused while it has running leases, with the count and what to do. Leases already left on a deleted property are no longer charged or called late.
- **Marking a ticket done** asks for the invoice amount (optional) and notes. An invoice that arrives later can be added to a finished ticket. "Roll in" says plainly when no completed ticket has an amount.
- **Two small follow-ons outside the main files.** Rent still owed on an ended or renewed lease can still be collected by card. An ended lease can't be made active again by its old signing packet.

### Proof

- `tests/unit/leaseEndAndRenew.realdb.test.ts`: 12 tests on the real routes, the real daily rent job and a real database.
- `tests/unit/leaseEndRenewActions.test.tsx` (4) and `tests/unit/maintenanceInvoiceIsAsked.test.tsx` (12) on the real pages.
- 26 mutations, one per behaviour above; each turned its test red and was restored. Two clicks at once are forced to overlap by holding the lease row from a third connection, so removing either row lock fails every time.
- Neighbours: 90 test files, 1,471 tests, all passed (run with the real database).
- `patchSchemasDropDefaults` register: three rental entries removed (8 to 5). Org-scope register: the renew route's entry removed.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- **Void a rent charge.** Charges posted past a move-out can only be reported. They still count in aging.
- **Prepaid rent does not follow a renewal.** Credit is held per lease. The result says so.
- **A mid-month changeover posts no rent for that month** on either lease, because AcreOS holds no proration term. The result says so.
- **A sold property keeps charging its leases.** Only deleted ones stop. Selling with a tenant in place has no flow of its own.
- **For the founder:** whether End lease may ship before the deposit letter does. It shows a deadline, marked preliminary, and sends nothing.
- **Not touched:** finding 2 (years of rent posted for a hand-entered sitting tenant), finding 5 (STR T-12), finding 6 (lead paint: the year built is never asked).
