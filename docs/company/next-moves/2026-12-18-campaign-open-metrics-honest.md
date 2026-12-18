## 2026-12-18 — Campaign opens, clicks and deliveries: shown only if measured, and today none are (truth slice; draft branch)

- **Why.** The `campaigns` table has five engagement counters. Only two have a production writer. The direct-mail send adds to `totalSent` (`server/routes-campaigns.ts`, `POST /api/campaigns/:id/send-direct-mail`), and an attributed inbound response adds to `totalResponded` (`POST /api/responses`). Nothing writes `totalDelivered`, `totalOpened` or `totalClicked`. `server/routes-ses-events.ts` handles Bounce and Complaint only, and there is no open pixel and no click redirect. So every customer saw a 0 that nothing had measured:
  - "Delivered 0" and "Opened 0" tiles, with a 0% delivery-rate bar, on each campaign card;
  - "Open rate 0.0%" and "Delivery rate 0.0%" bars on the campaign detail view;
  - a funnel of Sent → Delivered 0 → Opened 0 → Clicked 0;
  - "Open Rate 0.0%" and "your open rates are below average" in the weekly digest email;
  - an optimizer that took 25 points off every campaign's score and suggested subject-line, CTA and list-cleaning fixes;
  - Pax reporting "delivered: 0";
  - `contentEvolution` inventing a 15% open rate and a 3% click rate when the counters were empty.
- **What.**
  - The unmeasured counters are no longer read anywhere. The card shows Sent and Responded. The detail view shows the response rate and one line: "Delivery confirmations, opens and clicks aren't tracked for campaigns, so no number is shown for them." The analytics funnel is Sent → Responded → Deal, with the same line.
  - The analytics route no longer returns `delivered`/`opened`/`clicked` and adds `notTracked`.
  - The optimizer scores and advises only on response rate and cost per response. Its AI prompt names the unmeasured metrics and tells the model not to state, estimate or advise on them.
  - The digest shows Responses instead of Open Rate and drops the open-rate tip.
  - `get_campaigns` (Pax) drops `delivered` and returns `notTracked`. Both tool descriptions say these counts are not tracked.
  - `evolveSubjectLines` returns `null` rates instead of 15 and 3.
  - The help page no longer says "Track open rates".
  - The copy comes from `shared/outreach/campaignEngagement.ts`.
- **Gate.** `tests/unit/campaignEngagementIsMeasuredOrAbsent.test.ts` parses all 3,178 production files with the TypeScript compiler and works out the writer set from the code: object keys passed to `updateCampaign`/`createCampaign`, to `update(campaigns).set`, to `insert(campaigns).values`/`onConflictDoUpdate`, and raw `UPDATE`/`INSERT INTO campaigns` SQL.
  - A column with no writer must have no reader in any shape (property, element access, destructuring, type member, object key, snake_case SQL string).
  - No campaign-row consumer (62 files) may give an open, click or delivery rate a numeric literal or fallback.
  - The copy list must equal the derived set, so adding a writer later lets readers back in and forces the copy to change.
  - Non-literal ("opaque") campaign writes must be on a register with reasons. There are 6.
  - There are floors, per-member vacuity checks and 27 canaries.
  - Mutations, each turning the gate red: the 15 default (with and without a column read), the Opened tile, the optimizer `|| 0`, a fake writer (unmeasured went 3 → 2, the Opened tile became legal, and two checks went red as designed: the copy list, and the variants `openRate` register entry, which asks for a re-check), and a literal `Opened` funnel stage (caught by the route test).
  - A comment-only mention stays green.
- **Decision for Tom (not taken here).** Should AcreOS track email opens and clicks at all? That means a tracking pixel and a link redirect, which is a product and privacy choice (Apple Mail Privacy Protection inflates opens anyway). Delivery confirmation is cheaper and raises no privacy question. `routes-ses-events.ts` already parses SES notifications and drops `Delivery` in its default branch. `POST /api/webhooks/lob` already stamps `delivered_at`, but on Outreach mail pieces (`mail_shipment_pieces`), not on campaign mailing orders. Recommendation: wire deliveries first, from those two feeds into `totalDelivered`, and decide on opens separately. The gate will then let the Delivered tile back in on its own and ask for the copy to change.
- **Found, not fixed (next moves):**
  1. Email and SMS campaign sends never add to `totalSent`. Only direct mail does, and a comment in `routes-campaigns.ts` wrongly says the table has no sent column. So an email campaign shows Sent 0 and a 0% response rate, and the optimizer calls its response rate low.
  2. `campaign_variants` has `sentCount`/`openCount`/`clickCount`/`responseCount` with no writer at all. The variants panel shows "Open rate 0%". The gate registers the two route rates as known.
  3. `getCampaignBenchmarks()` (an uncited 31% open rate, no callers) is registered in the gate. Delete it.
  4. `analyzePaxResponseQuality` (`GET /api/evolution/pax-quality`) returns hard-coded ratings as if measured.
  5. `sequence_performance` opens and clicks come only from a caller-asserted POST.
  6. `PUT /api/campaigns/:id` still accepts client-supplied counters. They are registered as opaque, not treated as measurements.
