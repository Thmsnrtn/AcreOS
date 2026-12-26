## 2026-12-21 — The 14-day trial is now full Pro, and the customer can see it

**Founder ruling 16 (2026-12-21):** the 14-day trial grants the full Pro tier; AI and other outside consumption in the trial stays capped or passed through, never silently subsidized.

## What was wrong

The site says "Start free: 14 days, no card" and "Full feature access during the trial". A new org got none of that.

- Signup stored the org on Free with a trial end date, and no feature or limit check read the date. Property 4, note 3, Pax message 6 and the first campaign were refused.
- The trial banner looked for a status these orgs never have, so it never showed. The customer could not see that a trial existed.
- The "trial ending" and "trial ended" emails called a function that does not exist. None was ever sent. The "ended" check also looked back six hours in a job that runs once a day, so it missed most trials.
- The pricing page said every paid plan includes a 14-day free trial. A signup already uses the one trial, so buying a plan charges the card that day.

## What changed

**One function answers which tier's features and limits apply now:** `effectiveTierFor(org)` in `server/services/effectiveTier.ts`. It answers Pro while a free org's trial window is open, and the stored plan otherwise. The window test is the one the trial credits already used (`isInTrialWindow`, now in `trialWindow.ts`).

- **Uses Pro during the trial:** lead, property, note, campaign and Pax-message limits; seats and invites; team messaging; connecting your own provider keys; feature flags; the assistant's actions; what Pax says the plan allows; the "near your limit" checks.
- **Stays on the stored plan:** the monthly credit pool (25), the AI allowance and cost ceilings ($2 a day, $20 in 30 days), the $5 of free trial usage, the Pax model, the five-letter mail cap, request quotas, everything billed, and every revenue or founder figure. A trial is not counted as a paying customer.
- `tests/unit/effectiveTierReaders.test.ts` holds the list of every file that reads the stored plan, with its class and the reason. A new reader that is in no class fails.

**What the customer sees when the trial ends.** Nothing is deleted and no data is changed. Records, conversations and connected keys can still be read, teammates keep their access, and own keys can be removed. Adding more is refused with, for example: "You have 4 properties and Free allows 3. They all stay; adding more needs a bigger plan. Starter allows 50 properties." The plan it names is one that would really accept the next record. In the last three days the banner says what is about to happen.

**Still shown as on Free.** Settings keeps "Free" as the current plan and every upgrade button.

**Trial emails** go to the owner through the existing email registry (suppression list, unsubscribe footer, send log). A send that fails is recorded as not sent. An org with a Stripe subscription never gets one.

**Guards around the change.**
- `expireTrials` no longer touches an org with a Stripe subscription. A subscriber on a Stripe trial whose signup trial had passed would have been put on Free.
- `startTrial` opens the window and leaves the stored plan alone. It used to store the paid plan itself, which would have handed out that plan's AI allowance and credit pool.
- The agent action "extend trial" refuses. It never worked on these orgs; now that it could see them, it would have handed out a second full Pro trial without the founder.

**Copy.** The pricing page and the landing page now say that every new account starts with 14 days of Pro features and limits, free and with no card. The landing line "Full feature access" became "Every Pro feature". No price changed.

## Proof

- `trialIsFullPro.realdb.test.ts` (11): the real routes on a real database. Limits, the fourth property and the refusal after the trial, seats, messages, own keys, money unchanged, trial status, `expireTrials`, trial emails with the mail transport replaced.
- `trialPlanRules.test.ts` (6), `trialSurfaces.test.tsx` (8, real components), `effectiveTierReaders.test.ts` (6).
- 18 mutations, one at a time, each putting an old behaviour back or handing the trial paid consumption. All 18 turned a test red.
- Two existing tests changed: `gettingStartedHonesty` pinned the raw plan read, and `accountViewDtos` lists the new `effectiveTier` field. `paxAccountReadsAreOrgPinned` gained a stub and a trial case.
- Not tested by behaviour: the read-only message tray in the browser, the upsell email skipping trial orgs, and the "extend trial" refusal.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- **Founder: five letters in the trial.** Pro has no letter cap, but the trial keeps Free's five because mail is money. Mail already goes out only on the customer's own Lob or PostGrid account or on purchased credits. Recommendation: lift the cap in the trial.
- **Founder: which AI model Pax uses in the trial.** It stays on Free's (Haiku); Pro's is Sonnet. Recommendation: use Pro's, since the $2 a day and $20 ceilings hold either way. The customer gets fewer turns and sees the real product.
- **Founder: how much AI a trial may cost.** The Pax part is capped at $5. Document reading and other non-chat AI is held only by the $2 a day and $20 in 30 days ceilings, and before this Free's five messages a month also held it. Recommendation: accept $20 as the cap for design partners.
- **Founder: a customer who buys Pro on day 3** still pays credits for Pax until day 14, because the 2026-10-12 decision keeps any org inside its window on trial credits. Recommendation: end that rule when they buy a plan.
- **Founder: extending a trial** by hand has no tool now.
- `usage-limit-banner.tsx` (another session's file) names the plan "Pro" to a trial org. True of the limit, not of the plan.
- Settings says "Upgrade below to unlock more features!" to a trial org, which already has them.
