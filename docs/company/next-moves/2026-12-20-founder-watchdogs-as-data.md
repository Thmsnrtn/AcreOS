## 2026-12-20 — The founder safety-net list is served as data (bundle Slice 2, option B)

**The ruling.** #1043 7889212889 approved option B, copy as data for `EXTERNAL_WATCHDOGS`, as the queued routine slice after #1541, because both touch that array. #1541 has landed, so this is that slice.

**What changed.**
- New `client/src/data/external-watchdogs-data.ts` is now the one source of truth for the "Safety net outside the app" list. It holds all seven automations that run outside the app, with their state lines, secrets and arming steps. The interface and array moved out of `client/src/pages/founder/autopilot-control.tsx` unchanged, comments included.
- New `client/public/external-watchdogs.json` is the generated copy. The regenerate command is in the module header and in the test header.
  - The founder output has no `publicDir`, so the copy ships in `dist/public` only.
  - The founder app fetches it from the same origin at `/external-watchdogs.json`.
  - Founder JS chunks are already served without auth, and the same secret names are in the public break-glass card, so serving the list as JSON exposes nothing new.
- New `client/src/lib/external-watchdogs.ts` provides `useExternalWatchdogs()`, which loads through the shared static-data loader. `isExternalWatchdogs()` rejects any of these as an error:
  - an empty list;
  - an entry missing a field;
  - an entry with no secrets or no steps;
  - a non-string item;
  - a repeated key.
- `client/src/lib/static-data.ts` gains `EXTERNAL_WATCHDOGS_URL`, and `server/static.ts` adds the path to the no-cache list.
- The panel's header and the email-the-card button render first.
  - While the list loads, the panel shows three skeleton rows (`external-watchdogs-loading`).
  - If the copy fails to load or has the wrong shape, it shows a visible alert (`external-watchdogs-load-error`) that points at the break-glass card. It never shows an empty panel.
  - The count in the header is still counted from the list.
- `scripts/bundle-budget.json`: the founder ceiling is lowered from 2160 to 2155 KB.

**Measured.** On main 8941be850 before and after, in one session, with a full production build (`NODE_ENV=production SENTRY_SOURCEMAPS=skip npm run build`, then `check-bundle-size.js`):
- Founder: 2,210,937 → 2,206,680 bytes (2159 → 2155 KB, 169 chunks).
  - `autopilot-control` went from 79,256 to 74,960 bytes, `static-data` grew by 36 bytes and the founder entry by 3.
  - Every other founder chunk is byte-identical by name.
- Customer: 7285 KB before and after (421 chunks).

**Proof.**
- `tests/unit/breakGlassCard.test.ts` was rewritten with a dated note. It now PARSES the served JSON, which is the list the panel renders, instead of using a regex on the page source. Two checks got stricter:
  - every state line must start "Can't verify from here", where before it was at least 3 matches across the whole section;
  - the list may not say "armed" anywhere.
  - A new test pins that the panel renders `useExternalWatchdogs()` and that the page, with comments stripped, holds no `EXTERNAL_WATCHDOGS` and no `secrets: [` array of its own.
- `tests/unit/staticDataServedAsData.test.ts` adds registry 14:
  - the copy deep-equals the module and is the generator's exact output;
  - the guard accepts the asset and the module and rejects 11 bad shapes;
  - the value-import ban covers the data module;
  - the panel reads through the validated loader;
  - the panel has its visible error and loading states;
  - the asset is on the no-cache list.
- Mutations: 11/11 red, each in the test meant to catch it:
  - M1: the page regrows a typed list;
  - M2: a state line claims armed (module plus regenerated copy);
  - M3: `SOLENE_PAGE_SECRET` is dropped from the arrays;
  - M4: an entry is renamed away;
  - M5: the copy drifts from the module;
  - M6 and M7: the guard accepts an empty list, or a duplicate key;
  - M8: the hook skips the guard;
  - M9: the error branch loses `role="alert"`;
  - M10: the asset is not on the no-cache list;
  - M11: the amber dot picks a colour.
- Neighbours (glassEngine, guidedResume, founderReadinessLadderPlacement, decisionsDoorPlainLanguage, controlsDoorFailureIsNotZero, bundleBudgetIsDownOnly, founderConsoleLoadsNoPosthog): all pass.

**Next.** Found while closing out DEFECT-0171: the Map door's three note strips (`client/src/components/maps/PersonaMapStrip.tsx`: `PortfolioYieldStrip`, `OriginationStrip`, `ServicingStrip`) still sum the capped `/api/notes` list in the browser. That means outstanding balance, weighted rate, originated count and principal, and the most-delinquent note, which is exactly the oldest-first class. The server ratchet cannot see them, so DEFECT-0171 should not be closed until they read whole-book figures.
