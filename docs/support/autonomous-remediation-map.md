# Autonomous support remediation map

Founder direction (2026-12-19): support should not only clear tickets and reply.
When an issue is technical, the system should fix it, or work toward a fix in
whatever way it can. Only what truly needs the founder should reach him.

This page is the human-readable map. The canonical form the system actually
runs is `shared/support/remedyCatalog.ts`. The autonomous resolver
(`server/ai/paxSupportResolver.ts`) consumes it, and
`tests/unit/supportRemedyCatalog.test.ts` pins that adoption in both directions.
Rows marked **gap** here are not in the catalog yet. They are the build queue.

## How a ticket flows

1. **Intake.** If `supportLegalIntake` classifies the ticket as legal or
   compliance, it goes straight to the founder, and no automatic answer runs on
   it (2026-12-19).
2. **Autonomous pass** (`resolveTicketWithPax`, runs on every new ticket):
   - It diagnoses with read tools.
   - It runs the catalog remedies for the matching case class. It then writes
     the reply from the remedies' actual results, in a later turn; a reply in
     the same turn as a remedy is refused.
   - Remedies come in two lanes, and dispatch decides the lane from
     `ALWAYS_ASK_SUPPORT_TOOLS`:
     - **runs now**: changes this account's own state at once, through the
       `executeSupportTool` chokepoint. That chokepoint applies the tenant
       check, Pax controls, rails, pause, and the permission ladder of the
       ticket's own user.
     - **waits for the customer's tap**: frozen as a one-tap ask in the
       customer's "Waiting for your tap" queue (Today and Inbox). Nothing
       changes until they approve it.
3. **Confidence gate.** If confidence is high enough, the reply posts and the
   ticket resolves. Otherwise it goes to the Opus second opinion. If that still
   isn't enough, a support card goes to Decisions. A card that carries a
   drafted reply can be default-applied (#1499).

## Case classes the system remedies itself

| Class | Diagnose | Remedy (lane) | Status |
|---|---|---|---|
| Background work failed (import, sync, email, webhook, notification) | activity, alerts, integration health, stuck jobs (`unlock_stuck_jobs`, a read since 2026-12-20) | `retry_failed_jobs` (now), `resolve_alert` (now) | **built** |
| Plan doesn't match what was paid | subscription, billing issues, plan limits | `resync_stripe` (tap) | **built** |
| Payment to AcreOS failed | billing issues, payment history | `apply_billing_fix`: card-update link or invoice retry (tap) | **built** |
| A setting is stuck (onboarding, notifications, AI settings, dashboard) | account diagnosis, activity, integrity | `fix_common_issue`, `reset_user_preferences` (tap) | **built** |
| How-to / what does my account hold | KB, product facts, 60+ account reads | answer from reads | **built** |
| Connected account disconnected (email/SMS identity, Stripe Connect, listing channel) | `check_integration_health` reads the customer's own Stripe account, Twilio/Lob/Regrid/SendGrid keys (vault or legacy, plus the last connection test) and connected mailboxes | give the customer the in-app place to reconnect each broken one (pinned place registry). Never re-authenticate as the customer (BYO rule). | **built** (reconnect place). Still a gap: retrying what queued behind the connection; listing channels are not read. A mailbox the provider refuses, or whose link is gone, is now recorded as `status: error` with its reason, and flips back to `connected` once it works again (`server/services/mailbox/mailboxHealth.ts`, written from `routes-mailbox.ts`, #1528), so the check no longer calls a dead mailbox healthy |
| Import with bad rows (CSV / tape) | row-level validator output | return row-by-row fixes; re-run the import once the file is corrected | **gap** |
| Stale or wrong figure after a change | integrity check | org-scoped cache refresh, then recompute | **gap** (`apply_self_healing_fix` not admitted: substring pattern match, opens its own tickets) |
| Stuck background job | job health: `unlock_stuck_jobs` reads BullMQ's own active set (every process's running jobs), says when it could not read it, and restarts nothing | real re-queue through BullMQ | **diagnosis built, remedy a gap**: finding a stuck job is automatic; restarting one stays a person's job, because a job that may still be running cannot be re-queued without risking the same work twice |
| Bulk fixes across an account | — | — | not needed (`apply_bulk_fix` not admitted: honest since #1502, but its retry kind is `retry_failed_jobs`, its cache kind clears a 60-second cache, and its other kinds change nothing) |
| Data quality fix | integrity check | fix with a real row count | **gap** (`fix_data_integrity_issue` not admitted: honest since #1502, but it changes nothing — it counts what `check_data_integrity` already reports; re-linking a deal is a person's call) |
| Paid data lookup failed | provider ledger, owed-refund findings | none needed from support: the money path already does it | already automatic. The provider registry debits the credit pool only after a PAID lookup succeeds, so a failed lookup is never charged (`server/services/providers/provider-registry.ts`). A lookup paid for BEFORE the vendor call refunds that pre-debit through `refundPoolDebit` when it comes back empty or fails (`routes-avm.ts`, `routes-skip-tracing.ts`, `residentialComps.ts`, `countyLandSales.ts`; the AVM, comps and county-sales paths also when the lookup throws). A refund that cannot be written after two tries is raised as a finding, and `owedRefundRetry` re-runs it daily inside the domain-audit job until it is written; it never ages out as stale (#1567). Pinned by `failedPaidLookupDebitsNothing`, `poolRefundFailureIsRaised`, `owedRefundRetryIsWired` and `owedRefundsRetriedUntilWritten.realdb` |
| Opt-out / stop messages from a lead (not the customer) | suppression list | revoke consent on the inbound STOP / natural-language opt-out | already automatic (`server/services/tcpaCompliance.ts`) |
| Small routine refund of a recorded purchase | purchase record | ≤ $50, at most once, via the routine-support policy | **built** (Solene worker lane) |

## What truly needs the founder

These are `FOUNDER_SUPPORT_CASES` in the catalog. Each one is there because a
standing rule puts it there:

- **Legal / compliance**: TCPA, cease-and-desist, data deletion, threat of
  legal action. These are founder hard-stops. The system marks the ticket
  urgent, opens one founder ask, and answers nothing.
- **Refunds, credits, discounts, pricing exceptions**: pricing is a hard-stop.
  The exception is a routine refund of ≤ $50.
- **Account ownership or takeover**: a model can't verify who owns an account
  from ticket text.
- **Security vulnerability or breach reports**: findings stay open until the
  founder decides.
- **A defect that needs a code change**: no autonomous path merges code. The
  system records the defect, tells the customer the truth, and the fix ships
  through a PR.
- **Money on the customer's own processor**: AcreOS is the rail and can't move
  that money; it can only explain what it recorded.
- **Custom contracts, enterprise terms, partnerships**: legal signing and
  pricing are hard-stops.

Everything else should end with either a fix the system made (or the customer
approved with a tap) or an answer from the account's own records.

## Honesty fixes these remedies depend on

A remedy that reports a fix it didn't make is worse than no remedy. These are
fixed in a sibling PR: bulk-fix false counts, the zero-row integrity fix, the
stuck-job retry claim, the "email scheduled" claim that sends nothing, the
"payment link sent" claim that only creates the link, the stale "clear cached
data" capability in the prompt, `restart_failed_job` hiding failures from
defect intake, the `featureOverrides` write to a column that doesn't exist, and
the hard-coded `check_recent_issues`. Once each is honest, its tool can be
admitted to the catalog.
