## 2026-12-21 — Pax `recall_facts` returns the newest facts, not the oldest

**Lane:** cloud. **Ticket:** desk defect, recall_facts observation 1 (#1043, 7902130998), as its own slice and not folded into M-2.

### The defect
`recall_facts` in `server/ai/tools.ts` read `pax_memory` with `.limit(n).orderBy(updatedAt)`, which is ascending. For any org holding more facts than the limit (default 10), Pax recalled the org's ten OLDEST facts. Whatever it had learned most recently could never come back.

### Red on main first
`tests/unit/paxRecallFactsNewestFirst.realdb.test.ts` seeds 12 facts with distinct `updatedAt` values and calls the real `executeTool("recall_facts", …)`. All 3 tests fail on main:
- the default limit returns facts 01–10 instead of including fact 12;
- the first result is fact 01 where fact 12 was expected;
- `limit: 3` returns [01, 02, 03] instead of [12, 11, 10].

### Fix
`.orderBy(_desc(pm.updatedAt))`, with `desc` added to the existing dynamic `drizzle-orm` import. One line of behaviour.

### Falsified
Each mutation was applied to the product code, then restored and confirmed byte-identical with `cmp`:
- ordering by `createdAt` ascending: 3/3 red;
- dropping the `orderBy` entirely: 3/3 red.

### Deliberately NOT touched
Observation 2 (recall_facts reads the whole org's facts, not one person's) is founder-level and with Tom. This slice does not change the scope of what is read in either direction, only its order.

### Gates
- New test: 3/3 green.
- Neighbours: 10 files / 162 tests green (Pax tool population, real-effects, dispatch, whole-book reads, asks, stance).
- The pre-commit hook ran on the commit. A full `npm run check` was NOT run for this one-line change; CI is the verifier.
