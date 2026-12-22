## 2026-12-21 — Two invented metrics with no caller are gone: campaign "benchmarks" and customer Pax "quality"

**Seat:** cloud lane. These are items 3 and 4 of the 2026-12-18 campaign-metrics entry (`2026-12-18-campaign-open-metrics-honest.md`).

### What was wrong

- **`getCampaignBenchmarks()`** (`server/services/campaignEnhancements.ts`) returned a 31% open rate, a 4.2% response rate and a 1.8% conversion rate. No source backs those figures, and nothing in production called the function. The 12-18 entry said to delete it, and the campaign-engagement gate carried it as a known defect.
- **`GET /api/evolution/pax-quality`** (`server/routes-platform-features.ts`) served `analyzePaxResponseQuality(orgId)` to any signed-in customer. The function ignored the org. It returned five hard-coded "patterns" rated 4.5 down to 3.2, with frequencies that always summed to a "responseCount" of 100. It was the same for every organization, every time, presented as measured. No client calls the route. Measured Pax quality already exists at `GET /api/founder/pax-quality` (`server/routes-pax-quality.ts`), which reads the real thumbs ratings on `ai_messages`.

### What changed

- Deleted the function, the route and `analyzePaxResponseQuality` / `PaxQualityMetrics`. Each leaves a dated tombstone comment saying what it was and why it went.
- `tests/unit/campaignEngagementIsMeasuredOrAbsent.test.ts`: the `campaignEnhancements.ts :: avgOpenRate` register entry is removed. The register may only shrink, and a constant rate default in that file now fails the gate.
- `tests/unit/enhancements.test.ts`: "returns valid campaign benchmarks" pinned the invented rates as positive. It is rewritten to the new truth, which is that the module offers no benchmarks it cannot source. The rewrite is dated and the test was not deleted.
- New `tests/unit/noFabricatedCampaignOrPaxMetrics.test.ts`. It parses every non-test `.ts` file under `server/` with the TypeScript compiler and checks that:
  - no file registers `/api/evolution/pax-quality`, on any router or in any file;
  - no object literal pairs a numeric-literal `rating` with a numeric-literal `frequency` (the shape of the invented distribution, under any function name);
  - the two deleted exports stay deleted.

  Vacuity floors: more than 1,000 files read, and the walker must find the two sibling `/api/evolution/*` routes and `/api/founder/pax-quality`. Canaries cover a route in another file, a renamed fabrication with negative literals, a measured (computed) rating that must NOT trip, and the defect inside a comment that must not be read.
- `scripts/ratchets/reachability.json`: `unreachedExports` goes from 382 to 381. That baseline was stale-high once the dead export was gone, so it is lowered in the same commit.

### Proof

- New, rewritten and register tests: 3 files, 159/159.
- Falsified by mutating the governed code (each restored afterwards):

  | Mutation | Result |
  |---|---|
  | M1: main's `contentEvolution.ts` | 2 red (distribution shape, export) |
  | M2: main's `routes-platform-features.ts` | 1 red (route) |
  | M3: main's `campaignEnhancements.ts` | 3 red (engagement gate, enhancements pin, export) |
  | M4: the same distribution under a new name in another file | 1 red |
  | M5: the deleted route registered from `routes-pax-quality.ts` | 1 red |

- Neighbours (every test naming these modules, the route manifest or module maps): 27 files, 533 tests. Before the baseline was lowered, 1 failed (the reachability stale-high described above). After lowering, `reachabilityGate` is 30/30.
- `npm run check`: rc 0.

### Left open

- Items 2, 5 and 6 of the 12-18 list remain:
  - `campaign_variants` counters have no writer;
  - `sequence_performance` opens and clicks come only from a caller-asserted POST;
  - `PUT /api/campaigns/:id` accepts client counters.

  Each is partly a product call about what to measure, not only a deletion.
- `POST /api/evolution/subject-lines/:campaignId` and `GET /api/evolution/domain-whitelist` are untouched. I did not audit them here.
