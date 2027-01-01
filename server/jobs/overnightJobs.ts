/**
 * The autonomous deal machine, wired to the scheduler that actually runs in
 * production (2026-12-07, founder decision: "wire them up").
 *
 * In production the `worker` process group (fly.toml → server/worker.ts) boots
 * runScheduledJobs(); nothing ever booted the engine's own BullMQ worker
 * (`autonomousDealMachineJob`), while the scheduler's hourly deal-machine tick
 * carried a comment saying it scored deals and ran follow-ups — it sent the
 * 13 UTC briefings and nothing else. The BullMQ copy is deleted; this starter
 * is called from runScheduledJobs() and runs the real engine:
 *
 *   autonomous deal machine  once per UTC day, from 01:00;
 *                            morning briefings from 13 UTC, caught up until
 *                            16: each account gets one a day, because the send
 *                            itself refuses a second under the day's key
 *
 * "Once per day" is decided by the run's own `background_jobs` row
 * (`isDailyRunDue`), not by catching an exact hour: a process that restarts
 * mid-hour does not run the engine twice, and a process that was down at
 * 01:00 still runs it at its next tick. The job lock (`withJobLock`) stops two
 * processes running it at once.
 *
 * overnightJobsWired.test.ts pins that runScheduledJobs() reaches the starter
 * and that the tick reaches the engine.
 */
import { and, eq, gte } from "drizzle-orm";
import { backgroundJobs } from "@shared/schema";
import { db } from "../db";
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { clock } from "../utils/clock";

const DEAL_MACHINE_RUN_TYPE = "autonomous_deal_machine";
/** The deal machine runs from this UTC hour. */
const DEAL_MACHINE_FROM_HOUR_UTC = 1;
/** The morning email goes out from 13:00 UTC (7 AM CT), and is caught up until 16:00. */
const MORNING_BRIEFING_FROM_HOUR_UTC = 13;
const MORNING_BRIEFING_UNTIL_HOUR_UTC = 16;

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Whether a once-a-day engine is due: it is at or past `fromHourUtc` today
 * and no `background_jobs` row of `type` has been started today (UTC). A
 * failed run's row counts as today's run — a failure is logged and retried
 * tomorrow, never in a loop.
 */
async function isDailyRunDue(type: string, fromHourUtc: number, now: Date = clock.now()): Promise<boolean> {
  if (now.getUTCHours() < fromHourUtc) return false;
  const [ranToday] = await db
    .select({ id: backgroundJobs.id })
    .from(backgroundJobs)
    .where(and(eq(backgroundJobs.type, type), gte(backgroundJobs.scheduledFor, startOfUtcDay(now))))
    .limit(1);
  return !ranToday;
}

/**
 * One deal-machine tick: the nightly run when due, the briefings in the morning.
 *
 * A failure THROWS, so withJobLock records it in job_health_logs and the
 * "Deal autopilot" row in job health (routes-job-health.ts) goes red. The old
 * tick caught and logged everything, so a run that failed every night still
 * read as healthy. Per-org failures do not throw — they are isolated inside
 * the run and counted in its row (`orgsFailed`).
 */
async function autonomousDealMachineTick(): Promise<void> {
  const { runAutonomousDealMachineOnce, sendEnhancedMorningBriefings } = await import("./autonomousDealMachine");
  if (await isDailyRunDue(DEAL_MACHINE_RUN_TYPE, DEAL_MACHINE_FROM_HOUR_UTC)) {
    log("Autonomous deal machine nightly run started", "deal-machine");
    await runAutonomousDealMachineOnce({ source: "scheduler" });
    log("Autonomous deal machine nightly run finished", "deal-machine");
  }
  const hour = clock.now().getUTCHours();
  if (hour >= MORNING_BRIEFING_FROM_HOUR_UTC && hour < MORNING_BRIEFING_UNTIL_HOUR_UTC) {
    const result = await sendEnhancedMorningBriefings();
    log(`Morning briefings sent: ${result.sent}, failed: ${result.failed}`, "deal-machine");
  }
}

export function startAutonomousDealMachineJob() {
  const ONE_HOUR = 60 * 60 * 1000;
  const TTL_SECONDS = 55 * 60;

  log("Registering autonomous deal machine job (hourly tick: nightly run once per UTC day from 01:00, briefings from 13 UTC)", "deal-machine");

  trackInterval(() => {
    withJobLock("autonomous_deal_machine", TTL_SECONDS, autonomousDealMachineTick).catch((err) => {
      log(`Autonomous deal machine run failed: ${err}`, "deal-machine");
    });
  }, ONE_HOUR, { initialDelayMs: 60_000 }); // MON-DEF-1 follow-up: boot tick — a restart must not starve the first run for a full hour
}
