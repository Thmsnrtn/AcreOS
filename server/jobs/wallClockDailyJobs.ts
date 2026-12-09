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
