## 2026-12-21 — The Pipeline header counts every lead and every deal by the shared vocabulary

**Lane:** cloud. **Branch:** `claude/pipeline-funnel-every-status-1797881165`. Base: main `0f6d8e69d`.

## What was wrong

The Pipeline page (Deals door, `/pipeline`) walks the whole lead and deal book, then works out its header figures from the rows. The page spelled each status filter inline, and the spellings had drifted from `shared/lifecycle/pipeline-status.ts`:

- **The funnel lost leads.** No stage held a lead in `contacted` or in `under_contract`, so those leads counted nowhere. The stages summed to less than the book.
- **"Active leads" meant two things on one page.** The header left out `dead` and `converted`, which is not a lead status, so closed leads counted as active. It also counted `archived`, `deleted` and the legacy `active`. The Leads tab badge left out `closed` and `dead`.
- **Deal figures used a status that does not exist and missed one that does.** They left out `dead`, which is not a deal status, and kept the legacy `closing` among active deals.
  - A legacy-closed deal's money sat in "in pipeline" and out of "closed".
  - The hero's "N active deals" and the Board badge counted it, and they also counted an administrative `deleted` deal.

## What changed

- **NEW `client/src/lib/pipelineFunnel.ts`.** It holds the funnel stages and four predicates, all keyed off the shared sets:
  - `isOpenLead`: in `LEAD_STATUSES` and not `TERMINAL_LEAD_STATUSES`;
  - `isActiveDeal`: `ACTIVE_DEAL_STATUSES`;
  - `isClosedDeal`: `CLOSED_DEAL_STATUSES`, which includes legacy `closing`;
  - `isHotDeal`.

  `FUNNEL_STAGES` is total over `LEAD_STATUSES`: every status is in exactly one stage, or is named in `FUNNEL_EXCLUDED_LEAD_STATUSES` (only `dead`). `contacted` joins Contacted, and `under_contract` joins Accepted.
- **`client/src/pages/pipeline.tsx`.** The header and the page now take every figure from that module: the funnel, "active leads", pipeline and closed value, hot and stalled deals, both tab badges and the hero. The only production caller is the real page.

## Proof

- **NEW `tests/unit/pipelineFunnelCountsEveryLead.test.tsx`** (5 tests).
  - Two tests check that the funnel covers the vocabulary.
    - They are built from `LEAD_STATUSES`, so a status added to the shared list fails until the funnel places it.
  - Three tests render the REAL page against a served book.
    - The book holds one lead per lead status and one deal per deal status, plus the administrative and legacy values.
    - The tests read the rendered funnel, header, hero, both badges and the money tiles.
- **Against main's page, 3 of 5 tests fail.** Main shows:
  - 13 active leads against 9;
  - 7 active deals against 5;
  - the funnel short by 4 leads;
  - the legacy closed deal's money counted in "pipeline".
- **Mutations: 9 of 9 fail the test.**

  | # | Mutation | Failing tests |
  |---|---|---|
  | M1 | `contacted` dropped from its stage | 2 |
  | M2 | `under_contract` dropped | 2 |
  | M3 | terminal check dropped | 1 |
  | M4′ | vocabulary membership dropped | 1 |
  | M5 | active deals spelled as "not closed or cancelled" | 1 |
  | M6 | closed means `=== "closed"` | 1 |
  | M7 | header "active leads" back on its inline filter | 1 |
  | M8 | Board badge back on its inline filter | 1 |
  | M9 | `dead` placed in the Closed stage | 2 |

  - One mutant survived and was equivalent: an explicit `ADMINISTRATIVE_LEAD_STATUSES` check alongside vocabulary membership.
  - Membership already excludes `archived` and `deleted`, so the redundant check was removed, and M4′ pins the membership check instead.
- **Gates:** `npm run check` rc 0 on the finished tree. Neighbours: every repo-sweep test plus the four pipeline pins, 405 files: 402 passed and 3 skipped; 6,068 tests passed and 69 skipped; rc 0.

## Not done / for the desk

- No server change. The page still loads the book by walking pages (DEFECT-0169's bounded walk, with its 20,000-row notice). That is unchanged and already pinned by `clientHonestyBatch2` and `campaignMergeTokensAreHonest`.
- Cloud-reported and unproven until audited.
