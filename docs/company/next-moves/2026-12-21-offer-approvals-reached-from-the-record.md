## 2026-12-21 — A lead or deal with offers awaiting approval links to the approval page

Cloud lane. This is founder ruling 6 (desk comment 7912382250, Tom directly, 2026-12-21): "link the page from the opportunity/lead detail view. No nav item." It closes the "Left open" item in the 2026-12-21 offer-approval-queue entry (#1576, now landed): `/team/offer-approvals` was reached by URL only, so an offer held over the org's threshold sat on a page nobody could find.

## What changed

- **`server/routes-team-readiness.ts`.** New `GET /api/team-readiness/offer-approvals/pending-for?leadId=…` or `?propertyId=…`.
  - It sits behind the same gates as the queue itself: `isAuthenticated`, `getOrCreateOrg`, `requireAdminOrAbove()`. A member who cannot decide approvals is not shown a link to a page that would refuse them.
  - It takes exactly one of the two ids. Neither or both is a 422 through `Errors.validationFailed`.
  - It answers `{ pending: n }`: the pending approvals whose offer is on that lead or property. Both `offer_approvals` and `offers` are held to the caller's org, so an id from another org counts nothing.
- **New `client/src/components/offer-approvals-link.tsx`** (`OfferApprovalsLink`).
  - It renders nothing unless the count is above zero, and nothing on a refusal, so a member sees no change.
  - Otherwise it renders an outline button, "N offers awaiting approval — review" ("1 offer" when there is one), linking to `/team/offer-approvals`.
- **`client/src/pages/lead-detail.tsx`.** The link sits under the back link, asked by the lead's id.
- **`client/src/pages/deal-detail.tsx`.** The link sits under the back link, asked by the deal's property. Offers are keyed by lead and property, not by deal, so the deal page asks about the parcel it is on. A deal with no property shows no link.
- No nav item, no new route in the client router. The page stays behind the Deals door, reached from the records it is about.

## Proof

- **New `tests/unit/offerApprovalsReachedFromTheRecord.realdb.test.ts`** (5 tests, real database).
  - Two leads and a property, with offers on each, pending and decided approvals, another org's approvals on the same ids, and a row crossed between the two orgs.
  - The lead count and the property count each hold only their own pending approvals.
  - Another org's approvals or offers on the same ids are never counted.
  - A member gets 403, the same as from the queue.
  - Neither id, or both, is 422.
- **New `tests/unit/offerApprovalsLinkOnTheRecord.test.tsx`** (6 tests).
  - The component renders nothing at zero or on a refusal, the singular at one and the plural above, and links to `/team/offer-approvals`.
  - A TypeScript JSX parse of the two pages confirms the lead page passes `leadId={id}` and the deal page passes `propertyId={dealWithProperty.propertyId}`. A parse, not a substring scan, so a comment naming the prop cannot satisfy it.
- **Red on main:** both files fail (the component does not exist; 5 of 5 route tests fail).
- **Mutations: 8 of 8 red.** Each file was restored afterwards.
  - Server:
    - the `offers` org predicate dropped;
    - the `offer_approvals` org predicate dropped;
    - every status counted, not just pending;
    - the admin gate removed;
    - the exactly-one-id refinement dropped.
  - Client:
    - the link shown at zero;
    - the lead page without the link;
    - the deal page asking by the deal's id instead of its property's.
- **Neighbours.** Every test naming `team-readiness`, `offer-approval`, `offerApproval`, `lead-detail` or `deal-detail`: 18 files / 274 tests.
- **`npm run check`** — see the PR.

## Left open

- **Opportunities.** The ruling names "the opportunity/lead detail view". Deals are the opportunity record here, and the deal page is linked by its property. If an offer is ever keyed by deal directly, the deal page should ask by deal.
- **The link is not on the mobile lead view.** The mobile lead detail is a separate layout; the link was placed in the desktop view, where approvals are decided.
