## 2026-12-21 — The Leads and Properties pages count the whole book; the score's SQL mirror is pinned to the JS score

Cloud lane. The client half of DEFECT-0171, plus a drift it exposed.

**The defect.** The card above the Leads list read "Lead quality distribution — {n} total", with a tier bar (A/B/C/D) and "{n} overdue for follow-up". `client/src/pages/leads.tsx` built all of it by filtering the rows of the page on screen, which is 25 rows by default. So a 3,000-lead book read "25 total", and the tier mix and the overdue count described one page. Paging or searching changed the "total".

**The same defect in the two headings.** The Leads heading read "{n} leads — buyers, sellers, and warm intros." from `leads.length`, and the Properties heading read "{n} properties across your portfolio" from `properties.length`. Both pages already held the server's `total`, and the paginator under each list used it. The headings counted the page instead. An empty page of a non-empty book said "No leads yet."

**A second defect, found while building the fix.** The count needs the lead score in SQL. `leadRepo.computedScoreSql` already mirrors the nurturer's `calculateLeadScore` for the hot/warm/cold list. Its comment said `tests/unit/leadStageSql.test.ts` pinned the two together. That file never existed, and the mirror had drifted. The nurturer adds its recency penalty only when it is negative. The SQL added `greatest(days × −2, −20)` unconditionally. So a lead whose last contact was dated in the future scored +0 in JS and up to +20 in SQL. A stage-filtered list could then hold a lead whose own badge put it in another stage.

## What changed

- **`shared/leads/leadQualityTiers.ts`** holds the tier floors (A 80, B 60, C 40), `leadQualityTierOf` and the overdue rule (more than 7 whole days since the last contact, or since creation if never contacted). The row badge's `getScoreTier` now reads it too, so the badge and the distribution cannot disagree on a band.
- **`server/storage/leadQualityFigures.ts`** counts in one aggregate over every live lead the list can page through. It uses the list's predicate (not soft-deleted) and the list's assigned-only narrowing. That narrowing includes the list's own rule for an assigned-only caller with no team member: unassigned leads only. The projection is counts only.
- **`GET /api/leads/quality-distribution`** (`server/routes-leads.ts`) is registered with the other literal `/api/leads/*` reads, ahead of `/:id`.
- **`client/src/components/leads/LeadQualityDistribution.tsx`** renders the server's figures.
  - Its query key is `["/api/leads", "quality-distribution"]`, so every lead mutation that refreshes the list refreshes it.
  - An empty book renders nothing. A failed read renders the compact `QueryErrorState`, never an empty book.
  - `leads.tsx` renders it in place of the inline tally.
- **Both headings read `serverTotal`** (`leadsResponse?.total`, `propertiesResponse?.total`). The Leads heading's branch is chosen by the same figure. The Properties heading still renders nothing until the first response arrives.
- **`computedScoreSql`'s recency term only subtracts** (`least(0, greatest(days × −2, −20))`). Its comment now names the pin that exists.

## Proof

- **New `tests/unit/leadScoreSqlLockstep.realdb.test.ts`** (5 tests, real database).
  - A 180-row grid covers every status × nine contact ages (never, past, on both sides of 7 days, future) × responses, cycling source and engagement. `computedScoreSql` equals `calculateLeadScore` on every row.
  - Vacuity: the scores span 0 to 100, and 40 rows are future-dated.
  - Each SQL stage band holds exactly the rows `segmentLead` puts in that stage.
  - The route's figures are hand-computed from the weights, with rows on each tier floor (80, 60, 40). The count leaves out a deleted lead and another org's lead. It includes a never-contacted recent lead that is not overdue, and a future-dated contact that the old SQL put in B.
  - The assigned-only narrowing is tested both ways, and an empty org reads zero.
- **New `tests/unit/leadQualityDistributionRendersTheBook.test.tsx`** (4 tests).
  - It renders the real component through the app's own default query function, with figures no page could produce. It reads only the endpoint and prints its figures.
  - Empty renders nothing; a failure is an error.
  - It parses `leads.tsx` with the TypeScript AST (comments never visited) and confirms the page renders the component once and prints no distribution copy itself. Vacuity floors check that the parse read the page.
- **New `tests/unit/listHeadingsCountTheWholeBook.test.ts`** (2 tests). It parses both pages with the TypeScript AST and checks four things:
  - `serverTotal` is the response's `total`.
  - Every `plural(…, "lead")` count is `serverTotal`.
  - The conditional that chooses the Leads heading reads no `.length`.
  - The one `PropertyListHeading` `count` reads `serverTotal` and no `.length`.
- **Mutations: 13 of 13 red.** Each file was restored and confirmed with `cmp`.
  - M0: main's recency term back. 4 red.
  - M1: the soft-delete predicate dropped.
  - M2: the org predicate dropped.
  - M3: the route ignores the assigned-only narrowing.
  - M4: overdue ignores the creation date.
  - M5: the A floor exclusive.
  - M6: the B floor exclusive.
  - M7: the component reads `/api/leads`.
  - M8: no error branch.
  - M9: main's `leads.tsx` restored. 2 red.
  - H1: the Leads heading counts `leads?.length`.
  - H2: the Leads heading is chosen by `leads.length > 0`.
  - H3: main's Properties heading restored.
- **Neighbours: 125 files / 2,279 tests.**
  - The first run had 3 failures, all in `purposeLedgerCensus`. It read the aggregate as a person read because the inline `${score}` templates put braces inside the `select({…})` projection, and the census reads a projection with nested braces as a whole-row read.
  - The fragments are now named constants, so the projection is the brace-free, contact-free count shape the census documents. That is what the query is. The census and both new files are 24/24.

- **`npm run check`: every step passes.** The first full run stopped at `check:tests` (150 against a baseline of 148). Both new errors were in the new real-database test, which spread a `Set` into `Math.min`; it now builds an array. The second run passed `check:app` and `check:tests` (148), then stopped at `lint:ledger-refs`. The new files were not yet tracked, and the registry line named the pin that never existed by its filename. After the files were staged and the line reworded, the chain from `lint:ledger-refs` onward ran with rc 0. The reword touched only the registry prose, which neither type-check reads.

## Left open

- With a search or filter applied, the server's `total` is the filtered count, so the headings count the filtered book. That is the same set the old headings were paging through, now counted in full.
- `useProperties()` on Today only asks whether any property exists, so it is left alone.
- Other client tallies of a paged or capped list still exist outside this slice. `pipeline.tsx` walks up to 20,000 rows and already says when its walk may be short. The rest of the client-side population has not been enumerated here.
- DEFECT-0171 stays OPEN; a progress line is added to the registry.
