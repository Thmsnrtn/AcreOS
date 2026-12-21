## 2026-12-21 — The offer-approval queue holds every pending approval

Cloud lane. This is one item in DEFECT-0171's client population (team offer approvals, "Pending (N)", cap 200), from the survey in #1573. It turned out worse than a short count.

**The defect.** `GET /api/team-readiness/offer-approvals` returned the 200 newest approvals of ANY status. `/team/offer-approvals` split that one list into "Pending" and "Recently decided". So once an org had 200 approvals newer than a pending one, that pending approval left the list entirely:

- "Pending (N)" undercounted;
- the page could read "No offers awaiting approval … You're all caught up." while an offer over the org's threshold sat held;
- that page is the only place an approval is decided, so the held offer could not be released from the UI.

"Recently decided" was also ordered by when the approval was requested, not when it was decided.

## What changed

- **`server/routes-team-readiness.ts`.** The list route makes two reads:
  - every pending approval, oldest first, up to 500 (`OFFER_APPROVAL_PENDING_CAP`), with `pendingBeyond` counting the rest in SQL;
  - the 200 most recently decided approvals (`OFFER_APPROVAL_DECIDED_CAP`), newest decision first.
  
  The response keeps the `approvals` array (pending first, then decided) and adds `pendingBeyond`.
- **`client/src/pages/team-offer-approvals.tsx`.**
  - "Pending (N)" is the queue's size: the listed pending plus `pendingBeyond`.
  - When the queue is longer than the list, the page says "Showing the N oldest of M pending approvals. Decide these to see the rest."
  - The caught-up state shows only when the queue is empty.
  - The cached listing is `{ data, pendingBeyond }`, the shape the optimistic decision patch already handles. Approving or declining still moves the row out of the queue at once.

## Proof

- **New `tests/unit/offerApprovalsQueueHoldsEveryPending.realdb.test.ts`** (4 tests, real database).
  - The book org holds 3 pending approvals older than everything else, 210 decided ones (created and decided in opposite orders), and 1 newer pending.
  - All 4 pending are listed oldest first, with `pendingBeyond` 0 and no row from another org.
  - The history is the 200 most recently decided, newest decision first.
  - A 502-approval queue lists the oldest 500 and reports `pendingBeyond` 2. An empty org reads an empty queue.
- **New `tests/unit/offerApprovalsPageCountsTheQueue.test.tsx`** (4 tests). It renders the real page:
  - a queue of 500 with 2 listed prints "Pending (500)" and the scope line;
  - a whole queue has no scope line;
  - clicking Approve posts the decision and moves the row from the queue to the history;
  - an empty queue is the caught-up state.
- **Red on main:** 8 of 8.
- **Mutations: 9 of 9 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - the pending read without its status filter;
    - pending newest first;
    - the history ordered by creation;
    - `pendingBeyond` always 0;
    - the pending count without its org predicate;
    - the pending cap dropped.
  - Client:
    - the title counting the listed rows;
    - no scope line;
    - the old array-shaped cache.
- **Neighbours.** The two new files plus every test that names `routes-team-readiness` (5 files), `purposeLedgerCensus`, `repoSweepsDeclareTheirBudget` and `routeManifest`: 10 files / 94 tests.
- **`npm run check`** passes every step.

## Left open

- **The page has no link in the app.** `/team/offer-approvals` is reached by URL only; nothing in the nav, Settings or a notification links to it. Offers over the threshold are held for a page users cannot find. Placing it behind an existing door (Deals or Settings) is a navigation decision and is not made here.
- **The caught-up state when the list is empty but `pendingBeyond` is not** cannot occur while the cap is above zero, so no test pins it.
- **The rest of DEFECT-0171's client population** stays as listed in the 2026-12-21 notes-pipeline entry.
