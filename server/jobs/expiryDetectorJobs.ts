/**
 * Daily due/expiry detector job registrations — a cohesive job-group carved out
 * of the runScheduledJobs god-file (S3 decomposition, continuing the pattern
 * leadCampaignJobs.ts started 2026-07-16). Both jobs are thin schedulers over a
 * pure daily scan that lives in server/services/*; each publishes one mesh event
 * per NEW finding (deduped against the mesh ledger — no new migration) and fires
 * the matching workflow trigger events. Registered by runScheduledJobs().
 */

import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { clock } from "../utils/clock";

// ============================================================================
// Jarvis 2.1 (audit G2) — Note payment due-date detector. Daily 11:00 UTC
// (an hour before the Solene morning pulse at 12:00 UTC so the tick reads a
// fresh signal). Scans active notes for borrower payments due in the next 7
// days or overdue: one mesh event per NEW finding (deterministic dedupe key
// checked against the mesh ledger — a rerun never re-publishes), plus
// aggregate counts-only outward senses via perception.recordSense. Observe-
// only; overdue events at priority 3 ride the existing notification-router.
// Cheap: two indexed reads + a handful of inserts; no external API calls.
// ============================================================================
export function startNotePaymentDueDetectorJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 10 * 60;

  log('Registering note payment due-date detector (daily 11:00 UTC)', 'note-payments');

  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() === 11) {
      import('../services/notePaymentDueDetector').then(({ runNotePaymentDueScan }) => {
        withJobLock('note_payment_due_scan', TTL_SECONDS, async () => {
          const r = await runNotePaymentDueScan();
          log(
            `Note payment scan: scanned=${r.scanned} dueSoon=${r.dueSoon} overdue=${r.overdue} published=${r.published} errors=${r.errors}`,
            'note-payments',
          );
        }).catch(err => {
          log(`Note payment due scan failed: ${err}`, 'note-payments');
        });
      }).catch(err => log(`Note payment detector import failed: ${err}`, 'note-payments'));
    }
  }, ONE_HOUR);
}

// ============================================================================
// Audit Wave 1 (buy_and_hold beta→core) — lease-expiry detector. Daily 10:00 UTC
// (an hour before the note payment detector at 11:00 so the two landlord/note
// daily scans interleave cleanly). Scans active leases whose end date is within
// the next 60 days (skips month-to-month / non-active), publishes one mesh event
// per NEW finding (deterministic dedupe key checked against the mesh ledger — a
// rerun never re-publishes), and fires BOTH lease workflow events
// (lease.renewal_countdown_60d + lease.expiring_60d) for it. Cheap: one indexed
// read + a handful of inserts; no external API calls. Same shape as the note
// payment detector — no new migration.
// ============================================================================
// ============================================================================
// P3-3 (decided 2026-11-16) — the daily rent cycle. Daily 09:00 UTC (an hour
// before the lease-expiry scan so the landlord daily scans interleave
// cleanly). Two halves in server/services/rentCycle.ts: (1) scheduled rent
// charge generation for every org with a generatable lease — the generator
// existed operator-triggered only, so a landlord who never pressed the
// button had an empty ledger; (2) the late-rent trigger — one mesh event per
// NEW overdue charge (deduped against the mesh ledger) + the charge's
// legalPosture flip ok → late. Idempotent throughout: a rerun generates
// nothing and re-fires nothing.
// ============================================================================
export function startRentCycleJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 10 * 60;

  log('Registering rent cycle (daily 09:00 UTC)', 'rent-cycle');

  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() === 9) {
      import('../services/rentCycle').then(({ runRentCycle }) => {
        withJobLock('rent_cycle_daily', TTL_SECONDS, async () => {
          const r = await runRentCycle();
          log(
            `Rent cycle: orgs=${r.orgsGenerated} inserted=${r.chargesInserted} lateScanned=${r.lateScanned} lateFindings=${r.lateFindings} latePublished=${r.latePublished} flipped=${r.posturesFlipped} errors=${r.errors}`,
            'rent-cycle',
          );
        }).catch(err => {
          log(`Rent cycle failed: ${err}`, 'rent-cycle');
        });
      }).catch(err => log(`Rent cycle import failed: ${err}`, 'rent-cycle'));
    }
  }, ONE_HOUR);
}

export function startLeaseExpiryDetectorJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 10 * 60;

  log('Registering lease-expiry detector (daily 10:00 UTC)', 'lease-expiry');

  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() === 10) {
      import('../services/leaseExpiryDetector').then(({ runLeaseExpiryScan }) => {
        withJobLock('lease_expiry_scan', TTL_SECONDS, async () => {
          const r = await runLeaseExpiryScan();
          log(
            `Lease expiry scan: scanned=${r.scanned} inWindow=${r.inWindow} published=${r.published} emitted=${r.emitted} pastEnd=${r.pastEnd} alerted=${r.alerted} errors=${r.errors}`,
            'lease-expiry',
          );
        }).catch(err => {
          log(`Lease expiry scan failed: ${err}`, 'lease-expiry');
        });
      }).catch(err => log(`Lease expiry detector import failed: ${err}`, 'lease-expiry'));
    }
  }, ONE_HOUR);
}
