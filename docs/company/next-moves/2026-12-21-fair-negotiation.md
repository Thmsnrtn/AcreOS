## 2026-12-21 — A seller's hardship never lowers a suggested offer, and nobody is coached to press them

**Session:** cloud lane. **Branch:** `claude/fair-negotiation`. Founder ruling, 2026-12-23 (this file keeps the batch date the shipping script uses).

## The ruling

Recorded here because it governs every future surface that suggests a price for land:

- The offer comes from the land's value, its condition, the costs and the customer's target profit.
- Hardship never lowers the number.
- The pressure tactics go. In their place are honest points: a quick close, no agent commission, and a clear explanation of how the offer was worked out.
- If a seller is in a hard spot, the app suggests being patient and giving them time to get advice.

Customers can still offer whatever they like. This is about what the app suggests.

## What was wrong

Six places took money off when an owner looked desperate:

| Where | What it did |
|---|---|
| Negotiation helper | 60% of asking for a "distressed" seller, 75% otherwise; "highlight risks of waiting", "appeal to emotions and legacy" |
| Its plan tool | Took the market value and the seller's motivation from the model; "distressed" bought at 65% |
| Motivation score | A lower percentage of value the higher the score, with an invented acceptance chance |
| Lead motivation profile | 55% of market, less 5 points for financial distress, 5 for urgency, 2 for an inheritance |
| Seller intent page | An offer range that fell with the intent score, and an "aggressive" approach |
| Price suggestions | Up to 8% off an acquisition price and 10% off a counter-offer for a high intent score |

The blind-offer wizard also recommended its 20% tier for an out-of-state owner behind on taxes. Two outreach letters opened by telling the owner about their back taxes or their inheritance.

## What changed

- `server/services/fairLandOffer.ts` works the offer out from the land and says how. Its input has no field for the seller, so a caller has nowhere to put a motivation. All six places use it, or no longer read the seller at all.
- Settings, Underwriting has a **target profit** (`underwritingDefaults.landDeal.targetProfitPct`, no migration). It starts at 25% and says it is a starting figure.
- The deal page's script is written around the offer the customer made. The model is given honesty rules and is not told what trouble a seller may be in.
- Approaches are standard, patient or walk away. Signs of hardship always mean patient, before any model is asked. Ranges and "aggressive" labels saved earlier are not shown.
- Pax's standing instructions carry the rule, and the pressure wording is gone from outreach advice, letter templates and tips.
- The motivation score itself is unchanged. It still orders who to contact.
- The price suggestion no longer reads another table by lead id alone, so one tenancy exemption is gone.
- The blind-offer report counts its sales by source in a `Map`. The code scan flagged the old plain-object count, which used text from the request as a key. It could only garble the sender's own count.

## Proof

- `hardshipNeverLowersTheOffer.test.ts` and its `.realdb` sibling ask every path about the same land under two very different owners and require the same money.
- One sweep parses every string in the server, shared code and pages for the pressure wording.
- The new rule was broken 12 different ways, one at a time. The tests failed for every one.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- A lawyer hasn't reviewed where state law draws the line on dealing with sellers in distress.
- `predictAcceptanceProbability` in `aiOfferService.ts` and `negotiationEnhancements.ts` still use invented acceptance chances. Neither sets a price.
- The market tiers in the AI offer suggestions (40 to 80% of value) don't read the target profit yet.
- The support chat's own files are out of this lane.
