## 2026-12-20 — Cloud lane: the remedy catalog's refusal reasons, after #1502

Follow-up 1 from `2026-12-20-cloud-lane-support-and-duet-verification.md` ("admit the #1502 tools into the remedy catalog once #1500 lands"). #1500 landed as `3c491bd2c`.

**Outcome: nothing newly admitted, three reasons corrected.** The catalog refused `apply_bulk_fix`, `fix_data_integrity_issue` and `unlock_stuck_jobs` because each reported fixes it did not make. #1502 made all three honest, so those three reasons were false on main. Read against the code, none of the three is now a remedy worth admitting:
- `apply_bulk_fix`: its retry kind is the already-admitted `retry_failed_jobs`, its cache kind clears a 60-second cache that expires on its own, and every other kind changes nothing.
- `fix_data_integrity_issue`: it changes nothing on any path. It counts deals with no property in this account, which the admitted `check_data_integrity` read already reports; re-linking a deal is a person's call.
- `unlock_stuck_jobs`: it reports and restarts nothing, but it reads only this process's in-memory job cache, which under BullMQ does not see jobs other processes hold. Its "no stuck jobs found" could be a false all-clear, so it is not even a safe diagnose read.

**New gate:** `tests/unit/remedyNotAdmittedReasonsHold.test.ts` pins each reason to the code it describes, with the refused-tool list enumerated. Six product-code mutations, one per claim, each turned it red. If one fails later, the tool changed: re-decide its admission, then rewrite the reason and the pin.

**Still open for a future session:** the "stuck background job" row in `docs/support/autonomous-remediation-map.md` is a real gap. A BullMQ-backed read of active jobs for one org would make it a safe diagnose read; a restart still is not, because a job that may be running cannot be re-queued without risking duplicate work.
