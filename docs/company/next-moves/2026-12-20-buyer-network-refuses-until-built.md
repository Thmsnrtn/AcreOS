## 2026-12-20 — Buyer network refuses until built (founder ruling item 7)

**The ruling.** #1043 7888612269, item 7: the frozen buyer-network satellite is cured in place before any unfreeze is considered. Its routes must stop returning fake success, either with an honest refusal or a real save. Deletion was not chosen.

**What was there.** All eight handlers in `server/routes-buyer-network.ts` were stubs.
- `POST /buyers` and `POST /alerts` answered 201 `{ success: true }` with an id made from the clock, and saved nothing.
- The five reads answered empty lists, zero analytics and an empty GeoJSON. A caller could not tell these from a real, empty network.
- `GET /buyers/:id` already answered 404.

**What changed.**
- No store backs any route: no table, no matcher, no alert dispatcher. So every handler now refuses with 501 NOT_IMPLEMENTED through `Errors.notImplemented`, and the message names what is not built. This follows the `routes-matching` `/notify` precedent.
- The mount, the `feature_marketplace` ladder gate and the route inventory are unchanged.
- `tests/journey/specs/wholesale.ts` wording now says "refuses 501 until built" instead of "is a stub".

**Proof.**
- New `tests/unit/buyerNetworkRefusesUntilBuilt.test.ts`, 5 tests. It reads the population from the real router's own stack, with a floor of 8 and the eight routes named, so a route added later is covered without editing the test.
  - Every route answers 501 in the standard error shape.
  - No route carries `success`, `id` or a record key.
  - A complete, valid buyer profile is refused and not echoed back.
  - The comment-stripped source writes no raw status, makes no clock id and sets no success flag.
- Mutations, 6/6 RED: the old stubs restored whole; POST `/buyers` faking a save; a new stub route added; one read answering an empty list; the refusal answering 200; one route removed (the floor).
- Ratchets lowered by measurement in the same commit (`node scripts/ratchet.mjs --measure`):
  - colon-any 1225 → 1222 (three stub `any[]`);
  - res-status-raw 266 → 264 (two raw `res.status(201)`);
  - the `routes-buyer-network.ts` entry dropped from `caughtErrorText.baseline.json` (two catches that echoed `error.message`).
- Neighbours: caughtErrorTextIsNotTheMessage, frozenSurfaceGates, marketplaceLadderIsClosed and routeManifest pass. So do the journey-spec tests (18 files, 2 skipped).

**Finding, not changed.** The router's paths repeat its mount's prefix (`/buyer-network/...` under `/api/buyer-network`), so the served paths are `/api/buyer-network/buyer-network/...`. The intended `/api/buyer-network/buyers` matches nothing in this router. The surface is frozen, so this PR changes no path. Whoever unfreezes it should fix the paths at the same time as building the store.

**Next.** When the marketplace ladder opens (about 25 customers), a real buyer store replaces each refusal, one route at a time, with a test that the save round-trips.
