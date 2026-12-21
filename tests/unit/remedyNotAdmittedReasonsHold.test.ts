/**
 * Each reason the support remedy catalog gives for NOT admitting a tool is a
 * claim about that tool's code. This file holds each claim against the code,
 * so the reason cannot go stale silently.
 *
 * Why this exists: on 2026-12-19 the catalog (#1500) refused apply_bulk_fix,
 * fix_data_integrity_issue and unlock_stuck_jobs because each reported fixes
 * it did not make. #1502 landed the same day and made all three honest, after
 * which all three reasons were false — and nothing failed, because nothing
 * read them against the code. A refusal reason that has gone false is how a
 * useful tool stays locked out, or how a reason gets copied into a decision
 * as if it were still true.
 *
 * So each claim below is pinned to the code it describes. If one of these
 * tests fails, the tool changed: re-decide its admission in
 * shared/support/remedyCatalog.ts and rewrite the reason, then this pin.
 *
 * Population: the catalog's notAdmitted list is enumerated here
 * (EXPECTED_NOT_ADMITTED), so adding a fifth refused tool without a pin here
 * fails the first test.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { REMEDY_CATALOG, admittedRemedyTools } from "@shared/support/remedyCatalog";

const read = (p: string) => stripComments(readFileSync(p, "utf8"));
const SUPPORT_AGENT = read("server/ai/supportAgent.ts");
const PAX_LEARNING = read("server/services/paxLearning.ts");
const JOB_QUEUE = read("server/services/jobQueue.ts");
const CONTEXT_CACHE = read("server/services/aiContextAggregator.ts");

/** The dispatch case body for one support tool, up to the next case label. */
function caseBody(tool: string): string {
  const start = SUPPORT_AGENT.indexOf(`case "${tool}": {`);
  expect(start, `case "${tool}" not found in supportAgent.ts — repin`).toBeGreaterThan(-1);
  const next = SUPPORT_AGENT.indexOf('\n      case "', start + 1);
  return SUPPORT_AGENT.slice(start, next === -1 ? undefined : next);
}

/** A service method's body, from its signature to the next method at the same indent. */
function methodBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `${signature} not found — repin`).toBeGreaterThan(-1);
  const rest = src.slice(start + signature.length);
  const next = rest.search(/\n {2}(?:async )?[A-Za-z_]+\s*\(/);
  return src.slice(start, start + signature.length + (next === -1 ? rest.length : next));
}

const EXPECTED_NOT_ADMITTED = [
  "apply_bulk_fix",
  "fix_data_integrity_issue",
  "apply_self_healing_fix",
];

describe("the remedy catalog's not-admitted reasons hold against the code", () => {
  it("covers every tool the catalog refuses (population)", () => {
    const refused = REMEDY_CATALOG.notAdmitted.map((r) => r.tool).sort();
    expect(refused).toEqual([...EXPECTED_NOT_ADMITTED].sort());
    for (const r of REMEDY_CATALOG.notAdmitted) expect(r.why.length, r.tool).toBeGreaterThan(40);
  });

  describe("apply_bulk_fix adds nothing the resolver lacks", () => {
    const body = methodBody(PAX_LEARNING, "async applyBulkFix(");

    it("has exactly two fix kinds that do anything: clear_cache and retry_failed_jobs", () => {
      const kinds = [...body.matchAll(/case "([a-z_]+)":/g)].map((m) => m[1]).sort();
      expect(kinds).toEqual(["clear_cache", "retry_failed_jobs"]);
      expect(body).toMatch(/default:\s*\n\s*outcomes\.push\(\{[^}]*status: "not_available"/);
    });

    it("its retry kind is the admitted retry_failed_jobs remedy's own call", () => {
      expect(body).toContain('retryFailedJobs("all", orgId)');
      expect(admittedRemedyTools()).toContain("retry_failed_jobs");
      expect(caseBody("retry_failed_jobs")).toContain("retryFailedJobs(");
    });

    it("its cache kind clears a cache of at most 60 seconds", () => {
      expect(body).toContain("invalidateContextCache(orgId)");
      const ttl = CONTEXT_CACHE.match(/const CACHE_TTL_MS = (\d+);/);
      expect(ttl, "CACHE_TTL_MS not found in aiContextAggregator.ts — repin").not.toBeNull();
      expect(Number(ttl![1])).toBeLessThanOrEqual(60_000);
    });
  });

  describe("fix_data_integrity_issue changes nothing, and what it counts is already read", () => {
    const body = methodBody(PAX_LEARNING, "async fixDataIntegrityIssue(");

    it("never reports a fix and never writes", () => {
      expect(body).toContain("fixed: false");
      expect(body).not.toMatch(/fixed:\s*true/);
      expect(body).not.toMatch(/\b(UPDATE|DELETE|INSERT)\b/i);
      expect(body).not.toMatch(/db\.(update|delete|insert)\(/);
    });

    it("the admitted check_data_integrity read reports the same unlinked deals", () => {
      expect(REMEDY_CATALOG.diagnoseTools()).toContain("check_data_integrity");
      expect(caseBody("check_data_integrity")).toContain("Deals not linked to properties");
    });
  });

  // unlock_stuck_jobs WAS refused here for reading one process's in-memory
  // cache. On 2026-12-20 it began reading the queue itself and was admitted as
  // a diagnose read, so the claim it was refused on is now pinned the other
  // way: if it ever goes back to the cache, it must leave the catalog again.
  describe("unlock_stuck_jobs is admitted only as a read of the whole queue", () => {
    it("is a diagnose read, not a refused tool and not a remedy", () => {
      expect(REMEDY_CATALOG.diagnoseTools()).toContain("unlock_stuck_jobs");
      expect(REMEDY_CATALOG.notAdmitted.map((r) => r.tool)).not.toContain("unlock_stuck_jobs");
    });

    it("asks the queue (findStuckJobs), not this process's cache, and restarts none", () => {
      const body = caseBody("unlock_stuck_jobs");
      expect(body).toContain("findStuckJobs(");
      expect(body).not.toContain("getJobsByStatus(");
      expect(body).not.toMatch(/retryFailedJobs\(|\.addJob\(|\.enqueue\(|status\s*=\s*"pending"/);
      expect(body).toContain("readOk");
    });

    it("under BullMQ, findStuckJobs reads BullMQ's own active set", () => {
      const bull = JOB_QUEUE.slice(
        JOB_QUEUE.indexOf("async function createBullMQService("),
        JOB_QUEUE.indexOf("async function createBullMQService(") + 30_000,
      );
      const m = bull.match(/async findStuckJobs\([^)]*\)[^{]*\{([\s\S]*?)\n {4}\},/);
      expect(m, "BullMQ findStuckJobs not found — repin").not.toBeNull();
      expect(m![1]).toContain("bullQueue.getActive(");
      expect(m![1]).not.toContain("jobCache");
    });
  });
});
