/**
 * Solene (COO) scheduled jobs — the self-audit, morning pulse, continuous
 * tick, loop-stall watchdog, agent-claims expiry, weekly retro, monthly team
 * member review, quarterly arc review and team-system audit.
 *
 * Moved VERBATIM out of runScheduledJobs.ts (S3 decomposition, 2026-12-06):
 * bodies, intervals, lock names, TTLs and log lines unchanged. The scheduler
 * imports and calls each start function exactly where it did before;
 * tests/unit/monolithSplitPreservesPopulation.test.ts pins that every
 * registration here is still reached from runScheduledJobs(). The team-state
 * regenerator stays in the scheduler.
 */
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { clock } from "../utils/clock";

/**
 * Solene (COO) — self-audit cron.
 *
 * Two cadences honoured by one tick function:
 *  - per-session sweep: every 60 minutes. Honest constraint — Solene can't
 *    detect session boundaries from server-side, so a 60-min poll is the
 *    best proxy for "end of session" granularity.
 *  - per-week sweep: Sunday 23:00 UTC. Captures the broader pattern after
 *    a full week of decisions.
 *
 * Both wrapped in withJobLock so concurrent worker + app processes don't
 * double-fire. Detection only — drift signals fire via logger.error +
 * Sentry; remediation is downstream.
 */
export function startSoleneAuditJob() {
  const FIVE_MINUTES = 5 * 60 * 1000;
  log(
    'Registering Solene self-audit job (per-session every 60m, per-week Sun 23:00 UTC)',
    'solene-audit',
  );

  trackInterval(() => {
    const now = clock.now();
    // Per-week sweep: Sunday (day=0) at 23:00 UTC, within a 5-min window.
    if (now.getUTCDay() === 0 && now.getUTCHours() === 23 && now.getUTCMinutes() < 5) {
      void withJobLock('solene_audit_per_week', 60 * 60, async () => {
        const { runSoleneAudit } = await import('../services/solene/selfAudit');
        const r = await runSoleneAudit({ scope: 'per-week' });
        log(
          `[solene-audit] per-week: examined=${r.decisionsExamined} findings=${r.findingCount} drift=${r.driftSignalEmitted}`,
          'solene-audit',
        );
      }).catch((err) => {
        log(`[solene-audit] per-week lock error: ${err}`, 'solene-audit');
      });
    }
    // Per-session sweep: every 60 minutes, on the hour (within the 5m poll window).
    if (now.getUTCMinutes() < 5) {
      void withJobLock('solene_audit_per_session', 55 * 60, async () => {
        const { runSoleneAudit } = await import('../services/solene/selfAudit');
        const r = await runSoleneAudit({ scope: 'per-session' });
        if (r.findingCount > 0 || r.driftSignalEmitted) {
          log(
            `[solene-audit] per-session: examined=${r.decisionsExamined} findings=${r.findingCount} drift=${r.driftSignalEmitted}`,
            'solene-audit',
          );
        }
      }).catch((err) => {
        log(`[solene-audit] per-session lock error: ${err}`, 'solene-audit');
      });
    }
  }, FIVE_MINUTES);
}

/**
 * Solene (Phase 7 — continuous loop) — daily morning pulse.
 *
 * Fires at 12:00 UTC (7am ET) once per day. composeMorningPulse() walks
 * live data (capital tracker / agent identity / founder collab /
 * dispatch queue / onboarding funnel / Beatrice findings) and persists
 * a MorningPulseSnapshot to solene_morning_pulse so the Today page
 * reads the freshest data instantly. Phase 0 cost-aware: runs on the
 * existing worker process, not a dedicated machine.
 */
export function startSoleneMorningPulseJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  log(
    'Registering Solene morning pulse (daily 12:00 UTC = 7am ET)',
    'solene-pulse',
  );
  // Fire-window check: the previous `getUTCHours()===12 && getUTCMinutes()<5`
  // guard depended on the interval landing inside the 12:00–12:04 UTC window
  // — but trackInterval is anchored to boot time, so a machine that booted
  // at 14:13 UTC fires every subsequent tick at :13 and never inside the
  // window. Surfaced by the 2026-06-05 audit (only 3 morning_pulse rows
  // existed; the 30-min tick was the only thing keeping the table alive).
  //
  // New rule: every hour, if it's at least 12:00 UTC AND no pulse has been
  // persisted yet for today (UTC date), fire. withJobLock idempotently
  // handles concurrent ticks.
  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() < 12) return;
    void withJobLock('solene_morning_pulse', 30 * 60, async () => {
      const { composeMorningPulse, persistMorningPulse, getLatestMorningPulse } =
        await import('../services/solene/continuousLoop');
      const latest = await getLatestMorningPulse();
      if (latest) {
        const latestDay = latest.generatedAt.toISOString().slice(0, 10);
        const today = now.toISOString().slice(0, 10);
        if (latestDay === today) return; // already wrote today's row
      }
      const snap = await composeMorningPulse();
      const persisted = await persistMorningPulse(snap);
      log(
        `[solene-pulse] generated id=${persisted.pulseId} oneLine="${snap.oneLine}"`,
        'solene-pulse',
      );
    }).catch((err) =>
      log(`[solene-pulse] failed: ${err}`, 'solene-pulse'),
    );
  }, ONE_HOUR);
}

/**
 * Solene (Phase 7 — continuous loop) — between-session tick.
 *
 * Fires every 30 minutes from the worker. runContinuousTick() scans
 * open founder asks + recent dispatch terminal states + the code-review
 * queue, refreshes the morning pulse if older than 6h, and surfaces
 * counters for cron observability. Enqueue logic for remediation
 * dispatches stays inside the dedicated queue services so we don't
 * double-fire alongside their own guardrails.
 */
export function startSoleneContinuousTickJob() {
  const THIRTY_MINUTES = 30 * 60 * 1000;
  const TTL_SECONDS = 25 * 60;
  log(
    'Registering Solene continuous tick (every 30 minutes)',
    'solene-continuous',
  );
  // First run 120s after boot so other services initialise first.
  setTimeout(() => {
    void withJobLock('solene_continuous_tick', TTL_SECONDS, async () => {
      const { runContinuousTick } = await import(
        '../services/solene/continuousLoop'
      );
      const r = await runContinuousTick();
      log(
        `[solene-continuous] tick: signals=${r.signalsScanned} dispatches=${r.dispatchesQueued} asks=${r.asksFiredToFounder} errors=${r.errors}`,
        'solene-continuous',
      );
    }).catch((err) =>
      log(`[solene-continuous] tick failed: ${err}`, 'solene-continuous'),
    );
  }, 120 * 1000);
  trackInterval(() => {
    void withJobLock('solene_continuous_tick', TTL_SECONDS, async () => {
      const { runContinuousTick } = await import(
        '../services/solene/continuousLoop'
      );
      const r = await runContinuousTick();
      if (
        r.signalsScanned > 0 ||
        r.dispatchesQueued > 0 ||
        r.asksFiredToFounder > 0 ||
        r.errors > 0
      ) {
        log(
          `[solene-continuous] tick: signals=${r.signalsScanned} dispatches=${r.dispatchesQueued} asks=${r.asksFiredToFounder} errors=${r.errors}`,
          'solene-continuous',
        );
      }
    }).catch((err) =>
      log(`[solene-continuous] tick failed: ${err}`, 'solene-continuous'),
    );
  }, THIRTY_MINUTES);
}

/**
 * Founder Autopilot — loop-stall watchdog.
 *
 * The autopilot's one un-silenceable failure is going dark. This independent
 * observer reads the loop's heartbeat (latest morning pulse) + the dispatch
 * queue and pages the founder if the loop has STALLED. It runs on its own
 * interval (offset from the tick) so a wedged tick can't suppress its own
 * alarm. Paging is debounced to once per 6h so a persistent stall doesn't spam.
 */
let lastStallPageAt = 0;
export function startSoleneLoopWatchdogJob() {
  const THIRTY_MINUTES = 30 * 60 * 1000;
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  const TTL_SECONDS = 5 * 60;
  log('Registering Solene loop-stall watchdog (every 30 minutes)', 'solene-watchdog');
  const runOnce = async () => {
    await withJobLock('solene_loop_watchdog', TTL_SECONDS, async () => {
      const { observeLoopHealth } = await import('../services/autopilot/loopStall');
      const v = await observeLoopHealth();
      if (v.severity !== 'healthy') {
        log(`[solene-watchdog] ${v.summary}`, 'solene-watchdog');
      }
      if (v.shouldPageFounder && clock.nowMs() - lastStallPageAt > SIX_HOURS) {
        lastStallPageAt = clock.nowMs();
        const { sendSolenePage } = await import('../services/solene/pagerService');
        await sendSolenePage({
          severity: 'critical',
          subject: 'Autopilot loop has stalled',
          body: v.summary,
        });
        log('[solene-watchdog] paged founder: loop stalled', 'solene-watchdog');
      }
    }).catch((err) =>
      log(`[solene-watchdog] failed: ${err}`, 'solene-watchdog'),
    );
  };
  // First run 180s after boot (after the tick's first run at 120s) so a fresh
  // pulse exists before we judge liveness.
  setTimeout(() => void runOnce(), 180 * 1000);
  trackInterval(() => void runOnce(), THIRTY_MINUTES);
}

/**
 * Solene (Layer 1 cap #2) — agent-claims expiry sweep.
 *
 * Walks active rows in solene_agent_claims whose claimed_at + ttl_minutes
 * is in the past and flips them to status='expired'. Without this, a crashed
 * dispatch or a forgotten releaseClaim() would leave a stale row blocking
 * future commits forever.
 *
 * Tiny job — runs every 5 minutes; ttl-lock slightly less than interval.
 */
export function startAgentClaimsExpiryJob() {
  const FIVE_MINUTES = 5 * 60 * 1000;
  const TTL_SECONDS = 4 * 60 + 30;
  log(
    'Registering Solene agent-claims expiry job (every 5 minutes)',
    'agent-claims',
  );

  // Initial run 60s after startup so leftover rows from a crashed worker
  // clear quickly.
  setTimeout(() => {
    withJobLock('solene_agent_claims_expiry', TTL_SECONDS, async () => {
      const { expireStaleClaims } = await import('../services/solene/agentClaims');
      const n = await expireStaleClaims();
      if (n > 0) {
        log(`[agent-claims] expired ${n} stale claim(s) on startup`, 'agent-claims');
      }
    }).catch((err) => {
      log(`[agent-claims] initial expiry run failed: ${err}`, 'agent-claims');
    });
  }, 60 * 1000);

  trackInterval(() => {
    withJobLock('solene_agent_claims_expiry', TTL_SECONDS, async () => {
      const { expireStaleClaims } = await import('../services/solene/agentClaims');
      const n = await expireStaleClaims();
      if (n > 0) {
        log(`[agent-claims] expired ${n} stale claim(s)`, 'agent-claims');
      }
    }).catch((err) => {
      log(`[agent-claims] expiry run failed: ${err}`, 'agent-claims');
    });
  }, FIVE_MINUTES);
}

/**
 * Solene (COO) — weekly retrospective generator.
 *
 * Runs scripts/generate-weekly-retro.mjs every Sunday at 23:00 UTC so a
 * fresh `docs/company/retros/<YYYY-Www>.md` skeleton lands at week-end
 * with auto-pulled sections (commits + audit findings + capital + dispatch
 * counts) already populated. Solene then hand-edits the manual sections
 * (surprises / patterns / founder-visible summary) during her end-of-week
 * digest pass.
 *
 * The 5-minute poll window covers the exact Sunday-23:00-UTC trigger; a
 * single per-week run is enforced by withJobLock + the script's
 * file-exists idempotency.
 */
async function processSoleneWeeklyRetro(): Promise<void> {
  const { spawn } = await import("node:child_process");
  const path = await import("node:path");
  const scriptPath = path.resolve(process.cwd(), "scripts/generate-weekly-retro.mjs");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => rejectPromise(err));
    child.on("exit", (code) => {
      if (code === 0) return resolvePromise();
      rejectPromise(
        new Error(`generate-weekly-retro exit ${code}: ${stderr.slice(0, 500)}`),
      );
    });
  });
}

export function startSoleneWeeklyRetroJob() {
  log(
    'Registering Solene weekly retro generator (Sundays 23:00 UTC)',
    'solene-retro',
  );

  const FIVE_MINUTES = 5 * 60 * 1000;
  trackInterval(() => {
    const now = clock.now();
    // Sunday = 0, hour 23, within a 5-minute window so cron drift can't miss it.
    if (now.getUTCDay() === 0 && now.getUTCHours() === 23 && now.getUTCMinutes() < 5) {
      withJobLock('solene_weekly_retro', 60 * 60, processSoleneWeeklyRetro).catch((err) => {
        log(`[solene-retro] weekly run failed: ${err}`, 'solene-retro');
      });
    }
  }, FIVE_MINUTES);
}

/**
 * Solene (COO) — monthly team-member review generator.
 *
 * Cadence: 1st of every month at 09:00 UTC, within a 5-minute window.
 * Rotation by month % 4 (Iris → Soren → Beatrice → Krieger) is computed
 * inside the script. Auto-pulled top, Solene-filled bottom.
 *
 * Script idempotent: re-running same (month, member) is no-op unless
 * --force.
 */
async function processMonthlyTeamMemberReview(): Promise<void> {
  const { spawn } = await import("node:child_process");
  const path = await import("node:path");
  const scriptPath = path.resolve(
    process.cwd(),
    "scripts/generate-team-member-review.mjs",
  );
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => rejectPromise(err));
    child.on("exit", (code) => {
      if (code === 0) return resolvePromise();
      rejectPromise(
        new Error(
          `generate-team-member-review exit ${code}: ${stderr.slice(0, 500)}`,
        ),
      );
    });
  });
}

export function startMonthlyTeamMemberReviewJob() {
  log(
    'Registering Solene monthly team-member review (1st of month, 09:00 UTC)',
    'solene-team-review',
  );

  const FIVE_MINUTES = 5 * 60 * 1000;
  trackInterval(() => {
    const now = clock.now();
    // 1st of month, 09:00 UTC, ±5 minutes
    if (
      now.getUTCDate() === 1 &&
      now.getUTCHours() === 9 &&
      now.getUTCMinutes() < 5
    ) {
      withJobLock(
        'solene_monthly_team_member_review',
        60 * 60,
        processMonthlyTeamMemberReview,
      ).catch((err) => {
        log(`[solene-team-review] monthly run failed: ${err}`, 'solene-team-review');
      });
    }
  }, FIVE_MINUTES);
}

/**
 * Solene (COO) — quarterly arc-review generator.
 *
 * Cadence: 1st of Jan/Apr/Jul/Oct at 09:00 UTC, within a 5-minute window.
 * Script picks the just-ended quarter via "yesterday's date" so the
 * 1st-of-month run lands in the prior quarter. Auto-pulled top,
 * Solene-filled bottom.
 */
async function processQuarterlySoleneArcReview(): Promise<void> {
  const { spawn } = await import("node:child_process");
  const path = await import("node:path");
  const scriptPath = path.resolve(
    process.cwd(),
    "scripts/generate-solene-arc-review.mjs",
  );
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => rejectPromise(err));
    child.on("exit", (code) => {
      if (code === 0) return resolvePromise();
      rejectPromise(
        new Error(
          `generate-solene-arc-review exit ${code}: ${stderr.slice(0, 500)}`,
        ),
      );
    });
  });
}

/**
 * Solene v3 — TEAM-SYSTEM audit cron.
 *
 * Two cadences honoured by one tick function:
 *  - continuous: every 60 minutes. Runs scanners 1/2/3/5/6 (cross-team
 *    handoff, coordination, anti-fragmentation, synergy, elite-bar
 *    trajectory). Cheap, mostly git + filesystem.
 *  - weekly: Sunday 04:00 UTC. Runs the outside-in benchmark scanner
 *    (RSS feed pull + keyword surfacing). Quarterly cadence per the
 *    directive's "honest constraint" caveat is achieved by gating the
 *    weekly run on the benchmark-feed-source returning items — when the
 *    feed accessor returns [], the scan is a no-op.
 *
 * Both wrapped in withJobLock so concurrent worker + app processes
 * don't double-fire. Detection only — drift signals fire via
 * logger.error + (when configured) Sentry tag team_system_audit_drift.
 * Remediation is downstream via Solene's morning brief + retros.
 */
export function startTeamSystemAuditJob() {
  const FIVE_MINUTES = 5 * 60 * 1000;
  log(
    'Registering Solene team-system audit (continuous every 60m, weekly Sun 04:00 UTC)',
    'team-system-audit',
  );

  trackInterval(() => {
    const now = clock.now();
    // Weekly outside-in benchmark sweep: Sunday (day=0) at 04:00 UTC, within a 5-min window.
    if (
      now.getUTCDay() === 0 &&
      now.getUTCHours() === 4 &&
      now.getUTCMinutes() < 5
    ) {
      void withJobLock('team_system_audit_weekly', 30 * 60, async () => {
        const { runTeamSystemAudit } = await import(
          '../services/team-system-audit'
        );
        const r = await runTeamSystemAudit({ scope: 'weekly' });
        log(
          `[team-system-audit] weekly: dims=${r.dimensionsScanned.length} findings=${r.findingCount} drift=${r.driftSignalEmitted}`,
          'team-system-audit',
        );
      }).catch((err) => {
        log(`[team-system-audit] weekly lock error: ${err}`, 'team-system-audit');
      });
    }
    // Continuous sweep: every 60 minutes, on the hour (within the 5m poll window).
    if (now.getUTCMinutes() < 5) {
      void withJobLock('team_system_audit_continuous', 55 * 60, async () => {
        const { runTeamSystemAudit } = await import(
          '../services/team-system-audit'
        );
        const r = await runTeamSystemAudit({ scope: 'continuous' });
        if (r.findingCount > 0 || r.driftSignalEmitted) {
          log(
            `[team-system-audit] continuous: dims=${r.dimensionsScanned.length} findings=${r.findingCount} drift=${r.driftSignalEmitted}`,
            'team-system-audit',
          );
        }
      }).catch((err) => {
        log(`[team-system-audit] continuous lock error: ${err}`, 'team-system-audit');
      });
    }
  }, FIVE_MINUTES);
}

export function startQuarterlySoleneArcReviewJob() {
  log(
    'Registering Solene quarterly arc review (1st of Jan/Apr/Jul/Oct, 09:00 UTC)',
    'solene-arc-review',
  );

  const FIVE_MINUTES = 5 * 60 * 1000;
  // Months are 0-indexed: 0=Jan, 3=Apr, 6=Jul, 9=Oct.
  const QUARTER_START_MONTHS = new Set([0, 3, 6, 9]);
  trackInterval(() => {
    const now = clock.now();
    if (
      now.getUTCDate() === 1 &&
      QUARTER_START_MONTHS.has(now.getUTCMonth()) &&
      now.getUTCHours() === 9 &&
      now.getUTCMinutes() < 5
    ) {
      withJobLock(
        'solene_quarterly_arc_review',
        60 * 60,
        processQuarterlySoleneArcReview,
      ).catch((err) => {
        log(`[solene-arc-review] quarterly run failed: ${err}`, 'solene-arc-review');
      });
    }
  }, FIVE_MINUTES);
}
