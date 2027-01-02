## 2027-01-01 — A bid you're using stays as it is, and a held project hasn't started

**What was wrong.** The audit of the rehab budget change found three gaps.
- An accepted bid whose amounts are committed on the line items can't be removed. Changing it by one dollar got round that: the bid no longer matched the line, so it could go, and the line kept an amount with no bid behind it.
- A project put on hold straight from planning got that day as its start date, and its holding cost began to count.
- Two people, or two tabs, applying and removing a bid at the same moment could leave an amount committed with no bid. Accepting and removing at the same moment could leave the other bids rejected with nothing accepted.

**What changed.**
- An accepted bid's amount for a category can't be changed while a line is committed at that amount. The message names the lines and says to change them first. Notes, dates, the contractor and other categories can still change.
- A project held from planning gets its start date the day it comes off hold. If work had begun before the hold, or its moves weren't recorded, no date is filled in.
- Accepting, applying, changing and removing a bid on one project take turns, and each reads the bid again when its turn comes.

**Proof.** Real routes and database, with each pair of requests held until both are waiting, in both orders. Tests were also added for the four changes the audit made that no test noticed: spending on a project with no budget, the budget sent to a workflow, and the sale date and missing budget in Pax. 12 deliberate breaks were each caught by a test. The tests around it: 1110 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A line's committed amount typed on the line itself doesn't wait for a bid being changed.
- A project on hold with no start date that had begun work before needs its date typed on the project page.
