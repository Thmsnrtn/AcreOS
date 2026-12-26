## 2026-12-21 — The last raw `sendError(…, err.message)` sites in four route files answer by class

**What.** The widened census (#1561) found 8 raw sites in four route files that send a caught error's text to the caller. All eight now answer by class. The census baseline drops from 8 to 0 for these keys (four keys removed); no other key changed.

- **`routes-deal-underwriting.ts` `POST /analyze` (1 site).**
  - Before, it answered every caught error 400 with the error's text.
  - The worse defect: the engine never threw on a malformed body. A string price or a zero hold period flowed through its arithmetic and came back as NaN or Infinity figures (serialized `null`) under a 200.
  - Now the body is zod-validated before the engine runs: a 422 names the field, and the engine is never called. A fault is a 500.
  - The `requestSchemasNeverCarryServerFields` exemption for this handler no longer matched anything (the body now goes through a schema parse), so I removed it, as that test requires.
  - No client caller exists for this route. It is mounted, so I fixed it rather than deleting it; deletion would be the founder's call.
- **`routes-founder-studio.ts` `PATCH /dial` and `POST /dial/reset` (2 sites).**
  - Before, any error that was not a validation error was a 400 carrying its own text, an unseeded key and a database fault alike.
  - The reset reported an effect it did not have. `resetSetting` returned silently when the scope held no override, and the route answered `{ ok: true }`.
  - Now:
    - an unseeded key is `UnknownSettingKey` (new class in `server/services/settings.ts`), answered 404;
    - a fault is a 500;
    - `resetSetting` returns whether it changed anything, and the route answers `{ ok: true, changed }`;
    - an unseeded key is refused at every scope.
- **`routes-founder-intelligence.ts` (4 sites) and `routes-finance.ts` (1 site).**
  - Before, these matched a refusal by its `code` property and sent its `message`. Any error carrying that code was echoed, whatever its text.
  - Each refusal is now a class with ONE authored message:
    - `CmoReviewRequired` / `CMO_REVIEW_REQUIRED_MESSAGE` in `decisionsInbox.ts`;
    - `AtrDeterminationRequired` / `ATR_CURE_REFUSAL_MESSAGE` in `noteRepo.ts`.
  - The routes match the class and send the constant. The `code` stays on both classes, so every caller and test that matched on it still passes.
  - Sending the constant, rather than `err.message` under an instanceof check, keeps every census baseline flat. A typed site would have raised the `typed` count.

**Proof (cloud-reported).**
- New tests:
  - `tests/unit/censusRawSitesAnswerByClass.test.ts` (21): real routers with faked services, plus AST pins on the two code-matched mappings, with a vacuity floor of 4 founder-intelligence sites;
  - `tests/unit/settingsResetReportsChange.test.ts` (4): the real `resetSetting` over a faked db.
- `cmoGenericResolutionRefused.test.ts` now also asserts the class and the message.
- On the base product code (#1561 head `22513466e`), the new and extended tests are 24 red / 5 green. On this tree they all pass.
- Neighbours pass 218/218: census, request-schema, creative-finance drills, ATR gate, settings overlap, CMO refusal.
- Mutations, 10/10 red, with files restored and confirmed with cmp:
  - finance back to code-match with the caught text;
  - validation removed;
  - fault text sent as a 400;
  - set route's unknown-key branch dropped;
  - set fault sent as a 400 with its text;
  - reset says ok without `changed`;
  - one founder-intelligence site back to code/text;
  - the service throws a plain coded Error;
  - `resetSetting` claims a change;
  - an unseeded key reset silently.

**Gates.** Built on the #1561 head, then moved onto main `51d103c33` with no code change. colon-any goes 1203 → 1202, measured there.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Next.** Desk: audit after CI settles.
