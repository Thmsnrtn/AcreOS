## 2026-12-19 — the outcome grader never saw a founder rejection

**Lane:** cloud. **Carry from:** #1494 (`d317f0288`), whose audit named "`autonomyHealth`'s outcome grader matches only an exact `reverse`/`reject`" as pre-existing.

## Defect

`gradeRecentDecisions()` scores −2 ("system chose poorly") when the founder overrode a decision. It decided that by testing `founderOverrideAction === "reverse" || === "reject"`.

No writer produces `"reject"`. `decisionsInbox.reject()` stores the founder's free-text reason in that column, or nothing at all. So every founder rejection fell through to the last branch and was graded **+1, "Human-resolved, no reversal needed."**

The grade feeds outcome rollups and experiment results, so it had the wrong sign exactly where the founder disagreed with an agent.

## Fix

A rejection is now read from row state: `status === "rejected" && resolvedBy === "founder"`. The `/decision-log/:id/reverse` route still matches on `"reverse"` and keeps its own message.

The executor's `[AUTO-REJECT]` (`resolvedBy: "autonomous_executor"`) is the machine's decision, not the founder's, and is excluded.

## Proof

Run in `tests/unit/autonomyHealthOutcomeGrader.test.ts`, 7/7:

| Case | Expected grade | Result |
|---|---|---|
| Founder rejection with a reason | −2 | red on main |
| Founder rejection with no reason | −2 | red on main |
| Executor `[AUTO-REJECT]` | not −2 | passes |
| Founder approval that records the chosen option | +1 | passes |

Mutation: dropping the `resolvedBy === "founder"` clause turns the `[AUTO-REJECT]` case red. The founder-override gate still passes.

## Carries

- An executor `[AUTO-REJECT]` row lands in the last branch, "Human-resolved, no reversal needed" (+1). The label is wrong. How a machine rejection should be graded is a policy question I have not taken; it is noted here.
- Moving machine stamps out of `founderOverrideAction`: #1481 and #1492 have both landed, so this is unblocked. It needs a migration. A backfill of existing rows would be a data repair and needs founder word.
