## 2026-12-21 — A rental's second month: leases past their end, named leases, returned deposits

### What was wrong
- A lease that ended 31 October with the tenant still there went silent. It stayed "active", rent stopped, Rent due said "No rent to post", and the expiry alert only looked at leases that had not ended yet. Renewing asked for an end date, so month to month could not be recorded.
- The rent roll named leases by eight characters of an id: open balances, rent due, the payment picker, the deposit clock. The commercial tab said "Property #42". With six similar units, a payment could go to the wrong tenant.
- A landlord who returned a deposit on day 15 still read "23 days OVERDUE", with nowhere to record it. A lease with no deposit had a deadline too.

### What changed
- Leases, Rent due and the lease ledger say the lease ended on its date, that no rent has been posted since, and offer Renew and End lease. If rent for later months is already on the ledger, they say that instead.
- A renewal can be month to month. The old lease keeps its end date; the new one starts the next day, and the missed full months are posted once, on the new lease. Nothing is posted by itself past the end.
- Ending a lease later than its end date warns that the time in between was never posted, and how to charge it.
- The daily expiry scan raises one in-app alert per lease and end date (type `lease_ended_undecided`, registered as a customer alert). It closes when the lease is renewed or ended.
- One helper names a lease everywhere (`shared/rental/leaseLabel.ts`): address, unit, tenants. A missing piece is said to be missing.
- The deposit clock takes a record: date and amount returned, date and way the statement was delivered, amounts kept and why. It then reads "Returned <date>" or "Statement delivered <date>". It can be corrected or cleared. A $0 deposit has no clock.
- Working the deposit out from a move-out inspection never overwrites a return or a statement already recorded. It is refused with the reason, and the record stays (found by the separate audit, which showed a recorded $1,200 return replaced by the worked-out figure).
- Itemized damage can come to more than the deposit when nothing was returned. The first version refused that statement.
- No migration: these columns existed on `security_deposits` and nothing wrote the dates. No money moves.
- If the leases cannot be read, the rent roll now says so instead of "No ended leases".

### Proof
- New: `rentMonthTwo.realdb.test.ts` (9, real routes, rent cycle, expiry scan and database), `rentMonthTwo.test.tsx` (8, real rent roll and leases pages), `rentMonthTwoRules.test.ts` (9, pure rules).
- 21 mutations: 20 turned a test red. The other removed one of two values that hold the renewal's first month and the other covered it; removing both turned the test red.
- After the audit: 5 more mutations, including the two breaks it found no test for (the pet deposit left out of the total; a return dated before a later walk-through refused). All 5 red.
- Neighbours: 152 files, 2515 tests. Six failed on the first run. Three were this change and are fixed: the alert-reader register, a copy-count floor for the new notice, and a database mock that did not know the route's new reads. Two source scans hit the 120 s limit on a loaded machine and passed with a longer one.
- The sixth, `todayKnowsANoteOrLeaseBook.realdb.test.ts`, was red every night between 00:00 and 06:00 UTC on main too: it counted days in UTC while Today counts them where the organization is. Its accounts are now in UTC, so both count the same days.
- `leaseEndRenewActions.test.tsx` now pins its date: its lease ends 2026-11-30, which the real calendar has passed.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- Clearing a deposit's record also clears the deductions worked out from an inspection; work them out again after.
- Leases are still only ended or renewed one at a time.
- A deposit amount cannot be added to a lease after it is created; the page says when none is recorded.
- The rent roll still works out the deadline from the lease's end date, not from a later move-out inspection (already queued in `docs/autonomous/TRUTH_SWEEP_QUEUE.md`).
- `earnest-money.tsx` also names deals by a short code. It is not a rental page, so it was left.
