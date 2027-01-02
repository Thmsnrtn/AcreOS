/**
 * §1026.41 periodic statements — once a month, for the month just ended.
 *
 * Moved out of runScheduledJobs.ts 2026-12-21 (that file only shrinks) with
 * the catch-up. Before it, the job ran only if an hourly tick landed in the
 * 09:00 UTC hour on the 1st, so a deploy across that hour skipped every
 * borrower's statement for the month.
 *
 * Now, from the 1st at 09:00 UTC through the 28th, each tick runs it unless a
 * successful run is already logged since that moment (the forecastingJobs.ts
 * shape). A second run cannot repeat anything: the (loan, cycle) unique index
 * allows one statement, and the email carries an idempotency key. The job lock
 * keeps it to one machine; if that machine dies mid-run, the lock expires and
 * the next tick finishes the loans that were left.
 *
 * It stops at the 28th because job_health_logs keeps 30 days: past that, the
 * success row could be gone and the month would look unrun.
 *
 * A second job runs once a day and emails the statements that did not go out
 * the first time (services/periodicStatements/redelivery.ts).
 */
import { and, eq, gte, inArray, or } from "drizzle-orm";
import { jobHealthLogs } from "@shared/schema";
import { db } from "../db";
import { clock } from "../utils/clock";
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";

const HOUR_MS = 60 * 60 * 1000;
/** Generation takes seconds per org; the rest is head-room for a large book. */
const TTL_SECONDS = 50 * 60;
const LAST_CATCH_UP_DAY = 28;
/** A run that left loans in error is tried again about once a day, not hourly. */
const RETRY_AFTER_MS = 23 * HOUR_MS;

/** This month's scheduled run time, or null when `now` is outside its window. */
function runTimeFor(now: Date): Date | null {
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 9));
  return now >= at && now.getUTCDate() <= LAST_CATCH_UP_DAY ? at : null;
}

/** Has this month's run finished, or failed too recently to try again? */
async function settled(runTime: Date, now: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: jobHealthLogs.id })
    .from(jobHealthLogs)
    .where(
      and(
        eq(jobHealthLogs.jobName, "periodic_statements_monthly"),
        gte(jobHealthLogs.runStartedAt, runTime),
        or(
          eq(jobHealthLogs.status, "success"),
          and(
            eq(jobHealthLogs.status, "failed"),
            gte(jobHealthLogs.runStartedAt, new Date(now.getTime() - RETRY_AFTER_MS)),
          ),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function generateForEveryLender(runTime: Date, now: Date): Promise<void> {
  const { generateStatementsForCycle } = await import("../services/periodicStatements");
  const { orgsStillServiced } = await import("../services/borrower/servicingPhase");

  // Last month's last day — the cycle anchor.
  const asOfDate = new Date(Date.UTC(runTime.getUTCFullYear(), runTime.getUTCMonth(), 0));
  // Every lender whose borrowers AcreOS still services — not just 'active'
  // ones (ruling 2026-09-29 #3, DEFECT-0106).
  const orgIds = await orgsStillServiced(now);
  log(`Running §1026.41 statements for ${orgIds.length} orgs, asOfDate=${asOfDate.toISOString().slice(0, 10)}`, "compliance");

  let generated = 0;
  let errors = 0;
  for (const orgId of orgIds) {
    try {
      const result = await generateStatementsForCycle(orgId, asOfDate, { loansAsOf: runTime });
      generated += result.statementsGenerated;
      errors += result.errors.length;
      if (result.errors.length > 0) {
        log(`§1026.41 errors for org ${orgId}: ${JSON.stringify(result.errors.slice(0, 5))}`, "compliance");
      }
    } catch (err) {
      errors += 1;
      log(`§1026.41 fatal error for org ${orgId}: ${err}`, "compliance");
    }
  }
  log(`§1026.41 monthly run complete — generated=${generated} errors=${errors}`, "compliance");
  // Not a success while a borrower is still owed one: a failed run is retried.
  if (errors > 0) throw new Error(`${errors} loan(s) or lender(s) got no periodic statement; generated ${generated}`);
}

export function startPeriodicStatementsMonthlyJob(): void {
  log("Registering §1026.41 periodic statements monthly job (from the 1st, 09:00 UTC, once a month)", "compliance");
  trackInterval(
    () => {
      const now = clock.now();
      const runTime = runTimeFor(now);
      if (!runTime) return;
      settled(runTime, now)
        .then((done) => (done ? null : withJobLock("periodic_statements_monthly", TTL_SECONDS, () => generateForEveryLender(runTime, now))))
        .catch((err: unknown) => {
          log(`§1026.41 monthly job failed: ${err instanceof Error ? err.message : String(err)}`, "compliance");
        });
    },
    HOUR_MS,
    // Deploys closer together than an hour would otherwise never reach a tick.
    { initialDelayMs: 5 * 60 * 1000 },
  );
}

/** Has the delivery run finished or failed within the last day? */
async function deliveredToday(now: Date): Promise<boolean> {
  const [row] = await db
    .select({ id: jobHealthLogs.id })
    .from(jobHealthLogs)
    .where(
      and(
        eq(jobHealthLogs.jobName, "periodic_statement_delivery"),
        inArray(jobHealthLogs.status, ["success", "failed"]),
        gte(jobHealthLogs.runStartedAt, new Date(now.getTime() - RETRY_AFTER_MS)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function redeliverForEveryLender(now: Date): Promise<void> {
  const { redeliverStatements } = await import("../services/periodicStatements/redelivery");
  const { orgsStillServiced } = await import("../services/borrower/servicingPhase");
  let broke = 0;
  for (const orgId of await orgsStillServiced(now)) {
    try {
      broke += await redeliverStatements(orgId, now);
    } catch (err) {
      broke += 1;
      log(`statement delivery failed for org ${orgId}: ${err}`, "compliance");
    }
  }
  if (broke > 0) throw new Error(`${broke} statement(s) or lender(s) could not be worked through`);
}

export function startPeriodicStatementDeliveryJob(): void {
  trackInterval(
    () => {
      const now = clock.now();
      deliveredToday(now)
        .then((done) => (done ? null : withJobLock("periodic_statement_delivery", TTL_SECONDS, () => redeliverForEveryLender(now))))
        .catch((err: unknown) => {
          log(`statement delivery job failed: ${err instanceof Error ? err.message : String(err)}`, "compliance");
        });
    },
    HOUR_MS,
    { initialDelayMs: 15 * 60 * 1000 },
  );
}
