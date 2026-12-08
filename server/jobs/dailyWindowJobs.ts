/**
 * Daily window jobs (S3-style decomposition: carved out of
 * runScheduledJobs.ts 2026-11-30 with the window-gate cure, PR #910 fix
 * round — the monolith's strictly-down linecount ratchet does not admit
 * the cure's net-new lines, so the three jobs moved here verbatim; their
 * bodies, TTLs, lock names and failure log lines are unchanged).
 *
 * These are the three daily jobs gated by dailyWindowGate.ts: on every
 * hourly tick, at or after the window hour, each fires unless a
 * status='success' job_health_logs row already started today (UTC).
 * runScheduledJobs.ts still owns the boot sequence and calls the three
 * start functions from here.
 */
import { db } from "../storage";
import { sql } from "drizzle-orm";
import { jobHealthLogs } from "@shared/schema";
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { clock } from "../utils/clock";
import {
  dailyWindowShouldFire,
  coerceDailyWindowSuccessAt,
} from "./dailyWindowGate";

// ── External-watch: Anthropic API changelog (daily 03:00 UTC) ───────────────
// Layer 1 cap #4 (#17 in 32-cap map). Pulls Anthropic's public release-notes
// feed, keyword-matches against ANTHROPIC_RELEVANCE_KEYWORDS, persists hits
// to external_watch_events. Iris owns the 48h ack SLA per
// docs/internal/anthropic-watch-discipline.md.
// ── Daily window-job gate ───────────────────────────────────────────────────
// Latest successful run start for a daily window job, from job_health_logs
// (the same table the deadman reads). Feeds dailyWindowShouldFire — see
// dailyWindowGate.ts for the defect story and the rule.
export async function lastDailyWindowSuccessAt(
  jobName: string,
): Promise<Date | null> {
  const [row] = await db
    .select({
      // The sql<Date | string | null> type is deliberate: the sql template
      // bypasses runStartedAt's column Date parser, so at runtime pg
      // returns the max() as a STRING ("2026-11-27 00:26:37.353"), not a
      // Date. Declaring only Date here is the lie that hid the 2026-12-01
      // no-fire defect — see dailyWindowGate.ts. The coercion below (and
      // the gate's own) turns either runtime shape into a real Date.
      lastSuccess: sql<Date | string | null>`max(${jobHealthLogs.runStartedAt})`,
    })
    .from(jobHealthLogs)
    .where(
      sql`${jobHealthLogs.jobName} = ${jobName} AND ${jobHealthLogs.status} = 'success'`,
    );
  return coerceDailyWindowSuccessAt(row?.lastSuccess);
}

export function startAnthropicWatchJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering Anthropic API changelog watch (daily 03:00 UTC)',
    'anthropic-watch',
  );

  // Window-gate cure (2026-11-30): the previous `hours===3 && minutes<5`
  // guard depended on the boot-anchored hourly tick landing inside a
  // 5-minute window — see dailyWindowGate.ts. Now: fire on the first tick
  // at/after 03:00 UTC that finds no successful run yet today.
  trackInterval(() => {
    const now = clock.now();
    void (async () => {
      const lastSuccessAt = await lastDailyWindowSuccessAt('anthropic_watch');
      if (!dailyWindowShouldFire(now, 3, lastSuccessAt)) return;
      await withJobLock('anthropic_watch', TTL_SECONDS, async () => {
        const { fetchAnthropicChangelog } = await import(
          '../services/external-watch/anthropicWatch'
        );
        const r = await fetchAnthropicChangelog();
        log(
          `[anthropic-watch] daily run: fetched=${r.itemsFetched} matched=${r.itemsMatched} persisted=${r.itemsPersisted} dupes=${r.itemsSkippedDuplicate}${r.fetchError ? ` err=${r.fetchError}` : ''}`,
          'anthropic-watch',
        );
      });
    })().catch((err) => {
      log(`[anthropic-watch] daily run failed: ${err}`, 'anthropic-watch');
    });
  }, ONE_HOUR);
}

// ── External-watch: npm vulnerability feed (daily 04:00 UTC) ────────────────
// Layer 1 cap #4 (#17 in 32-cap map). Runs `npm audit --json
// --audit-level=high` and persists each vulnerability as an
// external_watch_events row. Iris owns: 7d ack for high, 24h for critical
// per docs/internal/npm-watch-discipline.md. Critical vulns auto-page
// Solene's channel as severity=urgent.
export function startDailyAiCostGuardJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering daily AI cost guard (00:00 UTC) — sums last-24h spend, emails over $5',
    'ai-cost-guard',
  );
  // Window-gate cure (2026-11-30): the previous `hours===0 && minutes<30`
  // guard depended on the boot-anchored hourly tick landing inside the
  // window — the 2026-11-27→29 deploy restarts rolled the phase out and
  // this job silently never ran for three days (deadman page
  // 2026-11-30T00:27Z). See dailyWindowGate.ts. Window hour 0: fire on
  // the first tick of the day that finds no successful run yet today.
  trackInterval(() => {
    const now = clock.now();
    void (async () => {
      const lastSuccessAt = await lastDailyWindowSuccessAt(
        'daily_ai_cost_guard',
      );
      if (!dailyWindowShouldFire(now, 0, lastSuccessAt)) return;
      await withJobLock('daily_ai_cost_guard', TTL_SECONDS, async () => {
        const { runDailyAiCostGuard } = await import(
          '../services/dailyAiCostGuard'
        );
        await runDailyAiCostGuard();
      });
    })().catch((err) => {
      log(`[ai-cost-guard] daily run failed: ${err}`, 'ai-cost-guard');
    });
  }, ONE_HOUR);
}

export function startNpmWatchJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 30 * 60;
  log(
    'Registering npm vulnerability watch (daily 04:00 UTC)',
    'npm-watch',
  );

  // Window-gate cure (2026-11-30): the previous `hours===4 && minutes<5`
  // guard depended on the boot-anchored hourly tick landing inside a
  // 5-minute window — see dailyWindowGate.ts. Now: fire on the first tick
  // at/after 04:00 UTC that finds no successful run yet today.
  trackInterval(() => {
    const now = clock.now();
    void (async () => {
      const lastSuccessAt = await lastDailyWindowSuccessAt('npm_watch');
      if (!dailyWindowShouldFire(now, 4, lastSuccessAt)) return;
      await withJobLock('npm_watch', TTL_SECONDS, async () => {
        const { fetchNpmVulnerabilities } = await import(
          '../services/external-watch/npmWatch'
        );
        const r = await fetchNpmVulnerabilities();
        log(
          `[npm-watch] daily run: scanned=${r.advisoriesScanned} matched=${r.advisoriesMatched} persisted=${r.advisoriesPersisted} dupes=${r.advisoriesSkippedDuplicate}${r.auditError ? ` err=${r.auditError}` : ''}`,
          'npm-watch',
        );
        // Step-away gap #4 — the immune-response wire. The watch above only
        // RECORDS advisories; this runs the plan→act chain (gated repair plan,
        // self-patch PR when earned + enabled, deduped founder ask for the
        // witnessed class, honesty-ledger report row). Never throws.
        const { runImmuneResponse } = await import(
          '../services/autopilot/immuneResponse'
        );
        const immune = await runImmuneResponse();
        log(
          `[npm-watch] immune response: ${immune.line} selfPatch=${immune.selfPatch.ran ? immune.selfPatch.prUrl ?? 'PR' : immune.selfPatch.reason} ask=${immune.askCreated}`,
          'npm-watch',
        );
      });
    })().catch((err) => {
      log(`[npm-watch] daily run failed: ${err}`, 'npm-watch');
    });
  }, ONE_HOUR);
}
