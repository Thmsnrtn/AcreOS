## 2026-12-21 — Shipped deal automations now wait for things that can happen

## What was wrong
Three shipped automations showed "Active" and could never run, because each waited for a deal stage or type that does not exist:
- **Seller Finance Note Setup** (installed for every note investor at signup) waited for stage `closed_won` and type `owner_finance`.
- **Property Acquisition Closed** waited for `closed_won`.
- **Deal Stage Advanced** waited for `due_diligence`, which is a property status and not a deal stage.

Checking every template found three more faults:
- **Fix-and-Flip — Rehab Kickoff** had no condition. It said "Rehab kicked off" on every stage change, including an offer going out.
- **Lead Converted to Deal** ran, but its tasks printed `{{leadAddress}}` and `{{leadFirstName}}` as literal text.
- In the workflow builder, "Is in" and "Is not in" could never match, because the value box saves text and the engine wanted a list. Typing `true` or a number never equalled the real value on the event.

## What changed
- **Note setup** runs when a sale closes and the deal is owner-financed. AcreOS already had one answer to that: `dealIsSellerFinanced`, which the closing checklist uses. It is true when the deal's saved analysis has an interest rate. The deal event now carries it as `sellerFinanced`.
- **Acquisition closed** and **rehab kickoff** run when an acquisition closes.
- **Deal Stage Advanced** runs at Accepted. The price is agreed, the contract is not yet in escrow, and the deal board's own next step there is "Order title". The description and notification now say Accepted.
- **Rows customers already installed** are repaired when they are matched, with no data migration. A row with its template's name and exactly the old conditions runs on the current ones. An edited row is left as written.
- **Lead Converted to Deal** uses the lead's real name fields.
- **The builder's** "Is in" and "Is not in" read a comma-separated list, and typed `true` or numbers match real values.
- **Deal Closed** no longer promises a buyer referral request in its description. That step was removed earlier.

## Proof
- New test `tests/unit/workflowTemplateConditionsCanOccur.test.ts` (18 cases). It drives the real event builders through every legal stage move and gives each event to the real matcher. A template on a live trigger that no event can run fails, with no list to edit.
- 11 mutations, one per fix or guard, each turned it red: the three old conditions, the missing deal type, the event without `sellerFinanced`, the rehab kickoff without a condition, the old-row repair removed, the repair applied to edited rows, lists as arrays only, strict equality, and the old lead placeholder. The edited-row mutation survived at first; the case was sharpened and it now goes red.
- 86 neighbouring test files ran: 1,799 passed and 1 failed. The failure was `server/workflowTriggerEmission.test.ts`, and it was right: the event said "not financed" for a deal with no analysis. It now says unknown (null), and that test records the new field. After the fix, the five closest files pass (130 cases).

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open
- An owner-financed sale closed without a rate on its deal analysis is not recognised, so note setup stays quiet for it. The template description says this.
- Installed copies of Lead Converted to Deal keep the old text until they are reinstalled.
- Descriptions that promise more than the steps do: New Lead Received (assigns a campaign), Note Payment Missed (emails the borrower), Note Payment Received (bumps a streak), Rent Received (late-fee flag), Tax Certificate Acquired (cure letter), Subdivision Phase Recorded (creates lot rows).
- Note Payment Received also runs on rent payments, which carry no borrower. Its email step fails there.
