## 2026-12-21 — RW-P3 slice 1: deleting a standing assignment withdraws its parked asks

**Lane:** cloud lane. **Branch:** `claude/assignment-delete-withdraws-asks-*`. **Draft PR**, never undrafted by me. Desk GO: 7900710610, on the scoping in 7900335323.

## What was wrong (a live defect, recorded desk-side)

A standing assignment, which is a scheduled Pax prompt (`scheduled_tasks.type = "pax_prompt"`), parks its consequential steps as asks. Each ask is frozen with `sourceRef.scheduledTaskId` (`server/ai/tools.ts`, `askSourceRef`). Nothing ever read that field.

Deleting the assignment, by either `DELETE /api/ai/scheduled-tasks/:id` or `DELETE /api/scheduled-tasks/:id`, removed the task row and left every one of its asks pending and approvable for up to 24 hours. A tap after the delete still ran work the customer had revoked.

## What changed

- **Delete withdraws.** `storage.deleteScheduledTask` is the one delete every route goes through. It now returns the deleted rows and calls `withdrawAsksForDeletedAssignment` (`server/services/approvalKernel.ts`). That is a guarded `pending → rejected` update, scoped by org and by `source_ref ->> 'scheduledTaskId'`, which means it cannot:
  - touch another org's asks;
  - touch an executed or claimed ask;
  - touch an ask from a different assignment.
  
  Each withdrawn ask:
  - carries `resultSummary = { withdrawn: true, reason, scheduledTaskId }`, while the ask's own `reason` (why Pax asked) is kept;
  - gets a "What Pax did" receipt (`activity_log`, action `ask_withdrawn`, attributed to the user who deleted the assignment);
  - updates the needs-you badge.
- **Approval refuses an orphan.** `approvePendingAction` checks, after its claim, whether the ask's assignment still exists in the org. If it does not, the ask is withdrawn the same way, receipted, and the call returns the new outcome `withdrawn`. Nothing executes and no `pax_sends` row is written. This covers a delete racing the tap, and a delete-side withdrawal that failed. `POST /api/pax/pending-actions/:id/approve` answers `withdrawn` with the authored copy `ASSIGNMENT_DELETED_MESSAGE`.
- **Pause is unchanged on purpose** (desk ruling). Pausing stops future runs only; parked asks stay for the operator.
- **Not in this slice** (the founder sub-questions stay Tom's): no grant cards, no assignment-contract copy, no earned-expansion offers, and no change to FD5. FD5's meaning of "asking", the waiver/terms text and the CR-025 tier wording are not touched.

## Proof

- **New `tests/unit/deletedAssignmentWithdrawsAsks.realdb.test.ts`** (5 tests on a real database):
  - Delete withdraws exactly this assignment's pending asks, with the reason and a receipt, and keeps the ask's own reason. Left untouched: a sibling assignment's ask, an ask with no assignment, an executed ask, and another org's ask naming the same id.
  - Pause leaves parked asks pending.
  - A tap on an orphaned ask returns `withdrawn`; the executor is never called and no send is recorded.
  - Control: a tap on a live assignment's ask executes.
  - A withdrawn ask cannot be approved afterwards.
- **New `tests/unit/assignmentDeleteIsOneChokepoint.test.ts`** (3 tests, comments stripped). The population is every `.ts` under `server/`, with a vacuity floor. It looks for two shapes: a Drizzle `.delete(scheduledTasks)` and raw `DELETE FROM scheduled_tasks`. There must be exactly one site, the storage method, and it must call the withdrawal.
- **Mutations: 9 of 9 red.**
  - M1: the delete no longer withdraws.
  - M2: the org predicate is dropped.
  - M3: the pending guard is dropped.
  - M4: the orphan check is dropped.
  - M5: no receipt.
  - M6: the predicate reads the wrong sourceRef key.
  - M7: the ask's own reason is overwritten.
  - M8: a route deletes the row directly.
  - M9: the storage method stops calling the withdrawal.
  
  Each file was restored and confirmed with `cmp`.

## Left open

- The client shows nothing special for a withdrawn ask yet. It leaves the queue (the badge updates), and the receipt is in "What Pax did". A tap from a stale card gets the authored 400.
- Memory unification (the RW-P2 remainder) is its own slices: M-1 (#1568) and M-2 (#1570). M-3 is held with Tom.

## Gates
- Neighbours: 50 files / 836 tests.
  - The first run had one failure, `paxPauseCoverage`: the withdrawal receipt reads `getPaxControls` for stance attribution, so the gate saw `approvalKernel.ts` consulting the pause state without being enumerated.
  - It only records the state and enforces nothing, the same shape as the `ask_expired` receipt. It is now a `PAUSE_READ_ONLY_CONSUMERS` member, with a matching line in `paxPause.ts`'s header. The test is 61/61.
- Full `npm run check`: rc=0 on the finished tree.
- The pre-commit hook ran on the commit.
