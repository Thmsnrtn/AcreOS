## 2026-12-31 — A strong lead reaches the team's channel, and an offer says what its value rests on

**What was wrong.** Six small faults from the last hunt.

- Settings > Integrations offers "A big lead comes in" for Slack and Teams, on by default. It was checked when a lead was created, before any score exists, so it was never sent.
- Saving a second Slack channel quietly replaced the first.
- AI Offer showed "Est. Market Value" the same way whether it came from sales, from the value saved on the property, or from the county's assessed value plus 10%. With none of the three it asked the AI for prices around $0.
- On the phone property page, Comps did nothing.
- The EDDM map read a failed count as "0 parcels match", and showed nothing when the routes failed to load.
- The mail Credits tab said the monthly pool buys postcards, letters and campaign emails. It pays for none of them.

**What changed.**

- The team is told when a lead reaches a score of 80, from every place that saves a score: the nightly pass, the two score buttons and scoring many at once. One message per run, naming up to ten leads. A lead already at 80 or more isn't repeated, and sample leads are left out. The choice now reads "A lead scores 80 or more".
- The form says which channel a save will replace, and the button says "Replace the Slack channel".
- The AI Offer value says where it came from, and the AI is told too. With nothing to go on, the page says what to add and the AI isn't called.
- The full property page has a Comparables tab, and the phone's Comps button opens it.
- The EDDM map says when it couldn't count or load.
- The Credits tab lists what the pool pays for: texts, replies drafted by Pax, owner lookups and paid parcel lookups.

**Proof.** `bigLeadAlert.realdb.test.ts` runs the real scorers and the real score routes on a real database. `offerValueSaysWhereItCameFrom.test.ts` and `smallScreensTellTheTruth.test.tsx` cover the rest. Fourteen deliberate breaks each fail a test. The tests around it: 2663 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A company still has one Slack and one Teams channel.
- A lead whose score drops below 80 and comes back is told again.
- The two ways of scoring a lead use different rules and save to the same score.
- Opening the Comparables tab runs a search, as it does in the property window.
