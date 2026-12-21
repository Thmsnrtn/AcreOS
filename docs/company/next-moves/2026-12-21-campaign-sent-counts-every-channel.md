## 2026-12-21 — Email and SMS campaign sends count what they sent

Recorded as "found, not fixed" item 1 in the 2026-12-18 campaign-open-metrics entry. Only the direct-mail send added to `campaigns.total_sent`. The email and SMS sends set the status to `sent` and added nothing. A comment in the email path said the table had no sent column, which is wrong.

So every email or SMS campaign showed:

- Sent 0 on the campaign list;
- a 0% response rate, which the optimizer then called low;
- nothing toward the weekly digest's sent total, Pax's account read (`sent`), or the onboarding step that looks for a campaign with `total_sent > 0`.

## What changed

- New `storage.recordCampaignSends(orgId, campaignId, sent, status)` in `server/storage/campaignRepo.ts`.
  - It adds `sent` to `total_sent` and sets the status in ONE statement: `total_sent = coalesce(total_sent, 0) + n`.
  - It is scoped by org and campaign.
  - It does nothing for zero or a non-integer.
- All three send channels record through it (`server/routes-campaigns.ts`):
  - email: `results.sent`, status `sent`;
  - SMS: `results.sent`, status `sent`;
  - direct mail: `successCount`, status `active`.
- Direct mail used a read-then-write (`(campaign.totalSent || 0) + successCount`) from a row read before the send loop. Two sends that overlapped kept only one batch. It now uses the same atomic add.
- A batch where nothing went out still records nothing: no status change, no count.

## Proof

- `tests/unit/campaignEmailLedger.realdb.test.ts`, which runs the real handler on a real Postgres:
  - after a batch of one sent and one failed, `total_sent` is 1;
  - after the retry batch, it is 2: it adds, it does not replace.
  - New case: three concurrent `recordCampaignSends` (5, 7, 11) add 23. A different org's id adds nothing, and a zero send changes nothing.
- `tests/unit/campaignSendHonesty.test.ts`:
  - the email batch records `{ status: "sent", sentAdded: 1 }`, the one sent and not the failed one;
  - the BYO SMS send records `{ status: "sent", sentAdded: 1 }`.
- `tests/unit/campaignMailFailedPieceIsRefundedWithItsRecord.test.ts`: a direct-mail batch with one piece accepted and one refused records `{ sentAdded: 1, status: "active" }`.
- The storage mocks in `campaignSendHonesty`, `campaignEmailHonorsOptOutAndRefundsFailures` and `campaignMailFailedPieceIsRefundedWithItsRecord` gained `recordCampaignSends`. The two that collect campaign updates push into the same list, so their "a batch where nothing went out is not marked sent" assertions still read the real write and cannot pass vacuously.
- `tests/unit/campaignEngagementIsMeasuredOrAbsent.test.ts`: the per-member vacuity pin for the `totalSent` writer now names `server/storage/campaignRepo.ts`, where the writer now lives. The gate's writer detector reads the literal `.set({ totalSent: … })` there.

## Falsified

Each mutation was reverted after its run.

- M1, email and SMS set only the status (main's behaviour): 3 red (realdb ×2, unit).
- M2, the add done as read-then-write: the concurrency case goes red. A 20 ms pause between the read and the write was needed to force the interleave, so this case proves the add is a single statement only when the writes overlap.
- M3, replace instead of add: 2 red.
- M4, drop the org scope: the cross-org case goes red.
- M5, a zero send still writes: red.
- M6, direct mail records `successCount + 1`: red.

## Left open

- Items 2–6 of the 2026-12-18 list stand: `campaign_variants` counters with no writer, `getCampaignBenchmarks`, `analyzePaxResponseQuality`, `sequence_performance` opens, and client-supplied counters on `PUT /api/campaigns/:id`.
- Existing email and SMS campaigns keep `total_sent = 0` for sends made before this change. The delivery rows in `campaign_delivery_events` (status `sent`) hold the true count. Backfilling from them is a data-repair migration, which needs Tom's word.
