## 2026-12-21 — the caught-error census reads sendError (cloud lane)

**What changed.** `tests/helpers/caughtErrorText.ts` now reads every direct call to the raw body writers `sendError` / `sendErrorWithFields`, not just `Errors.*`. A call counts only when the name is bound to `server/utils/errors.ts`, through a named import (aliases honoured), an `await import` destructuring, or the declarations inside that file. A call to a same-named function that is not bound there is counted in `unboundSenders`, and the test requires that list to be empty. Desk ruling: #1043 comment 7897692674.

**Measured on main 8941be850.**
- 315 bound calls across more than 80 files; 62 of them inside a catch.
- 40 of them forward caught-error text: 23 new baseline keys. Of the 40, 23 are raw and 17 typed; the census baseline's raw total goes 11 → 34.
- This is a population change, recorded rather than raised: those sites existed before; the census had never read them.
- On every one of the 1,816 server files, the parse's call count matches a comment-stripped scan, and the test asserts that agreement per file.

**Proof.**
- Census test passes 104/104.
- Nine mutations each turn it red:
  - reader off
  - module path typo
  - message index wrong
  - details ignored
  - alias ignored
  - unbound call dropped silently
  - `await import` ignored
  - a new raw `sendError(…, e.message)` planted in `routes-deal-underwriting.ts`
  - the same through an aliased import
- Main's census passes 95/95 with that planted site: it was blind to it.

**For whoever comes next.**
- **Raw sites, fix one slice at a time:**
  - acquisition-radar 3 (PR open)
  - routes-billing 5 (#1559 fixes them)
  - deal-underwriting 1
  - founder-intelligence 4 (behind an `err.code` check, which the census does not read as typed)
  - founder-studio 2
  - routes-finance 1
- **Not defects as such; each needs a ruling, not a slice:**
  - `server/utils/errors.ts` 6: `Errors.internal`'s shape-detected mappings check `error.name`/`code`, which the census does not read as typed; one more is its dev-only branch.
  - `terminalErrorHandler.ts` 1: passes 4xx text through by design.
- **Landing order.** #1559, the radar PR and census train B (#1554) all move this baseline. Whichever lands after this PR lowers the matching `sendError` key in the same commit.
