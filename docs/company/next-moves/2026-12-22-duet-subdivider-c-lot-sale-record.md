## 2026-12-22 — Duet parked lane: Pax records a lot sale, on the account's tap

Targets `subdivider` (c) and `developer` (c) Pax wiring. No status claim; the desk grades.

What landed on the branch `claude/duet-subdivider-c-lot-sale-record`:
- `record_lot_sale` (server/ai/lotSaleTools.ts), the Pax twin of
  POST /api/lots/:childId/realize-cogs (server/routes-lot-basis.ts). It books
  the lot's allocated basis as cost of goods through the same `realizeCogs`
  engine, marks the lot sold, and withdraws its listings through the same
  `withdrawListingsForUnheldProperty`.
- Approval-required like `record_exit_facts`: in APPROVAL_REQUIRED_TOOLS, in
  the pax-controls waits-for-a-tap group, `write-pinned-absent` in the
  resolver dispositions, a morning-brief label, a capability row
  (sends / witnessed / financial_write), intent scope finance, and the
  underwriting and documents role lists. Pax's call parks an ask; the tap
  replays it through `executeApprovedAsk`, whose witnessed audit is the receipt.
- Stricter than the route, on purpose: a recorded sale is refused rather than
  overwritten; a lot under a redeemable tax position is refused
  (`taxHoldRefusal`); the closing date is required and must be a real
  calendar date.

Proof:
- tests/unit/paxRecordLotSale.realdb.test.ts, 7 cases: red on main (7/7
  fail), green on the branch (7/7). The twin case runs the route on one lot
  and Pax's ask plus the tap on an identical lot, and compares the
  allocation, the property and the listing.
- Mutations, each caught: deleted lots not excluded; recorded sale
  overwritten; tax hold skipped; date not round-tripped; missing date
  defaulted to today; COGS taken as the sale price; listings left on the
  market; sold date set to today; org scope dropped on reads and writes;
  the tap gate removed (kernel list and tap group). Removing the tool from
  the kernel list alone is caught by the registry tests.
- One mutation survived, by design: dropping the org scope on the two reads
  alone leaves the writes org-scoped, so another account's lot still gets
  refused with nothing written. The test covers the whole cross-account
  case instead.
- paxWitnessedSend.test.ts gets the new tool's fixture, as its per-member
  vacuity check requires.

For the founder (not changed here): the realize-cogs route itself has
no tax-hold check and overwrites a sale that is already recorded (its update
has no `realized_at IS NULL` guard), and it defaults a missing closing date
to today. Pax's twin refuses all three. Whether the route should match is a
product call; this PR leaves the route as it is.

Next: the subdivision plan records, if a route twin exists that is not core-only.
