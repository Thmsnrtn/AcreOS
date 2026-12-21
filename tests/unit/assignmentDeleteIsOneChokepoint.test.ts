/**
 * Every delete of a scheduled task goes through the one storage method that
 * withdraws the assignment's parked asks (RW-P3 slice 1).
 *
 * `deletedAssignmentWithdrawsAsks.realdb.test.ts` proves the method withdraws.
 * This pins the POPULATION: a second code path that deletes scheduled_tasks
 * rows directly would delete an assignment and leave its asks approvable
 * (the approval kernel's orphan refusal still catches a tap, but the asks
 * would sit in the customer's queue until they expire).
 *
 * The population is every .ts file under server/, comments stripped. Two
 * shapes are counted: a Drizzle `.delete(scheduledTasks)` and raw SQL
 * `DELETE FROM scheduled_tasks`. Exactly one site may exist, and it must be
 * the storage method that calls withdrawAsksForDeletedAssignment.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

// Strips every .ts under server/: a repo-wide sweep declares its budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const STORAGE = "server/storage/agentWorkflowsRepo.ts";

function serverFiles(dir = path.join(ROOT, "server")): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...serverFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const DELETE_SHAPES = [/\.delete\(\s*(?:schema\.)?scheduledTasks\s*\)/g, /DELETE\s+FROM\s+"?scheduled_tasks"?\b/gi];

describe("scheduled-task deletes have one chokepoint, and it withdraws parked asks", () => {
  const files = serverFiles();

  it("vacuity: the population is the server tree", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.map((f) => path.relative(ROOT, f))).toContain(STORAGE);
  });

  it("exactly one delete site exists, in the storage method", () => {
    const sites: string[] = [];
    for (const f of files) {
      const src = stripComments(fs.readFileSync(f, "utf8"));
      for (const shape of DELETE_SHAPES) {
        for (const _ of src.matchAll(shape)) sites.push(path.relative(ROOT, f));
      }
    }
    expect(sites).toEqual([STORAGE]);
  });

  it("the storage delete withdraws the deleted assignment's asks", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, STORAGE), "utf8"));
    const start = src.indexOf("async deleteScheduledTask(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = src.slice(start, src.indexOf("\n  },", start));
    expect(body).toMatch(/\.delete\(\s*scheduledTasks\s*\)/);
    expect(body).toMatch(/\.returning\(/);
    expect(body).toMatch(/withdrawAsksForDeletedAssignment\(\{/);
  });
});
