## 2026-12-22 — Duet parked lane: Pax reads one stay's P&L

Targets `short_term_rental` (c) Pax wiring, the "per-stay P&L" read the
2026-12-07 scorecard names in the STR (c) gap ("Read tools (stays, metrics,
per-stay P&L, turnovers) plus a record path"). No status claim; the desk
grades.

What landed on the branch `claude/duet-short-term-rental-c-stay-pnl-read`:
- `get_str_stay_pnl` (chat) and `get_str_stay_pnl_view` (support), the Pax
  twins of GET /api/reservations/:id/pnl, the per-stay P&L on the Bookings
  tab. Both go through one shared read, so Pax and the screen give the same
  lines, allocation and net.
- To share it, the route's body moved unchanged into
  server/services/rental/stayPnlRead.ts (`readStayPnl`); the route now calls
  it and returns the same JSON. The route's own tests pass unchanged.
- The tool lives in a new file, server/ai/strStayPnlTools.ts, so it does not
  touch server/ai/strTools.ts, which open PR 1617 edits.
- Read-only wiring like `get_str_underwriting_decision`: definition,
  pause-safe list, dispatch case, underwriting and documents role lists, the
  support view, its pause-safe list and case, the resolver subset,
  pax-controls reads and support lists, intent scope finance /
  financial_read, the app-intent lists, a `variant` resolver disposition,
  capability rows for both, and the regenerated capability inventory. The six
  tests that pin the resolver subset whole get the new view.
- Stored values only: an unrecorded fee is null and the net is then null; no
  operating expense recorded means no allocation and a null net. Each case
  carries a caveat telling Pax not to compute around it. No guest name is
  shaped. It writes nothing.

Proof:
- tests/unit/paxStrStayPnl.realdb.test.ts, 6 cases, with stays and expenses
  recorded through the real POST routes: red on main (6/6 fail), green on
  the branch (6/6). The twin case compares every line, the allocation, the
  nights and the net with the real route, checks the hand-worked figures
  (3 of October's 31 nights bear $30.00 of $310.00 utilities; mortgage
  interest and another account's expense row never enter; net $390.00), and
  checks chat equals support.
- Mutations, each caught: stay lookup without the account filter; expense
  rows without the account filter; guest name shaped; a missing fee read as
  zero; stay id format check dropped; no-expense caveat dropped; support twin
  passes the wrong argument; allocation hidden; missing-fee caveat dropped.

Not in this PR: the two turnover routes (GET and POST
/api/properties/:id/turnovers). routes-rent-ledger.ts says they still have no
screen and are held for a product decision, so I left them for that
decision. Possible merge friction: PRs 1615 to 1618 and 1620 to 1623 add
rows to the same registry files (tools.ts, supportAgent.ts, pax-controls,
capabilities, dispositions, intents, the inventory and the six pinned tests).
Whichever lands second may need a merge of origin/main; no logic overlaps.
