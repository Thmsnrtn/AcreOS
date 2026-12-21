## 2026-12-21 — The inbox's Starred view reads the whole mailbox

Cloud lane. This is one item in DEFECT-0171's client population (inbox bucket counts, cap 50, with the starred filter applied after the limit), from the survey in #1573. Inbox sits in the top bar beside the five doors.

**The defects.**

1. **Starred missed older mail.** `GET /api/inbox/unified` (the Inbox page's list) and `GET /api/inbox` fetched the newest 50 unarchived emails and THEN kept the starred ones. A starred email older than the 50th newest never reached the Starred tab, and the tab could read "No starred messages" while the mailbox held starred mail. Starring an email to find it later was the case that failed.
2. **A bad limit removed the limit.** Both routes parsed `limit` with `Math.min(100, parseInt(…))`. A non-numeric or zero `limit` reached storage as `NaN` or `0`, which storage reads as "no limit", so `?limit=abc` returned the whole mailbox.
3. **The list never said it was partial.** The bucket headers ("Earlier · 12 messages") count the rows the page holds, and nothing said those were only the newest 50.

## What changed

- **`server/storage/mailRepo.ts`.**
  - `getInboxMessages` takes `isStarred` and applies every filter in SQL before the limit, through one `inboxMessageConditions` helper.
  - New `countInboxMessages(orgId, filter)` counts the matching emails over the whole mailbox with the same conditions.
- **`server/routes-communications.ts`.**
  - Both inbox routes pass `isStarred` to storage. The after-the-limit filter is gone.
  - `inboxPage()` parses `limit` (1–100, default 50) and `offset` (≥ 0, default 0).
  - `/api/inbox/unified` also returns `emailTotal`.
- **`client/src/pages/inbox.tsx`.** When `emailTotal` exceeds the emails listed, the list says "Showing the N newest of M emails." (`inbox-email-scope`).

## Proof

- **New `tests/unit/inboxStarredReadsTheWholeMailbox.realdb.test.ts`** (5 tests, real database). The book org holds 60 unstarred emails (newest), 3 starred emails older than all of them, and 1 archived starred email. Another org holds 2 starred.
  - The unified Starred view returns all 3 starred emails, with `emailTotal` 3.
  - The unfiltered unified list holds the newest 50 with `emailTotal` 63, all from the book org.
  - The legacy list's Starred filter also reaches all 3.
  - `limit=abc` and `limit=0` return the default 50; `limit=7` returns 7.
  - The SMS-only view counts no email.
- **New `tests/unit/inboxSaysWhenItListsTheNewest.test.tsx`** (2 tests). It renders the real Inbox page and checks the scope line: "Showing the 2 newest of 1,240 emails." when the mailbox holds more, and nothing when the list is whole.
- **Red on main:** 6 of 7. The one green is the whole-list case, which main rendered the same way.
- **Mutations: 8 of 8 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - no starred condition in SQL;
    - the unified route filtering starred after the limit;
    - the legacy route filtering starred after the limit;
    - `emailTotal` as the list's length;
    - the count ignoring the filter;
    - the old limit parse.
  - Client:
    - no scope line;
    - the scope line shown even when the list is whole.
- **Neighbours: 16 files, 164 tests, all pass.** That is every test naming the inbox routes or the mail repository, plus `purposeLedgerCensus`, `repoSweepsDeclareTheirBudget`, `routeManifest` and `inboxLeadPopulationUi`.
- **Storage population snapshot regenerated.** `countInboxMessages` is a new storage facade method, added on purpose, so `tests/unit/monolithSplitPopulation.snapshot.json` gains exactly that one name, as `monolithSplitPreservesPopulation` asks. CI shard 2/3 caught it on the first head (`7a13e3e56`). It was missing from the local neighbour run, and is in it now. That test is 12/12.

## Left open

- **SMS conversations are still unpaged.** `getConversations(orgId, { channel: "sms" })` returns every SMS conversation, so its list is whole but unbounded. That is a cost question at large books, not a wrong count.
- **Search stays client-side** over the listed rows. Searching past the newest 50 emails needs a server search, a separate slice.
- **The rest of DEFECT-0171's client population** stays as listed in the 2026-12-21 notes-pipeline entry.
