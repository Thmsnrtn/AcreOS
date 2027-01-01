## 2027-01-01 — After a rent increase, the rent screens, Pax and the renewal email give the new rent

**What was wrong.** A lease can have increases scheduled on its Commercial tab. When the month came, rent was charged at the new amount, but almost everything that says what the rent is still gave the rent the lease started at. For example, a lease that went from $5,000 to $5,500 was charged $5,500, while the Leases page, the property's card, the Rent roll's lease list and payment hint, Pax and the property analytics said $5,000. The cash-flow forecast was $500 a month short. The renewal email told the tenant their current rent was $5,000.

**What changed.**
- One place on the server now works out a lease's rent for a month from its starting rent and its increases. Billing loads the increases from the same place.
- The renewal email and the other steps of those workflows give the rent for the current month. If the increases can't be read, nothing is sent and the next day's run tries again.
- Pax's rent roll, lease list, lease ledger and lease abstract give the rent now, with the starting rent beside it where the lease itself is described.
- The forecast steps up in the month an increase takes effect, and matches what will be billed.
- The Leases page, property cards, and the Rent roll's lease list and payment hint show the rent now. Adding an increase refreshes them.
- Property analytics counts the rent now, so net operating income, cap rate and debt coverage follow it.
- "Now" is the month where the account is, not the server's. A lease that has ended keeps the rent of its last month.
- The starting rent stays on the lease, and the Commercial tab still works its steps out from it.
- A test lists every place that reads the starting rent, and why. A new one fails until it uses the shared answer or is added with a reason.

**Proof.** The real routes, Pax, the forecast and the renewal event were run against a real database on four dates around two increases: before, the evening before in the account's own time zone, the first day, and after the second. Twenty-four breaks, each old behaviour among them, were put in one at a time, and a test failed every time. The tests around it: 2965 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The suggested late fee still works from the starting rent. Other unmerged work is changing that code, so it was left alone.
- The list of leases that would be charged also carries the starting rent. No screen shows it.
- A lease sent out for signature names its starting rent and not the increases scheduled on it.
