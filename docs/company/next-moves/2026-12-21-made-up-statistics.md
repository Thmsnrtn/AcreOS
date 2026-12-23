## 2026-12-21 — The product stops quoting sales statistics nobody measured

### What was wrong

Customers were told sales statistics as facts, and nobody had measured any of them. The morning email said hot leads called within 24 hours close three times as often. The monthly letter said a deal left for 14 days loses 40% of its chance. Pax answered from a list that said 80% of land deals close after the fourth contact and that owner-financed listings convert 3–5 times better. The blind-offer screens promised "pure passive income".

Two screens also showed a forecast without saying it was built on assumptions: the acceptance percentage in the offer generator, and the simulation in the portfolio optimizer, which gives every property the same 5% growth.

### What changed

- Pax's methodology now opens by saying its figures are rules of thumb, not measurements, that they are never to be quoted as statistics or a promise, and that the customer's own numbers come first. The statistics are gone and the advice stays. Lines that treated an owner's hardship as leverage now ask for care and time.
- The same clean-up covers the marketing and acquisitions prompts, the property analysis prompt, the morning email and its daily tip, the monthly letter, the Today suggestion to mail, the blind-offer wizard and its recommendation, the campaign optimizer, one lead score reason and one business-type description.
- The campaign optimizer calls its 1% and $50 cut-offs its own rule of thumb, not a benchmark.
- The A/B result says "ahead by more than 10%" and that this is not a statistical test. It used to say "statistically significant".
- The ad script generator may state a figure only if the founder supplied it. One of its example ads opened with an invented statistic; that example now opens on a situation and states no figure. The gate reads the ad code too.
- The acceptance percentage and the portfolio simulation say on the screen that they are assumptions. No arithmetic changed.

### Proof

- New gate: `tests/unit/noMadeUpSalesStatistics.test.ts`, 25 tests. It parses the wording in `server/`, `client/src/`, `shared/` and `content/learn/`, so comments are never read.
- Seven removed claims were put back in new words in seven files, and the gate named all seven. It also went red when the rules-of-thumb instruction was removed, when the simulation note was removed, and when a screen was made to call an endpoint listed as unused. Everything was restored and the diff matched byte for byte. Putting an invented share back in the ad example, reworded, and removing the ad rule each turned it red too.
- Neighbours: 151 files, 2,461 tests passed, 1 skipped. One earlier run of the gate timed out on a busy machine; it now does the slow work once, and passed again after that change.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Made-up figures remain in code no screen calls: market pulse, lead intelligence, prospect intelligence, the data intelligence engine, parcel intelligence, the disposition optimizer, seller motivation and the direct-mail template list. The gate goes red if a screen starts calling one of them.
- "Scored leads convert 3× faster" in the Today suggestions is being removed on another branch. Delete its entry in the gate's allowed list once that lands.
- The negotiation script still lowers the offer for a distressed seller and suggests appeals to emotion. That is a policy question, so it was reported and not rewritten.
