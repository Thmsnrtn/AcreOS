## 2026-12-20 — The founder console loads no PostHog (bundle Slice 2, option A)

**The ruling.** #1043 7889212889: option A is approved as the main piece of Slice 2. Option C (drop `/reseller`) is declined, and the route stays. Option B (copy as data) follows after #1541 lands.

**What changed.**
- New `client/src/lib/analytics.founder.ts` has the same exports as `client/src/lib/analytics.ts`. Every one is a no-op, and the file has no runtime imports.
- `vite.config.ts` gains `founderNoAnalyticsPlugin()`, which runs in the founder build only.
  - At resolve time, any import that resolves to `client/src/lib/analytics.ts` resolves to the twin instead. That covers `@/lib/analytics`, relative spellings and a `?query` suffix.
  - Shared modules keep their imports unchanged: `use-auth`, `lib/telemetry`, `command-palette`, `FounderApp` and `founder-main`.
  - The customer build is untouched and still loads PostHog.
- `scripts/check-bundle-size.js` now runs its chunk-graph check for the founder output too.
  - It reads `dist/founder-chunk-graph.json`, which is always required for `--output founder`.
  - It fails on any `node_modules/posthog-js/…` module, or on `client/src/lib/analytics.ts`, in a founder chunk.
  - The customer check (founder-only modules in the customer bundle) is unchanged.
- `scripts/bundle-budget.json`: the founder ceiling is lowered from 2266 to 2160 KB, which is the measured size rounded up to the next KB.

**Measured.** On main 8f2734444 plus this change, with a full production build (`npm run build`, then `check-bundle-size.js`):
- Founder: 2,210,841 bytes (2159 KB) in 169 chunks. Its graph has 1858 modules and 0 PostHog; the twin is in the founder entry chunk. The figure recorded for main was 2,319,760 bytes, so this is about 106 KB less.
- Customer: 7,457,205 bytes (7282 KB) in 420 chunks. posthog-js is still in its graph.

**What goes dark.** These founder-console analytics calls are now no-ops:
- `initAnalytics` (founder-main) and `identifyUser` (FounderApp);
- `telemetry.sessionStart`;
- the command palette's `feature_used` and `action_completed` events;
- `resetAnalytics` on sign-out.

Nothing in the repo reads these events back. Any PostHog dashboard outside the repo that counted founder sessions will drop to zero; that cannot be checked from here. Sentry error reporting is unchanged in both builds.

**Proof.**
- New `tests/unit/founderConsoleLoadsNoPosthog.test.ts`, 7 tests:
  - export parity, parsed with the TS compiler, with a vacuity floor;
  - the twin has no runtime imports;
  - the real module still imports posthog-js;
  - the plugin is in the founder build only;
  - every spelling, and the query suffix, is redirected;
  - lookalike names and entry modules are left alone.
- `bundleBudgetIsDownOnly.test.ts` founder fixtures now write a founder chunk graph. New canaries cover posthog-js in a founder chunk, the real analytics module in a founder chunk, the twin allowed, and a missing founder graph.
- Mutations: 10/10 red (`P1`–`P10`: plugin removed, plugin on customer, no redirect, query suffix kept, twin loads posthog, twin drops an export, each forbidden pattern dropped, graph optional again, graph check skipped).
- Against the real build, a posthog-js module injected into `dist/founder-chunk-graph.json` fails the gate with exit 1, naming the chunk. Restoring the file passes again.
- Neighbours (26 test files that touch analytics, posthog, vite config or the bundle gate): 280/280.
