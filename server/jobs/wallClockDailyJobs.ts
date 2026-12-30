/**
 * Wall-clock daily jobs (S3-style decomposition: carved out of
 * runScheduledJobs.ts 2026-12-09 with the phase-miss cure — the
 * monolith's strictly-down linecount ratchet does not admit the cure's
 * net-new lines, so the four jobs moved here; runScheduledJobs.ts still
 * owns the boot sequence and calls the four start functions from here).
 *
 * These are the four daily jobs that shared one defect: an hourly
 * `trackInterval` tick gated by a 5-minute wall-clock window
 * (`getUTCHours() === H && getUTCMinutes() < 5`). A setInterval's phase
 * is set by process start, so a tick lands inside the window only when
 * the worker booted in the window's minutes — beatrice_reg_watch went
 * 16 days without a single run (last run 2026-11-23) while every deploy
 * re-rolled the phase at ~8% odds. All four are now
 * `scheduleSelfRescheduling` jobs pinned to their UTC wall-clock slot
 * via `nextDailyUtcDelayMs` (server/jobs/scheduler.ts), keeping their
 * registry names, DAY cadence, withJobLock names/TTLs, bodies and log
 * lines. Window-guarded jobs that tick every 5 minutes are NOT in this
 * class (a 5-minute tick always lands inside a 5-minute window) and
 * stay where they are.
 *
 * The three W5a trust jobs (owner_optout_deadlines, giving_monthly,
 * collateral_watch) joined this file 2026-12-17 — the same cure for the
 * same defect class, off the hourly tick they shared in the deleted
 * server/jobs/trustJobs.ts; see the W5a section at the bottom.
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";
import { clock } from "../utils/clock";

// the AcreOS rank, persists to soren_seo_rankings, and fires a structured
// logger.warn when rank changes ≥10 positions vs the prior reading.
// Detection-only — no founder push channel; the cron's drift signal is the
// only out-of-band notification.
export function startSorenSeoTrackerJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering Soren SEO ranking tracker (daily 06:00 UTC, self-rescheduling)',
    'soren-seo',
  );

  // Self-rescheduling pinned to the 06:00 UTC wall clock — was an hourly
  // tick against a 06:00–06:05 window guard, the same phase-miss class
  // that kept beatrice_reg_watch dark for 16 days (see
  // startBeatriceRegWatchJob). A setInterval only lands in a 5-minute
  // window when the process booted in minutes :00–:04.
  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'soren_seo_tracker',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(6, 0, clock.nowMs()),
        run: async () => {
          const persisted = await withJobLock('soren_seo_tracker', TTL_SECONDS, async () => {
            const { trackRankings } = await import(
              '../services/soren/seoTracker'
            );
            const r = await trackRankings();
            log(
              `[soren-seo] daily run: pages=${r.pagesChecked} keywords=${r.keywordsChecked} persisted=${r.rankingsPersisted} changes=${r.rankChangesDetected} errors=${r.errors}`,
              'soren-seo',
            );
            return r.rankingsPersisted;
          });
          return persisted ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[soren-seo] scheduler import failed: ${err}`, 'soren-seo');
    });
}

// ── External-watch: Anthropic model-upgrade-path backfill (daily 03:30 UTC) ─
// Layer 4 cap #18. Anthropic-watch's ingest hook already calls
// processWatchEvent inline on every newly-inserted event. This backfill is
// belt-and-suspenders: scans for any anthropic_api events lacking a
// solene_model_upgrade_recommendations row (i.e. the inline hook failed or
// the event predates the hook landing) and processes them. Idempotent via
// the UNIQUE(source_event_id) constraint on the recommendations table.
export function startModelUpgradePathBackfillJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering model-upgrade-path backfill (daily 03:30 UTC, self-rescheduling)',
    'model-upgrade',
  );

  // Self-rescheduling pinned to the 03:30 UTC wall clock — was an hourly
  // tick against a 03:30–03:35 window guard, the same phase-miss class
  // that kept beatrice_reg_watch dark for 16 days (see
  // startBeatriceRegWatchJob). A setInterval only lands in a 5-minute
  // window when the process booted in minutes :30–:34.
  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'model_upgrade_backfill',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(3, 30, clock.nowMs()),
        run: async () => {
          const processed = await withJobLock('model_upgrade_backfill', TTL_SECONDS, async () => {
            const { processUnactionedEvents } = await import(
              '../services/external-watch/modelUpgradePath'
            );
            const r = await processUnactionedEvents();
            log(
              `[model-upgrade] backfill: processed=${r.processed} recommended=${r.recommended}`,
              'model-upgrade',
            );
            return r.processed;
          });
          return processed ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[model-upgrade] scheduler import failed: ${err}`, 'model-upgrade');
    });
}

// ── Solene — failure-mode library seeder (boot + daily 05:00 UTC) ───────────
// Layer 3 cap #12. Reads docs/internal/failure-modes/*.md from disk and
// UPSERTs into solene_failure_modes. Disk is the source of truth; the DB
// table backs the per-dispatch prompt injection in dispatchRunner. Boot
// run lands 60s after startup so first-boot prompts get the library
// immediately. Daily run picks up newly-authored failure-mode docs.
export function startSoleneFailureModeLibrarySeedJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering Solene failure-mode library seeder (boot + daily 05:00 UTC)',
    'failure-modes',
  );

  const runSeed = async (label: 'initial' | 'daily'): Promise<number> => {
    const inserted = await withJobLock('solene_failure_modes_seed', TTL_SECONDS, async () => {
      const { seedFailureModesFromDisk } = await import(
        '../services/solene/failureModeLibrary'
      );
      const r = await seedFailureModesFromDisk();
      log(
        `[failure-modes] ${label} seed: inserted=${r.inserted} skipped=${r.skipped}`,
        'failure-modes',
      );
      return r.inserted;
    });
    return inserted ?? 0;
  };

  // Initial seed 60s after startup.
  setTimeout(() => {
    void runSeed('initial').catch((err) => {
      log(`[failure-modes] initial seed failed: ${err}`, 'failure-modes');
    });
  }, 60 * 1000);

  // Daily refresh at 05:00 UTC — picks up newly-authored docs.
  // Self-rescheduling pinned to the wall clock: this leg previously
  // ticked hourly against a 05:00–05:05 window guard, the same
  // phase-miss class that kept beatrice_reg_watch dark for 16 days
  // (see startBeatriceRegWatchJob) — between deploys, newly-authored
  // failure-mode docs waited on boot-phase luck.
  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'solene_failure_modes_seed',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(5, 0, clock.nowMs()),
        run: () => runSeed('daily'),
      });
    })
    .catch((err) => {
      log(`[failure-modes] scheduler import failed: ${err}`, 'failure-modes');
    });
}

// ── Beatrice (CRO) — regulatory-news feed (daily 02:00 UTC) ─────────────────
// Pulls daily RSS from CFPB / FTC / state AGs (TX, CA). Each item is
// keyword-filtered against BEATRICE_RELEVANCE_KEYWORDS; matches persist
// to beatrice_reg_events. ON CONFLICT DO NOTHING on (source, source_url)
// means re-runs are idempotent. Beatrice triages within 72h per
// docs/legal/beatrice-regwatch-discipline.md.
//
// Scheduling: self-rescheduling, pinned to the 02:00 UTC wall clock via
// nextDailyUtcDelayMs. This job previously ticked hourly against a
// 02:00–02:05 window guard; a setInterval's phase is set by process
// start, so it ran only when the worker booted in minutes :00–:04 —
// it went dark for 16 days (last run 2026-11-23) while every deploy
// re-rolled the phase at ~8% odds. Do NOT reintroduce a window guard
// here (or widen one): phase luck is the defect, not the window width.
export function startBeatriceRegWatchJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering Beatrice regulatory-watch ingest (daily 02:00 UTC, self-rescheduling)',
    'beatrice-regwatch',
  );

  const runOnce = async (): Promise<number> => {
    const persisted = await withJobLock('beatrice_reg_watch', TTL_SECONDS, async () => {
      const { fetchRegSources } = await import(
        '../services/beatrice/regWatch'
      );
      const r = await fetchRegSources();
      const errCount = Object.keys(r.errorsBySource).length;
      log(
        `[beatrice-regwatch] daily run: sources=${r.sourcesScanned} fetched=${r.itemsFetched} matched=${r.itemsMatched} persisted=${r.itemsPersisted} dupes=${r.itemsSkippedDuplicate} errors=${errCount}`,
        'beatrice-regwatch',
      );
      return r.itemsPersisted;
    });
    return persisted ?? 0;
  };

  // Catch-up run 60s after boot (the failure-modes seed pattern below):
  // fetchRegSources is idempotent, so a boot run after an outage
  // backfills whatever the feeds still carry — RSS only serves recent
  // items, so anything that already rolled off the feeds is gone, but
  // nothing still listed is missed just because the daily slot hasn't
  // arrived yet. The job lock keeps it to one run across machines.
  setTimeout(() => {
    void runOnce().catch((err) => {
      log(`[beatrice-regwatch] boot catch-up run failed: ${err}`, 'beatrice-regwatch');
    });
  }, 60 * 1000);

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'beatrice_reg_watch',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(2, 0, clock.nowMs()),
        run: runOnce,
      });
    })
    .catch((err) => {
      log(`[beatrice-regwatch] scheduler import failed: ${err}`, 'beatrice-regwatch');
    });
}

// ── W5a trust jobs — owner opt-out deadlines, giving pledge, collateral ────
// watch (moved here 2026-12-17; the hourly tick in the deleted
// server/jobs/trustJobs.ts is gone). Same phase-miss class as the four jobs
// above, worse outcome: the three jobs shared ONE hourly trackInterval,
// each gated on getUTCHours() hitting its slot hour, and deploy-driven
// restarts on 2026-12-10/11/12 kept landing inside the 08:00 UTC hour —
// so owner_optout_deadlines, the CRITICAL statutory clock on owner
// deletion requests, wrote zero health rows of any status from
// 2026-12-09 08:54Z until its recovery on 2026-12-13. All three are now
// scheduleSelfRescheduling jobs pinned to their UTC wall-clock slots,
// keeping their registry names, cadences, withJobLock names/TTLs, bodies
// and log lines. The catch-up asymmetry below is deliberate and verified
// per body — do not harmonise it.

// ── Owner opt-out deadlines (daily 08:00 UTC, 60s boot catch-up) ──────────
// The statutory clock: runOwnerOptOutDeadlineCheck flips pending requests
// past their verification deadline to `expired` and raises deadline
// alerts. A boot at 08:07 would leave the pinned chain pointing at
// TOMORROW 08:00 (nextDailyUtcDelayMs rolls a fully-past slot a full day
// out) — the exact shape that went dark in December — so this starter
// carries the beatrice/failure-modes 60s-after-boot catch-up. It is safe
// here, verified in ownerOptOut.ts: the expiry flip is a conditional
// UPDATE (status = 'pending_verification' AND verificationExpiresAt <=
// now), so a second run matches nothing; and deadline alerts throttle on
// deadlineAlertedAt (not-overdue requests are skipped once alerted,
// overdue ones re-raise only when the last alert is ≥ 24h old, and every
// alerted request is stamped) — a catch-up run plus the scheduled run on
// the same day no-op the second time.
export function startOwnerOptOutDeadlinesJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering owner opt-out deadlines (daily 08:00 UTC, self-rescheduling, 60s boot catch-up)',
    'trust',
  );

  const runOnce = async (): Promise<number> => {
    const acted = await withJobLock('owner_optout_deadlines', TTL_SECONDS, async () => {
      const { runOwnerOptOutDeadlineCheck } = await import(
        '../services/trust/ownerOptOut'
      );
      const r = await runOwnerOptOutDeadlineCheck(clock.now());
      log(
        `[trust] owner opt-out deadlines: ${r.alerted} alerted, ${r.expired} expired unconfirmed`,
        'trust',
      );
      return r.alerted + r.expired;
    });
    return acted ?? 0;
  };

  // Catch-up run 60s after boot (the beatrice shape above): rescues a
  // boot that lands after today's 08:00 slot — a restart inside the
  // deadline hour is precisely the December failure. Idempotent per the
  // note above; the job lock keeps it to one run across machines.
  setTimeout(() => {
    void runOnce().catch((err) => {
      log(`[trust] owner opt-out deadline boot catch-up run failed: ${err}`, 'trust');
    });
  }, 60 * 1000);

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'owner_optout_deadlines',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(8, 0, clock.nowMs()),
        run: runOnce,
      });
    })
    .catch((err) => {
      log(`[trust] scheduler import failed: ${err}`, 'trust');
    });
}

// ── Giving pledge (monthly: day 2, 07:00 UTC — daily pin + date gate) ─────
// scheduleSelfRescheduling reschedules on a FIXED intervalMs, and month
// lengths vary, so a monthly pin cannot be expressed directly. Instead
// this is a DAILY 07:00 UTC chain whose run body checks the date
// OUTSIDE withJobLock and returns 0 on every day but the 2nd — the
// wall-clock pin cannot phase-miss the date gate the way the hourly tick
// missed the hour gate, job_health rows for giving_monthly are still
// written only on day 2 (the registry's MONTH cadence contract), and a
// restart after 07:00 on day 2 seeds the next run for day 3, so the body
// runs at most once a month. NO boot catch-up: computeGivingMonth is
// not double-run-proof — while the month's row is still
// `awaiting_founder`, a re-run updates the row and creates a SECOND
// founder Decisions card (verified in givingService.ts).
export function startGivingMonthlyJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering giving pledge (monthly day 2, 07:00 UTC daily pin, self-rescheduling)',
    'trust',
  );

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'giving_monthly',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(7, 0, clock.nowMs()),
        run: async () => {
          const now = clock.now();
          if (now.getUTCDate() !== 2) return 0;
          const pledged = await withJobLock('giving_monthly', TTL_SECONDS, async () => {
            const { computeGivingMonth } = await import(
              '../services/trust/givingService'
            );
            const r = await computeGivingMonth(now);
            log(
              `[trust] giving ${r.month}: ${r.payingMembers} paying members, $${(r.pledgeCents / 100).toFixed(2)} pledged (awaiting founder)`,
              'trust',
            );
            return r.payingMembers;
          });
          return pledged ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[trust] scheduler import failed: ${err}`, 'trust');
    });
}

// ── Collateral watch (daily 09:00 UTC) ────────────────────────────────────
// Pinned like the others. NO boot catch-up: the spec grants one only to
// owner_optout_deadlines (whose body is verified re-run-safe, above);
// collateral alert idempotency was not verified and a missed day is a
// delayed alert, not a missed statutory deadline.
export function startCollateralWatchJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 50 * 60;
  log(
    'Registering collateral watch (daily 09:00 UTC, self-rescheduling)',
    'trust',
  );

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'collateral_watch',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(9, 0, clock.nowMs()),
        run: async () => {
          const watched = await withJobLock('collateral_watch', TTL_SECONDS, async () => {
            const { runCollateralWatch } = await import(
              '../services/trust/collateralWatchService'
            );
            const r = await runCollateralWatch();
            log(
              `[trust] collateral watch: ${r.checked}/${r.parcels} parcels read, ${r.alerts} alerts, ${r.notWatched} not watched (no source)`,
              'trust',
            );
            return r.checked;
          });
          return watched ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[trust] scheduler import failed: ${err}`, 'trust');
    });
}

// ── Redemption deadline push (daily 18:15 UTC) ────────────────────────────
// The phone half of redemption_clock_refresh, at an hour people are awake.
// NO boot catch-up: nothing records that a push went out, so a second run on
// the same day would buzz the phone twice. Today still shows the alert.
export function startRedemptionPushJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log('Registering redemption deadline push (daily 18:15 UTC, self-rescheduling)', 'redemption-push');

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'redemption_push',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(18, 15, clock.nowMs()),
        run: async () => {
          const due = await withJobLock('redemption_push', TTL_SECONDS, async () => {
            const { runRedemptionPush } = await import('./redemptionPush');
            const r = await runRedemptionPush();
            log(`[redemption-push] due=${r.due} delivered=${r.delivered}`, 'redemption-push');
            return r.due;
          });
          return due ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[redemption-push] scheduler import failed: ${err}`, 'redemption-push');
    });
}

// ── Running costs against subscription income (daily 15:20 UTC) ───────────
// A US-morning hour, because it can email the founder. NO boot catch-up: the
// answer moves slowly, so a missed day costs nothing.
export function startRunningCostsCheckJob() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const TTL_SECONDS = 10 * 60;
  log('Registering running-costs check (daily 15:20 UTC, self-rescheduling)', 'running-costs');

  import('./scheduler')
    .then(({ scheduleSelfRescheduling, nextDailyUtcDelayMs }) => {
      scheduleSelfRescheduling({
        name: 'running_costs_check',
        intervalMs: ONE_DAY,
        initialDelayMs: nextDailyUtcDelayMs(15, 20, clock.nowMs()),
        run: async () => {
          const told = await withJobLock('running_costs_check', TTL_SECONDS, async () => {
            const { checkRunningCosts } = await import('../services/finance/costWarning');
            const outcome = await checkRunningCosts();
            log(`[running-costs] ${outcome}`, 'running-costs');
            return outcome === 'told' ? 1 : 0;
          });
          return told ?? 0;
        },
      });
    })
    .catch((err) => {
      log(`[running-costs] scheduler import failed: ${err}`, 'running-costs');
    });
}

// One call site for the three W5a starters: runScheduledJobs.ts is under
// a strictly-down linecount ratchet, and three separate call lines there
// would net +1 against its baseline even after the trustJobs import is
// deleted. A plural aggregator is the monolith's own convention
// (startStrategicProposalsJobs, startCountyCoverageJobs).
export function startTrustWallClockJobs() {
  startOwnerOptOutDeadlinesJob();
  startGivingMonthlyJob();
  startCollateralWatchJob();
  startRedemptionPushJob();
  startRunningCostsCheckJob();
}
