## 2026-12-22 — Duet parked lane: Pax previews the lot-pricing grid

Targets `subdivider` (c) and `developer` (c) Pax wiring. No status claim; the desk grades.

What landed on the branch `claude/duet-subdivider-c-lot-pricing-preview`:
- `preview_lot_pricing` (chat) and `preview_lot_pricing_view` (support), the
  Pax twins of POST /api/parcels/:id/pricing-rules/preview
  (server/routes-lot-pricing.ts). Both run the route's own loads and the same
  pure engine (`computeLotPricingGrid`), so Pax and the preview screen give
  the same grid. The existing `get_lot_pricing` reads only a LOCKED grid; this
  answers "what would my lots ask under these rules" before the lock.
- To share the loads, `loadChildFacts` and `deriveBasePerAcreCents` moved
  unchanged from routes-lot-pricing.ts into
  server/services/subdivision/lotPricingFacts.ts; the route imports them.
  Route behaviour is unchanged (its tests and the twin case below run it).
- Read-only wiring like `get_lot_pricing`: pause-safe lists, the support
  view and resolver subset, pax-controls reads and support lists, intent scope
  finance / financial_read, the app-intent lists, a `variant` resolver
  disposition, capability rows for both, the underwriting and documents role
  lists, and the regenerated capability inventory. The six tests that pin the
  resolver subset whole get the new view.
- It writes nothing: no lock, no list price, no listing, no decision.

Proof:
- tests/unit/paxPreviewLotPricing.realdb.test.ts, 4 cases: red on main (4/4
  fail), green on the branch (4/4). The twin case sets the ruleset through
  the real PUT route, runs the real preview route, and compares base per
  acre, source and every grid row; chat and support return the same result.
- Mutations, each caught: rules read without the org filter (another
  account's ruleset on the same parcel id); parcel ownership check skipped;
  deleted lots priced; premium zeroed; support twin passes the wrong id;
  decimal ids accepted; underivable base not refused; grid locked by the
  preview; source misreported. Each refusal's own reason is asserted, so no
  guard hides behind the next one.

Not in this PR: locking the grid from Pax (a write; it would need the tap
gate and a decision snapshot like the lock route), and editing the ruleset.

Possible merge friction: PR 1618 also adds a tool definition next to
`get_lot_pricing` in server/ai/tools.ts. Whichever lands second may need a
merge of origin/main; no logic overlaps.
