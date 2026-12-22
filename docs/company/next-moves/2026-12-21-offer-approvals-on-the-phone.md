## 2026-12-21 — The phone's lead view links to the offer-approval queue

Founder ruling 6 (2026-12-21) says the offer-approval queue is reached from the record, never from the nav. #1589 put the link on the desktop lead page and on the deal page. It left one gap, recorded in that PR's "Left open": `/leads/:id` renders a separate layout on a phone, `MobileLeadDetail`, and that layout had no link. A lead with offers held for approval said nothing about them on a phone.

## What changed

- `client/src/components/mobile/MobileLeadDetail.tsx` renders `<OfferApprovalsLink leadId={lead.id} />` under the hero. It is the same component the desktop page uses, so the count, the admin gate (403 means no link) and the refetch-on-return come with it.

## Proof

- `tests/unit/offerApprovalsLinkOnThePhone.test.tsx` renders the real phone layout. The lead hook is mocked; the fetch of the pending count is real.
  - It pins that the lead route still chooses between the two layouts.
  - It pins that the phone layout asks for this lead's count by the lead's id and links to `/team/offer-approvals` when offers wait.
  - It pins that with nothing waiting there is no link and the lead still renders.
- Falsified:
  - With main's `MobileLeadDetail`, both render tests go red.
  - With the link asking by the wrong id (`leadId + 1`), both go red.
  - The file was restored after each run.

## Left open

- **There is no phone layout for deals.** `deal-detail.tsx` has a single layout, which already carries the link by the deal's property.
