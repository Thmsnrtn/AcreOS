## 2026-12-21 — Counts that mean what they say

### What was wrong
- **Campaign responses.** On a direct-mail campaign, "Responses attributed" counted every mailed lead whose record was edited within 30 days. Tagging 500 mailed leads showed 500 responses at 100%. The other "Responses" figure in the same drawer, the campaign list, the reports page, the weekly digest and Pax all read a stored counter nothing in the app writes, so they said 0 and 0% for everyone. The campaign optimizer read that 0% as a failing campaign, scored it down, and asked the AI for advice about it. The hourly background run could spend credits doing so.
- **County page.** "Delinquent leads" counted every lead in the county, deleted ones too, plus every lead in the state with no county. "Worksheet items" counted only lots already won. "Import a list" and "Auctions ≤ 90d" opened Deals.
- **The "you've used 80% of your plan" email.** It worked from old caps (Starter 500 leads, Pro 5,000). The enforced caps are 250 and 500, so a Starter or Pro customer was refused a new lead before the email could be sent. It also warned about a deals limit that no plan has, said the next plan had "unlimited leads" when it does not, and its button opened a page that does not exist.
- **`/deals?type=…`** filtered only the 25 deals on screen, so it could say "no deals yet" under totals that counted some.
- **Buy box.** The page never showed the saved criteria. Saving a new version to change one field dropped the others. A failed candidate read and the 500-candidate limit were not shown.
- **Blind-offer wizard.** The state list left out Nevada, Utah, Wyoming, New Jersey, Maryland and others.

### What changed
- **One definition of a response** (default chosen here; the founder can change it). It is a logged reply: a distinct lead the campaign was sent to, with a reply on record within 30 days after the send. A reply is a `campaign_responses` row for that campaign, or a lead activity that `leadResponse.ts` already counts as the lead answering (an inbound email or text, or a call result of hot, warm or cold recorded on the phone). Failed and test pieces are not sends. One lead counts once per campaign, and can count for two campaigns that both reached them. The query is `server/storage/campaignReplies.ts`; the wording is `shared/outreach/campaignReplies.ts`.
- Every place that shows or uses the figure reads that count. Where nothing is logged it says "None logged", shows no rate and no cost, and explains what is counted.
- The optimizer does nothing when no reply is logged: no score, no advice, no AI call, no credits.
- "Pieces sent" in the mail card counts pieces that went out, not pieces attempted.
- County tiles: "Delinquent leads" counts the live leads on the tax-delinquent list that are in that county. "Worksheet items" counts every lot listed for the county. Both links open the auction worksheet, which holds the auctions and the list import. The tax-delinquent page now honours the state in the link.
- Plan email: the caps come from `shared/billing/tier-limits.ts` and the usage from the same counts that refuse the next record. It covers leads, properties and notes. No price or cap changed.
- `/deals?type=` is filtered by the server. An empty filtered view says so and offers "Show all".
- The buy box form opens on the current version, cannot be saved until that version is read, and shows save errors, triage errors and the 500 limit.
- The wizard uses the repo's full list of 50 states and DC.

### Proof
New test files: `campaignRepliesAreLogged.realdb` (5 tests), `countySummaryTilesCountWhatTheySay.realdb` (2), `dealsListTypeFilterReadsTheBook.realdb` (2), `campaignDrawerSaysWhatIsLogged` (2), `countyPageTilesLeadSomewhere` (5), `planUsageEmailReadsTheRealCaps` (5) and `blindOfferWizardListsEveryState` (1). Tests were added to `campaignOptimizer`, `wholesaleBuyBoxPage`, `failedIsNotEmptyPages` and `campaignAnalyticsNotTracked`. The files marked realdb ran against Postgres.

Neighbouring tests: 183 files in six batches, 2,944 passed, 1 skipped, 1 failed. The failure was `planLimitIsNotARateLimit`, which this change caused; it was fixed and rerun green.

Each old behaviour was put back, one at a time, and a test failed each time:
- Responses: the stored counter; "any edit within 30 days"; the optimizer reading none logged as 0%; the background run reserving for those campaigns; the drawer's 0%.
- County page: every lead in the county or state; only lots with a bid; the retired link; ignoring `?state=`. The last one first passed with the defect in place, so a test was added and it now fails.
- Plan email: the old caps; the dead billing link.
- Deals: the server ignoring the type; the page not sending it; the first-run message on a filtered view.
- Buy box and wizard: a blank form; a silent triage error; a silent 500 limit; the short state list.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open
- AcreOS cannot see a reply that reaches the customer's own phone or mailbox. There is no "log a response" button on a campaign; `POST /api/responses` exists but no screen calls it. Call results can only be recorded on the phone layout.
- Suggestions the optimizer already saved from the false 0% are still listed on the campaign.
- `campaigns.spent` has no writer, so cost per response outside the direct-mail card shows a dash.
- `campaigns.total_responded` is still written by `POST /api/responses` but is no longer read. `getCampaignResponsesCount` has no callers left.
- The command palette's "Tax Researcher" entry and one context shortcut still go to the retired page.
- The upsell job reads at most 200 accounts in no fixed order. That is fine at today's size and not beyond it.
