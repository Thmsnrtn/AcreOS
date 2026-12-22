## 2026-12-21 — Tests that scan the server through a shared helper get their time limit, and the founder bundle gets room

### What was wrong
- **Coverage went red on four pull requests at once** (#1606, #1608, #1611, #1612), always on `propertiesAndDealsAreDeletedByStatus.test.ts`. It parses every server file through `tests/helpers/serverPopulation.ts`, needs more than 30 seconds under the coverage run, and had no longer limit declared. It arrived with #1604 and passed there by a small margin.
- **The gate for this could not see it.** `repoSweepsDeclareTheirBudget.test.ts` looked for a directory walk in the test's own source, or in a script it runs. A walk inside a shared test helper was a third place, and nobody was reading it.
- **The founder bundle sat exactly at its limit** (2,155 KB of 2,155). Any change to a file both apps share failed the build, as #1610 did.

### What changed
- The gate now follows imports into `tests/helpers/`. A test that imports a helper which walks the tree is a sweep. That found eight tests with no declared limit; all eight now declare it. A ninth, `noFabricatedCampaignOrPaxMetrics.test.ts`, landed on main with #1603 while this was open. The widened gate caught it in CI, and it declares the limit too.
- The founder console no longer carries the plan-limit banner and its price table. The founder account has no limits, so it could never show. It also drops the customer "feature hints" wrapper, which nothing in the founder app reads and which fetched leads, campaigns and notes on every load.
- Founder bundle: 2,155 KB to 2,150 KB, measured with `scripts/check-bundle-size.js --output founder`. The limit is not raised.

### Proof
- `repoSweepsDeclareTheirBudget.test.ts`: before the eight were fixed it failed and named exactly them. New canaries cover a static import, a dynamic import, a comment that only names the helper, a helper that walks nothing, and a module outside `tests/helpers/`.
- `founderConsoleHasNoPlanLimitBanner.test.tsx` renders the shared page shell for both builds.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- 5 KB is little room. The largest shared piece in the founder app is the customer sidebar (`layout-sidebar.tsx`).
- `publishArtifact.ts`, `growthPlaybook.ts` and one fallback in `routes-autopilot.ts` name acreos.com, while the app runs on acreos.io. Not touched here.
