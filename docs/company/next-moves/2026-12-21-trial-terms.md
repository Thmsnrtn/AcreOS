## 2026-12-21 — What the 14-day trial includes: the better Pax model, $20 of AI, no five-letter limit, and a clean start on the day of purchase (founder ruling 20)

Ruling 20 is on #1043 (comment 7955194478).

## What was wrong

- A trial was full Pro in every feature but one: Pax answered on Free's model, so the customer judged the product on the weaker one.
- A trial's AI was paid from a $5 pot, counted at credit prices and shared with everything else the trial used.
- A trial could mail five letters, the Free plan's lifetime limit.
- AI used in the trial counted against the first month of the plan the customer then bought. A customer who bought early also had Pax messages charged to credits until the trial's end date.
- Pressing Stop on a Pax reply, or losing the connection, recorded no cost at all. No limit could see that spend.

## What changed

- **Model.** In an open trial Pax uses the model Pro gets. Free's returns after it.
- **$20 of AI for the whole trial** (`server/services/trialAiAllowance.ts`). It is measured in real AI cost, not credit price, and counts every recorded AI call since the trial began: Pax, other AI features and background work. The gate the routes ask and the ceiling every AI call passes use the same number.
  - The org's own credits are not touched until the $20 is spent. After that a plan, bought credits or the org's own AI key keep Pax going.
  - The $5 for other usage (PDFs, comps, sends) stays exactly as it was. AI no longer draws on it.
  - Near the end, a running message or call holds $1 until its cost is recorded, and another one is asked to wait. The total can pass $20 only by what the last admitted Pax message or call cost.
  - The $2 a day brake is unchanged. Fourteen days of it is $28, so the $20 can be reached.
- **Letters.** The five-letter count does not apply in the trial. After it, Free's five are all still there: `mail_shipments.queued_at` says which letters were sent in the trial, and those are not counted. Only the count changed. Mail is still paid by the org's own Lob or PostGrid account or by purchased credits.
- **Purchase.** A plan's included AI, its message count and its model's message count start at the purchase, which is the `subscribed` row a completed checkout writes. A change between paid plans writes a different row and does not restart them. An org with no such row counts from the start of the calendar month, as before.
- **Stopped replies** record what they cost. The part with no usage figure yet is estimated from its text.
- **Words.** The Pax page and Pax's own answers give a trial the share used, with no month and no dollar figure. The first-letters step no longer names five letters to a trial.

## Proof

- `tests/unit/trialTerms.realdb.test.ts` (new, 11 tests, real database): allowed at 1999.99 cents and refused at exactly 2000, for a Pax message, another AI feature and background work; bought credits pay after it; purchase restarts the count and a paid plan change does not; five messages sent together near the end let one through; seven letters go out in a trial and five are left after it; a stopped or broken reply is recorded.
- `trialSurfaces.test.tsx` covers the Pax page line and the first-letters step.
- Five tests pinned the old terms or call shape and were updated: `trialIsFullPro.realdb`, `trialCapCountsOnlyTrialFunding`, `paxTurnsIncludedAreFree`, `effectiveTierReaders`, `meteredModelGateway`.
- 23 mutations, each putting one old behaviour back, and each turned its test red.
- Every test that names a changed file: 324 files, 5,074 tests, all passed. The three printed-mail tests (`houseMailPurchasedOnly`, `houseMailSelfFunding`, `physicalMailLanePopulation`) are untouched and green.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- Speech to text (voice notes and call transcripts) is a named exemption from AI metering, so it is outside the $20.
- The holds are kept in memory, per web machine, like the existing limit on simultaneous AI calls. With several machines the overshoot could be one message on each.
- A plan set by the founder or by support has no purchase row, so its first month counts from the start of the calendar month. The same is true for the seconds between paying and Stripe's message arriving.
- An org that cancels and buys again starts a new count, because it is a new purchase.
- After the trial, a Free org's five AI messages a month still count messages sent in the trial during the same calendar month.
- The change that makes failed Pax answers free counts messages inside a transaction. The plan's monthly count and the purchase-date lookup now take that transaction, so neither waits for a second database connection. Keep the argument when the two are combined: without it, ten messages at once used up the connections and the cap was not held.
- No page promises the $20. Whether to say it publicly is the founder's call.
