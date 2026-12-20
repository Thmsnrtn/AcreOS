## 2026-12-20 — Duet parked lane: a subdivision plan's road frontage total keeps its decimals

Founder ruling 2026-12-20 on the finding reported in #1517: change the column, do not round. Not a bar-ledger item; no status claim.

Done:
- `migrations/0331_subdivision_plans_road_feet_numeric.sql` widens `subdivision_plans.total_road_feet` from integer to numeric (destructive-reviewed: every stored whole number is kept exactly; rollback recorded). Mirrored as the 0331 block in `scripts/migrate.mjs` and pinned in `scripts/migration-checksums.json`.
- `shared/schema/subdivision.ts` reads the column as `numeric(..., { mode: "number" })`, so the plan API still returns a number and the client's `number | null` types hold.
- `tests/unit/subdivisionPlanRoadFeetDecimal.realdb.test.ts`: 3 cases. On main's integer column: 3 of 3 red (column reads `integer`; fractional create answers 500; the stored whole total reads as a number). Branch: 3 of 3 green, and the existing plan case in `parkedRawQueryReads.realdb.test.ts` still passes. Mutations, 3 of 3 red: schema back to `integer()` (reads 219), numeric without number mode (reads `'219.75'`), route rounds the total (stores 220).
- `node scripts/migrate.mjs` applied the change to a repo-built database and a second run was a no-op (exit 0 both times). lint:migrations, lint:schema-journal-sync and lint:schema-migrate-mirror pass.

Not in this change:
- The plan editor and Subdivision tab print the total as given (`${p.totalRoadFeet} ft road`), so a fractional total shows its decimals unformatted. A display format is a design call.

Next: back to watching the open parked-lane PRs (#1513, #1515).
