## 2026-12-18 — main red: the Letter's note-payment count meets #1476's payments gate

**What broke.** Two PRs landed in this order:
- #1473 added `server/services/founder/founderWeek.ts`. It counts completed borrower note payments as a customer outcome. The Letter renders that as "Note payments customers received: N this week across M customers" (`shared/outcomes/founderWeek.ts`).
- #1476 then added `founderMrrIsNeverNotePayments.test.ts`, which fails any founder-facing file that reads `payments` unless it is allowlisted with the name it shows.

Each PR was green on its own. Their composition on main `ca3fd8a77` is red in two CI shards ("TypeScript + Tests" and "Pre-deploy Tests", shard 1/3), and every PR's CI inherits that.

**Fix.** `founderWeek.ts` is added to `NOTE_PAYMENT_READERS` under its field name `notePayments`. That is the path the gate prescribes for a surface that genuinely shows customer note payments. Here it is a count, never an amount, and AcreOS MRR in the same report comes from `mrrNow`.

The gate is unchanged. A new founder file reading `payments` still fails. If `founderWeek.ts` stops reading `payments` or renames the field, the stale-entry check fails.

**Proof.** On main the gate is red, 1 of 21 tests failing. With the entry it is 21/21.

**Lesson for the queue.** A gate that names a population ("founder-facing files") must be re-run against main as it is when it lands, not as it was when the PR branched. #1476's head was green against a main that did not yet hold #1473.
