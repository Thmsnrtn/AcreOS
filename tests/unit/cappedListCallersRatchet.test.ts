/**
 * DEFECT-0171 — every production caller of the capped whole-org list reads.
 *
 * getLeads / getNotes / getDeals / getProperties / getPayments return at most
 * LIST_READ_CAP (5000) rows, NEWEST first. A caller that computes a total, or
 * acts on "every" row, from one of them is silently wrong past 5000 — and the
 * rows it drops are the OLDEST, which for aging, delinquency and stale-lead
 * logic are the ones that matter most. DEFECT-0171 lists ~45 such callers;
 * they are being moved to SQL aggregates and whole-book reads a slice at a
 * time (server/storage/bookAggregates.ts, server/storage/wholeBookReads.ts).
 *
 * This is the population for that work: EVERY call to one of the five getters
 * anywhere under server/ outside the storage layer that defines them, counted
 * per file after comments are stripped. It may only shrink.
 *   - A NEW call anywhere fails (the file's count rises, or a file appears).
 *   - A REMOVED call fails until its file's entry is lowered in the same
 *     commit, so the baseline always states the measured truth.
 * Not every remaining call is wrong — a picker or a "recent" list may want the
 * newest rows — but each is a claim someone has to have checked.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const SERVER = join(ROOT, "server");
/** The storage layer defines the getters; its internal uses are not callers. */
const isStorageLayer = (rel: string) => rel === "server/storage.ts" || rel.startsWith("server/storage/");

const CAPPED_CALL = /\.(getLeads|getNotes|getDeals|getProperties|getPayments)\s*\(/g;

/** Measured 2026-12-11. Lower an entry when a call leaves; delete it at zero. */
const BASELINE: Record<string, number> = {
  "server/agents/monthly-review.ts": 2,
  "server/ai/supportAgent.ts": 6,
  "server/ai/tools.ts": 7,
  "server/ai/vaService.ts": 3,
  "server/mcp-server.ts": 6,
  "server/mcp/index.ts": 7,
  "server/routes-borrower.ts": 3,
  "server/routes-campaigns.ts": 1,
  "server/routes-dashboard.ts": 3,
  "server/routes-finance.ts": 2,
  "server/routes-import-export.ts": 1,
  "server/routes-leads.ts": 1,
  "server/routes-micro-features.ts": 7,
  "server/routes-platform-features.ts": 1,
  "server/routes-properties.ts": 1,
  "server/routes-skip-tracing.ts": 2,
  "server/routes-tax-delinquent.ts": 1,
  "server/routes-today.ts": 1,
  "server/services/agent-skills.ts": 2,
  "server/services/aiContextAggregator.ts": 4,
  "server/services/alerting.ts": 1,
  "server/services/digest.ts": 3,
  "server/services/leadNurturer.ts": 1,
  "server/services/notes/servicedNotePayoff.ts": 1,
  "server/services/onboarding/sampleSeeder.ts": 9,
  "server/services/priorityAction.ts": 3,
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

function measure(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of walk(SERVER)) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (isStorageLayer(rel)) continue;
    const n = (stripComments(readFileSync(file, "utf8")).match(CAPPED_CALL) ?? []).length;
    if (n > 0) counts[rel] = n;
  }
  return counts;
}

describe("DEFECT-0171 — callers of the capped whole-org lists only shrink", () => {
  const measured = measure();

  it("the population is the whole server tree (vacuity floor)", () => {
    expect(walk(SERVER).length).toBeGreaterThan(500);
    expect(Object.keys(measured).length).toBeGreaterThan(10);
  });

  it("no file gained a capped call, and no file is new to the list", () => {
    const grew = Object.entries(measured)
      .filter(([f, n]) => n > (BASELINE[f] ?? 0))
      .map(([f, n]) => `${f}: ${BASELINE[f] ?? 0} → ${n}`);
    expect(grew, "read the whole book (bookAggregates / wholeBookReads) or a by-id lookup instead").toEqual([]);
  });

  it("the baseline is the measured truth — lower it when a call leaves", () => {
    expect(measured).toEqual(BASELINE);
  });

  it("the pattern sees a call, and does not see a comment naming one", () => {
    expect("await storage.getNotes(orgId)".match(CAPPED_CALL)).toHaveLength(1);
    expect("await storage.getLeads (orgId, { assignedTo })".match(CAPPED_CALL)).toHaveLength(1);
    expect(stripComments("// storage.getDeals(orgId) was capped\n").match(CAPPED_CALL)).toBeNull();
    expect("storage.getLeadsPaginated(orgId)".match(CAPPED_CALL)).toBeNull();
    expect("storage.getNote(orgId, id)".match(CAPPED_CALL)).toBeNull();
  });
});
