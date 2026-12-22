## 2026-12-21 — The sample-book markers are a leaf, so "not the sample book" never reads `LIKE 'undefined%'`

Cloud lane. Unticketed core residue under the desk's approved fallback. Found while proving the properties-and-deals slice: `w5bGrowth.realdb` failed 4 tests about half the time next to its neighbours, and passed alone.

## The defect

`server/services/onboarding/sampleFilters.ts` is where every "not the sample book" predicate lives (`realDeal`, `realProperty`, `realNote`, `realOffer`, …; DEFECT-0137). It built its APN pattern once, at module load:

```ts
import { SAMPLE_APN_PREFIX, … } from "./sampleSeeder";
const SAMPLE_APN_LIKE = `${SAMPLE_APN_PREFIX}%`;
```

`sampleSeeder.ts` imports `storage`. `storage` reaches `wholeBookReads` / `todayLeadFigures`, and those import `sampleFilters`. So the seeder and the filters sit in one import cycle. If sampleFilters is handed the seeder's exports before the seeder's body has run, the prefix is `undefined`, and every predicate renders `… apn LIKE 'undefined%'`. That matches nothing, so the sample book counts as the customer's own.

**Measured**, with the printed query from the failing run:
- params were `[org, "closed", "undefined%"]`;
- a seeded `SAMPLE-` closed deal counted as the customer's closed deal: outcome total 2 instead of 1, first-deal program closed 2 instead of 1, and the demo-data and founder-aggregate figures were wrong the same way.

**Trigger in the test runner:** `bulkDeleteDeals` fires its closed-sale retraction fire-and-forget, and that path was still loading modules when the test's own `import(customerOutcome)` reached sampleFilters. Vitest's module runner returns a module's partial exports across a cycle.

**Production:** the server bundle's module order was **not measured**. The fix removes the dependence on any order, so it does not need to be.

## The change

- **NEW `server/services/onboarding/sampleMarkers.ts`** holds `SAMPLE_LEAD_SOURCE`, `SAMPLE_APN_PREFIX`, `SAMPLE_APN_LIKE` and `SAMPLE_SEEDER_RECORDED_BY`. It imports nothing. A leaf cannot sit in a cycle, so whoever reads it sees the markers defined.
- **Server readers now import from the leaf:**
  - `sampleFilters.ts`;
  - `demoDataSeeder.ts` (it also reads the markers at module load);
  - `marketNetworkContributor.ts`;
  - `storage/sampleSeedRepo.ts`, which had its own `"SAMPLE-%"` literal with a "mirrors sampleSeeder" comment.
- `sampleSeeder.ts` imports the markers from the leaf and re-exports them, so its public names and every test that reads them are unchanged.

## Proof

- **Gate `tests/unit/sampleMarkersAreALeaf.test.ts`** (4 tests). It reads the whole server population (floor 1,500 files) with the TypeScript parser, never a scan. It asserts:
  1. the leaf has no import, `export … from`, dynamic `import()` or `require()`;
  2. no server file takes a marker from sampleSeeder — by named import, re-export, namespace property read, or a destructured dynamic import, whether a declaration or an assignment. The five files moved onto the leaf are pinned as leaf readers (vacuity);
  3. every zero-argument predicate in sampleFilters, loaded seeder-first in a fresh module graph, renders no `undefined` parameter. At least 12 render and at least 10 carry a marker.
- **On main:** 4/4 red. Honest note: test 3 fails on main because the leaf does not exist, not because it reproduces the cycle. The cycle is order-dependent and could not be forced deterministically in a unit test. The structural tests 1–2 are the gate against reintroduction.
- **Mutations of the product code: 7/7 red.**
  - sampleFilters back to the seeder's prefix;
  - an import added to the leaf;
  - the leaf re-exporting from the seeder;
  - a namespace read `seeder.SAMPLE_APN_PREFIX`;
  - a destructured dynamic `import("./sampleSeeder")`;
  - a predicate rendering an undefined marker;
  - sampleSeedRepo back to its own literal.

  The destructuring-assignment case stayed green on the first try, and the parse was widened until it went red.
- **The flake:** `w5bGrowth.realdb` plus its 46 non-realdb neighbours, on the properties-and-deals branch with this change copied in, passed 817/817 in five runs out of five. Before, it failed about one run in two (4 of 4 recorded failures had `"undefined%"` or both closed deals counted).

- **Neighbours:** every test file that names one of the six touched modules, 46 files / 756 tests, real database on: all green.

## Left open

- The cycle itself (`sampleSeeder → storage → … → sampleFilters`) still exists. Only the markers were taken out of it. Any other top-level read across it would have the same shape. None was found among the marker readers. A general "no top-level read across a cycle" gate was not built.
- `tests/unit/orgTypeWritersAskAuthority.test.ts` and `registryOnlyMaturityGuard.test.ts` mock `sampleSeeder` with marker values that sampleFilters no longer reads from there. They are harmless and left as they are.
