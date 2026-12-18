## 2026-12-18 — A machine stamp is never a founder override (self-operation: the founder's record of what they did is true)

**The defect.** `decisions_inbox_items.founder_override_action` is where a founder's reversal, rejection reason, custom action or chosen option is recorded. Two machine paths write into the same column:
- the autonomous executor's model path stamps `[AUTO] <reasoning>` on an approval and `[AUTO-REJECT] <reasoning>` on a rejection;
- the decision default stamps `[DEFAULT after Nd] <label>`.

Every reader asked "is it non-null?", so the model's own decisions were counted, graded, taught and shown as the founder's.
- **autonomyHealth.** The "founder intervention rate" grade is red at 7 or more a week, so a working executor graded itself red.
- **founderNarrative.** The monthly letter counted the stamps as founder reversals and listed them as lowlights ("founder [AUTO] …").
- **systemTrends and trustEvolution.** The override rate and the agents' daily "overridden" count both included the stamps.
- **strategicProposals and companyMind.** The context they feed to the model presented the system's own approvals as founder reversals.
- **promptEvolutionMetaAgent and agentMemoryConsolidation.** These teach agents from founder reversals, and they were being taught from the model's own decisions.
- **The founder decisions page.** It told the founder "You overrode this with: [AUTO] …".
- **The pax-traces page.** It labelled the stamp "Founder override".

**What landed.**
- `shared/decisions/founderOverride.ts`: `isFounderOverride`, plus the prefix list it is built from.
- `server/services/decisions/founderOverrideSql.ts`: `founderOverrideRecorded`, the SQL twin built from the same list. It uses `starts_with`, so no prefix character acts as a pattern.
- All ten readers consume one of the two. The writers are unchanged (#1481 touches `decisionsInbox.ts`), and the stamps stay readable in the column.

**The gate.** `tests/unit/founderOverrideIsTheFounders.test.ts`:
- **Stamps come from the writers.** It derives the stamp templates from the writers' own source, so a new stamp the predicate does not recognise turns it red.
- **The SQL twin is pinned.** It checks the twin is built from the same prefix list.
- **Every reader is read.** It reads every file under server/, shared/ and client/src that names the column (any casing) or calls the rule, and requires each one to be classified.
- **Bare tests are forbidden.** The null and truthiness shapes (`isNotNull`, `!= null`, `&&`, `?`, `!`, `if (…)`, raw `IS NOT NULL`) are forbidden, including through a select alias (`override:`).

`founderOverrideSqlMatchesPredicate.realdb.test.ts` evaluates the SQL twin in real Postgres over a VALUES list and checks it against the JS predicate. It runs in the Test shards.

**Falsified.**
- M0: putting all ten original readers back turns it red on 12 offences.
- These also turn it red: the pax-traces `if (…)` shape (M9), a new `[AUTO-DEFER]` writer stamp (M6), the `[DEFAULT after ` prefix dropped (M7), a new unclassified reader file (M8), and trustEvolution back to raw `is not null` (M10).

**Left alone (noticed).**
- `autonomyHealth`'s outcome grader scores −2 only when the column is exactly `"reverse"` or `"reject"`. A founder rejection recorded with a reason (decisionsInbox writes the reason) is not graded as a reversal. That is a pre-existing defect.
- The writers still put machine reasoning in a column named for the founder. Moving it to `contextBundle` is cleaner. It touches `decisionsInbox.ts` and the executor, so it should wait until #1481 and #1492 land.
- The `[AUTO]` stamp is also the carry #1492 named. This slice cures its reader side.
