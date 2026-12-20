## 2026-12-20 — The property CSV imports answer by class (census slice)

**Lane:** cloud lane. **Branch:** `claude/import-routes-answer-by-class-*`.

## What changed

- `POST /api/properties/import` and `/api/properties/import/preview` answered
  **every** throw as a 400 carrying `err.message`. A database fault inside
  `importProperties` sent its driver text ("Failed query: insert into …") to
  the caller as a 400. They now answer the way the lead imports have since
  census slice 10:
  - a `CsvInputError` is a 400 with the fixed copy and `{ reason: code }`;
  - anything else is a logged 500 through `Errors.internal`.
- `POST /api/import/notes` and `/api/import/:entityType` answered a
  `CsvInputError` with the thrower's own wording. They now use the same fixed
  copy and closed code.

## Census

`caughtErrorText.baseline.json`: `routes-properties.ts::badRequest.message::raw`
2 → 0 and `routes-import-export.ts::badRequest.message::typed` 2 → 0. The
raw total is now 13.

## Proof

- `propertyImportsAnswerByClass.test.ts` (9 tests) drives both route modules
  through the real parser.
- Mutations: restoring `routes-properties.ts` from main turns 5 red; restoring
  `routes-import-export.ts` turns 2 red.
- Neighbours pass: the census ratchet, `leadImportsAnswerByClass`,
  `importRoutesMountedAndConsentHonest`, and `g11FidelityFix.realdb` (16/16
  against local Postgres).

## What is left in the raw census (13), and why I left it

- `routes-buyer-network.ts` (2): a marketplace satellite, ladder-frozen behind
  `feature_marketplace`. Its handlers are also stubs that return
  `success: true` with an invented id and save nothing. That is a
  fabrication-shaped defect, but the surface is frozen and unreachable until
  the ladder opens. **Flagged, not touched.**
- `routes-realtime.ts` (1): in open PR #1533; next slice after it lands.
- `routes-ai-operations.ts` (2) and `routes.ts` (1): refusals behind an
  `err.name === "…Refusal"` check. The detector counts a name check as raw.
  The response text is written for the client, so these are census
  classification, not leaks.
- `terminalErrorHandler.ts` / `routes-admin.ts` (legal hold), `routes-billing.ts`
  (2: the Stripe webhook signature error is answered to Stripe, plus one 503),
  `routes-doc-system.ts`, `routes-epic-services.ts` and `routes-founder-chat.ts`
  (founder-only): each needs a read of its own. None is a customer import path.
