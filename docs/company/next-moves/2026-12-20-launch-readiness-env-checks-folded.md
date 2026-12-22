## 2026-12-20 — The launch-readiness page shows the env checks (fold, not retire)

**Lane:** cloud. Desk direction 7888500278 adopted the fold: put the
`/api/founder/readiness` env checks on `/api/founder/launch-readiness`, and do
not retire the endpoint.

**What changed.**
- `server/services/launchEnvChecks.ts` defines every launch env check once:
  database, session secret, Redis, OpenRouter, any-AI fallback, Stripe key,
  Stripe live mode, Stripe webhook secret, SES, field encryption, Sentry and
  NODE_ENV.
- `GET /api/founder/readiness` takes its env rows from `launchEnvChecks.rows()`.
  It still adds the rate-limit row and the three legal-page rows inline. The
  one visible change is order: "Production mode" now comes before those four
  rows instead of after them.
- `GET /api/founder/launch-readiness` (the `/founder/readiness` page) adds
  `launchEnvChecks.items()`. That gives eight new items:
  - critical: Stripe live mode, Stripe webhook secret, field encryption key,
    session secret strength, and the AI provider (OpenRouter);
  - core: Redis and Sentry;
  - launch: NODE_ENV.
- An item is complete exactly when its JSON row passes. When it is not
  complete, its help text includes the row's detail.
- The page's old `openai_configured` critical item is gone. It asked for an
  OpenAI key, but OpenRouter is the sole chat provider (`secretsValidation.ts`),
  so an OpenRouter-only deploy showed a critical gap and an OpenAI-only deploy
  showed none.
- Both routes load the module with a dynamic import. That keeps the change
  off the import blocks of `routes-admin.ts`, where #1542 and #1543 both add
  lines.

**Score effect.** The page's score now counts eight more weighted items. On
staging, Stripe test mode and NODE_ENV are honestly incomplete, so the score
there goes down. That is the point.

**Proof.**
- `tests/unit/launchEnvChecksOneDefinition.test.ts` has 10 tests. The JSON rows
  are pinned against an oracle copied from the pre-fold handler, across more
  than 70 env fixtures that include the 32/63/64-character boundaries. Other
  tests check that each item is complete exactly when its row passes, that no
  secret value reaches a row or an item, that both routes adopt the module, and
  that no item key appears twice.
- 11 product mutations: 11 red. (Field-key 64→32 stayed green until the
  boundary fixtures were added.)

**Not done.**
- The legal-page rows on the JSON route are still hard-coded "pass". They state
  that a page exists rather than checking it. Out of scope here.
- #1539's checklist bullets that cite the JSON route can point at the page
  once this lands.
