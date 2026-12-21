/**
 * The owed-refund retry is wired into the daily domain-audit job, and runs
 * BEFORE the stale sweep.
 *
 * `owedRefundsRetriedUntilWritten.realdb.test.ts` proves what `retryOwedRefunds`
 * does. This pins that production actually calls it, from the job that runs
 * daily, and in the order that matters: a refund that still cannot be written
 * is re-raised (last seen now) before `staleFindings(7)` reads last-seen dates.
 * Run after the sweep, a refund owed for a week would be staled first and only
 * re-opened on the next day's run.
 *
 * Comments are stripped before any predicate, so the comment that explains
 * the order cannot satisfy it.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

/** The body of a top-level `async function name(` up to the next top-level function. */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`async function ${name}(`);
  expect(start, `${name} not found`).toBeGreaterThanOrEqual(0);
  const next = src.slice(start + 1).search(/\n(?:async )?function \w+\(/);
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

/** Exported functions read as plain ones for the body walk. */
const unexport = (src: string) => src.replace(/\nexport (async )?function /g, "\n$1function ");

describe("the owed-refund retry runs daily, before the stale sweep", () => {
  // The job lives in its own module (moved out of runScheduledJobs.ts with
  // this change, which the monolith's down-only line-count ratchet required);
  // the monolith imports the starter and calls it.
  const job = unexport(read("server/jobs/domainAuditJob.ts"));
  const jobs = read("server/jobs/runScheduledJobs.ts");
  const body = functionBody(job, "processDomainAudits");

  it("processDomainAudits imports and calls retryOwedRefunds", () => {
    expect(body).toMatch(/import\(\s*['"]\.\.\/services\/owedRefundRetry['"]\s*\)/);
    expect(body).toMatch(/\bretryOwedRefunds\(\)/);
  });

  it("the retry runs before staleFindings in the same pass", () => {
    const retryAt = body.search(/\bretryOwedRefunds\(\)/);
    const staleAt = body.search(/\bstaleFindings\(/);
    expect(retryAt).toBeGreaterThanOrEqual(0);
    expect(staleAt).toBeGreaterThanOrEqual(0);
    expect(retryAt).toBeLessThan(staleAt);
  });

  it("processDomainAudits is what the daily job runs, and the job is started", () => {
    const start = functionBody(job.replace(/\nfunction startDomainAuditJob\(/, "\nasync function startDomainAuditJob("), "startDomainAuditJob");
    expect(start).toMatch(/withJobLock\(\s*['"]domain_audit['"]\s*,\s*\w+\s*,\s*processDomainAudits\s*\)/);
    expect(jobs).toMatch(/^import \{ startDomainAuditJob \} from "\.\/domainAuditJob";/m);
    expect(jobs).toMatch(/^\s*startDomainAuditJob\(\);/m);
    // The monolith keeps no second copy of the job to drift from this one.
    expect(jobs).not.toMatch(/function (processDomainAudits|startDomainAuditJob)\(/);
  });

  it("the refund-failed alert and the retry read the same source constant", () => {
    const pool = read("server/services/creditPool.ts");
    const retry = read("server/services/owedRefundRetry.ts");
    expect(pool).toMatch(/export const REFUND_FAILED_SOURCE = "credit_pool_refund_failed";/);
    expect(pool).toMatch(/source:\s*REFUND_FAILED_SOURCE\b/);
    expect(retry).toMatch(/eq\(domainAuditFindings\.detector,\s*REFUND_FAILED_SOURCE\)/);
  });
});
