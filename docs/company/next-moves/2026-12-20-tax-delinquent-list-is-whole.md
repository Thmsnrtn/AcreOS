## 2026-12-20 — Tax vertical: the delinquent list's total, tiles and pages cover the whole list (cloud lane)

**The defect.** I found it while preparing DEFECT-0171 for closure. The tax-delinquent entry left in `cappedListCallersRatchet` was not the capped storage getter. It was `taxDelinquentPipeline.getLeads`, which the pattern matched by name, and that query had its own fault:
- It read `limit × 4` rows from an offset of `(page − 1) × limit`, filtered that window by risk, and returned the window's size as `total`.
- On the Tax page, **"Total leads" therefore read at most 200 for any book** (the default limit is 50).
- "Critical" and "Avg equity" were computed in the browser over the 50 rows on screen.
- With a risk filter, consecutive pages overlapped.
- `getLead(id)` searched the top 200, so a lead ranked 201st answered 404.

**The fix.** `listDelinquentLeads` (renamed from `getLeads`) reads every tagged, live row once, using only the nine columns the mapper needs. It then derives risk, filters, summarises (`summarizeDelinquentList`: total, critical, avgEquityPercent over real figures only, withEquity) and slices the page.
- Risk lives in the `notes` JSON payload (the KNOWN DEBT above the type), so SQL cannot do this until the column-promotion wave.
- `getLead` maps its own row and now carries the soft-delete predicate. Before, it got that predicate through the list.
- The page's tiles read the server summary, and the page says "Showing the top N of M by score" when the list is longer than the page.

**Proof.**
- `tests/unit/taxDelinquentListIsWhole.realdb.test.ts` seeds 260 tagged leads, one soft-deleted lead and one untagged lead. 7 tests; 7 product mutations, all red:
  - the old window read;
  - the summary taken over the page;
  - getLead going back through the top 200;
  - either soft-delete predicate dropped;
  - critical miscounted;
  - the org predicate dropped.
- **Two pins rewritten to the new truth, not deleted:**
  - `taxDelinquentPipeline.test.ts`: "never average null equity" now runs behaviourally against `summarizeDelinquentList`, plus a pin that the tiles read the summary. Null-as-zero and page-side critical mutations are both red.
  - `leadReadersSkipSoftDeleted`: `getLead`'s UNFILTERED entry is removed, because it is filtered now.
- `cappedListCallersRatchet` baseline drops from 2 entries to 1. Only `routes-finance.ts` remains: the `/api/notes` UI list, documented as a deliberate newest-first read.

**Next.** DEFECT-0171's remaining ratchet entry is the deliberate `/api/notes` list. The registry closure text still waits on #1530, which edits that paragraph. The cloud lane then picks up the LAUNCH-DAY-CHECKLIST rewrite.
