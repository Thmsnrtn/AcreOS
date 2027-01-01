/**
 * The daily domain-audit sweep: the shared domain-audit detectors, then the
 * owed-refund retry, then the stale sweep.
 *
 * Extracted verbatim from runScheduledJobs.ts (S3 decomposition, 2026-12-21)
 * when the owed-refund retry joined it. Same lock (`domain_audit`, 23h TTL),
 * same cadence, same log lane. runScheduledJobs.ts imports
 * `startDomainAuditJob` and calls it from its orchestrator exactly as before.
 */

import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { thrownText } from "../utils/thrownText";

// ── Domain-audit substrate (Iris) — daily continuous-audit sweep ─────────────
// Runs the shared domain-audit detectors (Lena/Iyari exemplars today; the
// other domains register theirs over time) and then sweeps stale findings.
// One bad detector never breaks the others (runDomainAudits isolates each).
async function processDomainAudits() {
  try {
    const { runDomainAudits, staleFindings } = await import('../services/audit/domainAudit');
    // Lena (finance) — the full finance-audit loop: tax_reserve (exemplar) +
    // envelope_overrun + runway_crunch, registered as one coherent set.
    const { financeDetectors } = await import('../services/lena/financeAudit');
    const { observationRateDetector } = await import('../services/audit/detectors/observationRateDetector');
    // Andrei (domain "ai") — Pax quality-drift detectors: hallucination-flag-rate
    // spike (load-bearing), eval-pass-rate regression, cost-per-interaction creep.
    const { aiQualityDetectors } = await import('../services/andrei/aiQualityAudit');
    // Tess (reliability) — SES platform identity watchdog: DKIM / MAIL FROM /
    // verified-for-sending status straight from SES, so a failing identity
    // pages here instead of only via an AWS Health email in a human inbox.
    const { platformEmailIdentityDetector } = await import('../services/audit/detectors/platformEmailIdentityDetector');
    // Tess (reliability) — credential LIVENESS: re-authenticates every
    // configured vendor key against a free endpoint daily. Born 2026-07-04:
    // four keys were dead while presence checks said "live".
    const { credentialLivenessDetector } = await import('../services/audit/detectors/credentialLivenessDetector');

    // Rates that stop being true on a known date: warn before they do.
    const { datedTablesDetector } = await import('../services/audit/detectors/datedTablesDetector');

    const result = await runDomainAudits([
      ...financeDetectors,
      observationRateDetector,
      ...aiQualityDetectors,
      platformEmailIdentityDetector,
      credentialLivenessDetector,
      datedTablesDetector,
    ]);
    // Owed credit refunds are re-run BEFORE the stale sweep: one that still
    // cannot be written is re-raised (re-opened, last seen now), so money a
    // customer is owed never ages out as "stale". Its own try, so a failure
    // here never costs the audit or the sweep.
    let owedRefunds = "not run";
    try {
      const { retryOwedRefunds } = await import('../services/owedRefundRetry');
      const owed = await retryOwedRefunds();
      owedRefunds = `${owed.refunded}/${owed.examined} refunded, ${owed.stillFailing} still failing, ${owed.nothingOwed} nothing owed, ${owed.unreadable} unreadable`;
    } catch (err) {
      log(`Owed-refund retry failed: ${thrownText(err)}`, 'domain-audit');
    }
    // Auto-age open findings whose condition stopped firing >7d ago.
    const staled = await staleFindings(7);

    log(
      `Domain audits: detectors=${result.detectorsRun}, failed=${result.detectorsFailed}, findings=${result.findingsRecorded}, staled=${staled}, owed refunds: ${owedRefunds}`,
      'domain-audit',
    );
  } catch (err) {
    log(`Domain audit job error: ${err}`, 'domain-audit');
  }
}

export function startDomainAuditJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  // Lock TTL slightly less than the interval — withJobLock never releases on
  // completion, so this TTL IS the once-daily fleet-wide dedupe. Known
  // tradeoff (WS5 drill, 2026-07-08): a holder that crashes mid-run blocks
  // re-running until expiry, costing at most one day's audit — acceptable
  // for a daily observability job; do NOT shorten without adding a
  // completion-release, or multi-instance boots would re-run the audit daily.
  const TTL_SECONDS = 23 * 60 * 60;

  log('Starting domain-audit background job (daily)', 'domain-audit');

  // Run once shortly after boot so a fresh deploy seeds the cockpit, then daily.
  trackInterval(() => {
    withJobLock('domain_audit', TTL_SECONDS, processDomainAudits).catch(err => {
      log(`Scheduled domain audit run failed: ${err}`, 'domain-audit');
    });
  }, ONE_DAY);

  withJobLock('domain_audit', TTL_SECONDS, processDomainAudits).catch(err => {
    log(`Initial domain audit run failed: ${err}`, 'domain-audit');
  });
}
