## 2026-12-21 — The night-cap snapshot endpoint is retired

Cloud lane. This is founder ruling 7 (desk comment 7912382250, Tom directly, 2026-12-21): "RETIRE `GET /api/night-cap/snapshot`." It was a founder-approved deletion.

**Why it could go.** The night-cap and evening-review pages were removed in Lens 4, Fix 4. The endpoint stayed "for any Today-page consumer", and none ever appeared: nothing in the client called it. #1582 (landed) had just made it stop inventing monthly expenses, which is what surfaced the question of whether anything read it at all.

## What changed

- **`server/routes-night-cap.ts` deleted** (299 lines).
- **`server/routes.ts`.** The "Epic A: Evening Review Dashboard" mount block is gone.
- **`server/routeManifest.ts`** and its snapshot lose the `routes-night-cap` entry.
- **`scripts/schema-column-baseline.json`.** The two `routes-night-cap` entries (`deals.salePrice`, `deals.title`) are gone with the file; `entryCount` 173 → 171. That baseline only shrinks.
- **Ratchets lowered where the deleted file took occurrences with it.** `colon-any` 1214 → 1210 and `self-fallback` 131 → 130. Both were measured by `npm run check` on this tree, which reported them stale-high, and both are lowered in the same commit.
- **`client/src/App.tsx`.** The comment that said the endpoint "remains for any Today-page consumer" now says it was retired.
- **`tests/unit/nightCapInventsNoExpenses.realdb.test.ts` → `tests/unit/nightCapSnapshotIsRetired.test.ts`.** The pin is rewritten to the new truth rather than deleted. What it proved (no invented expenses) is moot once the endpoint is gone; what it now proves is that the endpoint stays gone.

## Proof

**The new pin, `nightCapSnapshotIsRetired.test.ts`, has 4 tests.**
1. The route file is not on disk.
2. No `ROUTE_MANIFEST` entry matches `/night[-_]?cap/i`, with a floor of more than 200 entries.
3. No server source holds a string or template literal naming `night-cap`.
   - It is a TypeScript parse over `listServerSources()` (more than 1,500 files), so the comments recording the retirement are never read as the endpoint.
   - Vacuity: `server/routes.ts` yields more than 500 literals, including a known live path.
4. The real route graph, built by `registerRoutes`, holds no GET handler for `/api/night-cap/snapshot` beyond what matches a never-mounted path.
   - The walk descends into every mounted sub-router with the prefix it consumed.
   - The same walk finds the live `/api/deals` endpoint (vacuity), and the root stack holds more than 200 layers.
   - A status-code comparison was tried first and could not work. Every `/api` request is authenticated before routing, so mounted and unmounted paths both answer 401 to an anonymous caller. The first draft of test 4 went red on exactly that, which is how it was caught.

**Mutations: 5 of 5 red.** Each file was restored afterwards.
- The route file put back on disk.
- The manifest entry put back.
- The router mounted again under `/api/evening`. The literal scan and the graph walk both catch this.
- The path assembled at run time (`'night' + '-cap'`). Only the graph walk catches this, and that is why test 4 exists: it was green under the first three tests alone.
- A sub-router mounted under a computed prefix (`['night', 'cap'].join('-')`). This proves the walk descends.

**Neighbours.** Every test naming the schema-column baseline, the route manifest, server-emitted links, `routes-night` or `night-cap`: 14 files / 226 tests.

**`npm run check`** — see the PR.

## Left open

- **`tests/production-smoke.spec.ts` still lists `/night-cap`** among client paths. It is a client URL, not the API, so it is out of this ruling's scope.
- **`handoff/client-reference/`** still holds the old page as a frozen reference copy. It is not built or served.
