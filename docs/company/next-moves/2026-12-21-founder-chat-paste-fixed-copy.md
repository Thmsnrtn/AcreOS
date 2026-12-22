## 2026-12-21 — A refused sealed paste answers with authored copy, not the provider's text

**What changed.** `POST /api/founder/chat/secret-paste/:requestId` hands the pasted value to the Fly secrets provider. When the provider refused, the route answered `400 "setSecret failed"` with `details.message = err.message`. That sent the provider's own text to the browser, and it can carry the app name, the key name or upstream detail. This was the last founder-chat raw key in the caught-error census on main (`routes-founder-chat.ts::badRequest.details::raw 1`).

The route now answers **502** with the authored `SECRET_PASTE_PROVIDER_REFUSAL`: nothing was changed, the request is still open, try again. The failure is upstream, and the request stays unconsumed, so the founder can paste again. The provider's text stays in the existing `logger.warn` and goes nowhere else. The client toast already renders `data.message`, so it shows the new copy with no client change. This is the desk's call: fixed copy, not an exemption, the same pattern as the billing webhook.

**Census.** One raw key removed from `tests/unit/caughtErrorText.baseline.json`.

**Proof.** `tests/unit/founderChatPasteRefusalIsFixedCopy.test.ts` runs the REAL router through supertest. Only the database, the provider and the logger are mocked; the provider refuses with a canary. The test checks:
- the 502 response carries the authored copy;
- the response contains neither the canary nor the pasted value;
- the log keeps the canary but not the value;
- a refused request is not consumed;
- control: an accepted paste answers 200 and consumes the request.

**Mutations (all red):**
- M1: the original 400 with provider details. Red in this test and in the census test.
- M2: a 502 carrying the provider text.
- M3: the log drops the provider text.
- M4: the response echoes the pasted value.
- M5: the original code against the lowered baseline, in `caughtErrorTextIsNotTheMessage`.

**Gates.** `npm run check` exit 0 on this tree (redirected to a file). Founder-chat neighbours, every test naming the route or the page, plus the next-moves format test: 40 files, 510 tests pass.

**Base.** Built first on the widened census (#1561). The key it removes is already in main's baseline, so the commit was moved onto main `0ff6b3e55` by cherry-pick, with no conflicts. Re-proved there: both tests pass (99), M1 and M5 red again, `npm run check` exit 0. It no longer waits on #1561.
