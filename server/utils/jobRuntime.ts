/**
 * Shared job-runtime primitives.
 *
 * Extracted from server/index.ts so both the customer-facing app process
 * (server/index.ts) AND the offload worker process (server/worker.ts) can
 * register scheduled background jobs. Production runs the app with
 * DISABLE_BACKGROUND_JOBS=1 — the ~70 start*Job calls would otherwise be
 * dark. By centralising instanceId / trackInterval / withJobLock / jobLog
 * here, the same helpers and lock semantics apply on either entrypoint.
 *
 * Module-scoped state (`instanceId`, `_jobLastSuccessLog`) is per-Node-
 * process; each Fly machine therefore gets its own UUID + its own
 * success-log sampling, which is correct — locking coordinates across
 * machines via the `job_locks` Postgres table, not via shared memory.
 */

import crypto from "crypto";
import { db, storage } from "../storage";
import { jobHealthLogs } from "@shared/schema";
import { logger } from "./logger";
import { clock } from "./clock";
import { isShuttingDown } from "./shutdown";
import { SUCCESS_LOG_SAMPLE_MS } from "../jobs/jobRegistry";

// One UUID per Node process. Used as the lock-holder identifier so
// `releaseJobLock` only releases a lock this process actually owns.
export const instanceId = crypto.randomUUID();

// ── Background interval tracking for graceful shutdown ──────────────────────
// All setInterval calls for background jobs MUST use trackInterval() so they
// are cleared during SIGTERM/SIGINT shutdown. Bare setInterval() leaks timers
// and prevents graceful shutdown from completing.
(globalThis as any).__bgIntervals = (globalThis as any).__bgIntervals || [];

export function trackInterval(
  fn: () => void,
  ms: number,
  opts?: { initialDelayMs?: number },
): ReturnType<typeof setInterval> {
  const bgIntervals = (globalThis as any).__bgIntervals as NodeJS.Timeout[];
  const handle = setInterval(fn, ms);
  bgIntervals.push(handle);
  // MON-DEF-1 follow-up (2026-12-02): opt-in early first tick, mirroring
  // scheduleSelfRescheduling's initialDelayMs. A plain setInterval first
  // fires a FULL interval after process start, so a deploy cluster can
  // starve a job of runs entirely — on 2026-12-01 five staging deploys in
  // 2h22m meant no worker generation survived the hour to its first tick
  // and three hourly jobs ran zero times in 4h35m. The boot handle is
  // tracked in __bgIntervals like every other handle, so shutdown clears
  // it too (clearInterval cancels a pending timeout handle in Node).
  // Opt-in only: a blanket boot tick across ~100 registrations would
  // herd the worker at startup. Enabled at the diagnosed hourly sites in
  // runScheduledJobs.ts (autonomous_deal_machine, onboarding_sweeper,
  // resume_expired_pauses).
  const initialDelayMs = opts?.initialDelayMs;
  if (initialDelayMs !== undefined && initialDelayMs >= 0 && initialDelayMs < ms) {
    bgIntervals.push(setTimeout(fn, initialDelayMs));
  }
  return handle;
}

// Track last success log time per job to implement the success-log
// sampling window. The window value is SUCCESS_LOG_SAMPLE_MS, owned by
// jobRegistry.ts: the job deadman derives its thresholds from that same
// constant, because a healthy job's liveness-ROW cadence is bounded by
// this window, not by its tick interval (MON-DEF-1).
const _jobLastSuccessLog: Record<string, number> = {};

/**
 * Re-extend a held lease while its job body runs.
 *
 * The scheduler's own lease-row path learned this (scheduler.ts: HEARTBEAT_MS
 * at 3x the TTL expiry rate) when job bodies moved out of transactions. This
 * mechanism — the one job bodies take out for THEMSELVES, across 185 call
 * sites — did not. A body that outlives its TTL simply loses the lock, and the
 * next machine's tick acquires it and starts the same job concurrently: two
 * dunning runs, two nudge sends, two ETL writes.
 *
 * Most TTLs here are generous (60 * 60 is the commonest by far), so this was
 * never the everyday failure — but "the job finished inside an hour every time
 * so far" is a hope, not a lock, and the TTLs that are seconds-scale have no
 * margin at all.
 *
 * acquireJobLock already re-extends rather than refusing when the caller is
 * the current holder (its WHERE matches `lockedBy = instanceId`), so the
 * heartbeat is the same call on a timer. It is unref'd: a heartbeat must never
 * be the reason a process stays alive.
 */
function startLeaseHeartbeat(jobName: string, ttlSeconds: number): () => void {
  // A third of the TTL, floored so a very short lease still gets several
  // extensions and ceilinged so an all-day lease is not pinged pointlessly.
  const periodMs = Math.min(Math.max((ttlSeconds * 1000) / 3, 5_000), 15 * 60_000);
  const timer = setInterval(() => {
    void storage
      .acquireJobLock(jobName, instanceId, ttlSeconds)
      .then((held) => {
        if (!held) {
          // Losing a lease mid-run is worth knowing about: it means the body
          // overran its TTL far enough that another machine took it, and the
          // two are now running concurrently.
          logger.warn("[jobRuntime] lease lost while job was still running", {
            metadata: { jobName, ttlSeconds },
          });
        }
      })
      .catch(() => {
        /* transient db error — the next beat retries, the TTL is the backstop */
      });
  }, periodMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** How many bodies of each locked job are running here, for shutdown to wait for. */
const lockedJobsRunning = new Map<string, number>();

export function getRunningLockedJobs(): string[] {
  return Array.from(lockedJobsRunning.keys());
}

export async function withJobLock<T>(
  jobName: string,
  ttlSeconds: number,
  fn: () => Promise<T>
): Promise<T | null> {
  // A tick that fires while the process is stopping would be cut off half-way.
  if (isShuttingDown()) return null;
  const acquired = await storage.acquireJobLock(jobName, instanceId, ttlSeconds);
  if (!acquired) {
    jobLog(`Lock not acquired, skipping execution`, jobName);
    // Log skipped_lock (fire-and-forget, non-blocking)
    db.insert(jobHealthLogs).values({
      jobName,
      runStartedAt: clock.now(),
      runCompletedAt: clock.now(),
      durationMs: 0,
      status: "skipped_lock",
    }).catch(() => {/* best effort */});
    return null;
  }
  const startedAt = clock.now();
  const stopHeartbeat = startLeaseHeartbeat(jobName, ttlSeconds);
  lockedJobsRunning.set(jobName, (lockedJobsRunning.get(jobName) ?? 0) + 1);
  try {
    const result = await fn();
    const durationMs = clock.nowMs() - startedAt.getTime();
    // Sample: only log success once per SUCCESS_LOG_SAMPLE_MS per job
    const now = clock.nowMs();
    const lastLog = _jobLastSuccessLog[jobName] ?? 0;
    if (now - lastLog > SUCCESS_LOG_SAMPLE_MS) {
      _jobLastSuccessLog[jobName] = now;
      db.insert(jobHealthLogs).values({
        jobName,
        runStartedAt: startedAt,
        runCompletedAt: clock.now(),
        durationMs,
        status: "success",
      }).catch(() => {/* best effort */});
    }
    return result;
  } catch (err: any) {
    const durationMs = clock.nowMs() - startedAt.getTime();
    // Always log failures
    db.insert(jobHealthLogs).values({
      jobName,
      runStartedAt: startedAt,
      runCompletedAt: clock.now(),
      durationMs,
      status: "failed",
      errorMessage: err?.message ?? String(err),
    }).catch(() => {/* best effort */});
    // Phase B: Publish job failure to event mesh for real-time alerts
    import("../services/eventMeshPublisher").then(({ eventMeshPublisher }) => {
      eventMeshPublisher.jobFailed(jobName, err?.message ?? String(err), { durationMs }).catch(() => {});
    }).catch(() => {});
    throw err;
  } finally {
    stopHeartbeat();
    try {
      await storage.releaseJobLock(jobName, instanceId);
    } finally {
      const left = (lockedJobsRunning.get(jobName) ?? 1) - 1;
      if (left > 0) lockedJobsRunning.set(jobName, left);
      else lockedJobsRunning.delete(jobName);
    }
  }
}

/**
 * Timestamped logger matching the local `log()` in server/index.ts.
 * Used inside runScheduledJobs (extracted from index.ts) so the line
 * format stays identical to pre-extraction production logs.
 */
export function jobLog(message: string, source = "express"): void {
  const formattedTime = clock.now().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  logger.info(`${formattedTime} [${source}] ${message}`);
}
