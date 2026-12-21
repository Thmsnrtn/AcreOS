## 2026-12-19 — The autonomous executor keeps billing, legal and account-standing support cards for the founder

**What.** Tom confirmed auto-send for `support_escalation` on #1043. The desk recorded the condition with it: "any class touching billing, legal, or account standing remains excluded from auto-send." PR #1499 made default-apply honour that: `createFromEscalation` marks such a card with `contextBundle.defaultApplyExcluded`, and `planDefaultApply` skips it. But the 30-minute autonomous decision executor sends support replies through its own path (`executeSupportEscalationApproval`), and it had no such check. The desk asked for this as a separate PR rather than widening #1499. This is that PR, stacked on #1499's branch.

**Change (`server/services/autonomousDecisionExecutor.ts`):**
- **The pending query** leaves marked support cards out. They never take one of the 20 slots, so high-urgency billing cards cannot crowd out the cards the executor can actually work.
- **`processInboxItem`** hard-stops a support card kept for the founder before any model call, reply or status write. The card stays in the founder's queue.
- **The reason comes from the mark.** If the card is unmarked (created before #1499), the reason comes from its own ticket, read scoped to the card's org, through the same `supportAutoSendExclusion` that `decisionsInbox` uses. That function is now exported; it is the one definition both paths read.
- **A ticket that cannot be read keeps the card** (fails closed).

**Proof:**
- `tests/unit/executorKeepsSupportExclusions.test.ts` has 8 tests:
  - the query filter;
  - a marked card hard-stopped before its ticket is read;
  - unmarked cards classified from their ticket: billing, legal, account standing;
  - fail-closed when the ticket cannot be read;
  - an ordinary ticket and a blank mark are not held.
- Six mutations, each red:
  - X1: the check removed (5 red);
  - X2: the query filter removed;
  - X3: fail open;
  - X4: ticket read not org-scoped;
  - X5: mark ignored;
  - X6: billing category ignored.

**Next moves:**
1. When #1499 lands, retarget this PR to main. Its delta is only the executor check, the export and the test.
2. A real "handled without the founder" count. `getResolutionStats` is unwired and hard-codes 0; the Duet lane has it as a starter task.
3. `escalate_to_human` cards carry no draft, so the founder's tap has nothing to send. Draft one before escalating.
