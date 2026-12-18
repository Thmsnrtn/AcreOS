## 2026-12-18 — retire the executive-dashboard endpoint (carry of #1475)

**Where this stops.** #1475 retired the `/executive-dashboard` founder page to make room in the bundle budget. The path now redirects to `/founder`. That left `GET /api/founder/executive-dashboard` with no client caller. This change removes the endpoint, which is ~170 lines in `server/routes.ts`. It also removes the four imports only that handler used, including `feedbackSubmissions`, which was already unused before this change.

**What else moved with it.**
- `scripts/org-scope-route-widening.json`: removed the endpoint's five held keys and their five rationales. The lint now reads 239 held, 0 stale, PASS.
- `scripts/check-bundle-size.js`: the page file no longer exists, so `executive-dashboard` is dropped from `FOUNDER_ONLY_MODULES`. The `info-tooltip.tsx` note now names its one remaining importer, `founder-ai-observatory`.
- Three comments that named the endpoint as the MRR authority now name the rule itself: `monthlyRevenueCentsFor` in `shared/billing/tier-pricing.ts`. They are in `pricing.tsx`, `shared/schema.ts` and `routes-founder-bridge.ts`.

**Kept on purpose.**
- The `/executive-dashboard` client route stays, as a `<Redirect to="/founder" />`. `tests/production-smoke.spec.ts` and `founderBuildIsServed.test.ts` both list the path so old links keep resolving.
- The comment in `migrations/0037_*` is history and stays as written.

**Next.** Nothing is owed here. Where a founder needs MRR, it comes from `liveMrrDetail` (#1477), not a list-price roll-up.
