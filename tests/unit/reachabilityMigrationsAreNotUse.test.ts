/**
 * Migration SQL is not production use (founder ruling 2026-12-20, #1043
 * 7888612269, item 3).
 *
 * `tables-no-writer` and `tables-no-reader` scan raw SQL in `scripts/` as
 * well as Drizzle calls. `scripts/migrate.mjs` is the release-time migration
 * runner, so its one-off FK-repair `DELETE FROM contractor_w9_documents` and
 * its cleanup `DELETE FROM "county_subdivision_timelines"` were each counted
 * as the table's writer. That hid two parked tables that nothing in the
 * product writes. The fix takes the runner out of the query population. The
 * two tables then surface as no-writer and are registered in the allowlist
 * with reasons, as are two seed-only reference tables (wholesaler_state_rules,
 * cause_categories) that surfaced the same way. Nothing is deleted.
 *
 * Fixture trees run the real script through `--root`, one per shape:
 *   - a table touched only by a migration DELETE has no writer and no reader;
 *   - a table seeded by a migration INSERT and read by the app has no writer,
 *     but it is read;
 *   - a table written and read by app code is neither;
 *   - any OTHER script that writes a table still counts, because the exclusion
 *     is the migration runner, not `scripts/`;
 *   - a tree without the runner fails loudly. The exclusion is an enumerated
 *     file, and a renamed runner must not silently re-enter the population.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const REPO_ROOT = resolve(__dirname, "..", "..");
const LINTER = join(REPO_ROOT, "scripts", "lint-reachability.mjs");
const REAL = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ratchets/reachability.json"), "utf8")) as {
  baselines: Record<string, number>;
  minima: Record<string, number>;
  allowlist: Array<{ kind: string; id: string; reason: string }>;
  migrationSources?: string[];
};

function run(...args: string[]) {
  const r = spawnSync("node", [LINTER, ...args], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function fixture(dir: string, opts: { withRunner: boolean }) {
  const write = (p: string, body: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  };
  write(
    "shared/schema.ts",
    [
      'export const parkedTable = pgTable("parked_table", {});',
      'export const seededRules = pgTable("seeded_rules", {});',
      'export const liveTable = pgTable("live_table", {});',
      'export const backfilled = pgTable("backfilled", {});',
    ].join("\n") + "\n",
  );
  write(
    "server/services/app.ts",
    'import { seededRules, liveTable, backfilled } from "@shared/schema";\n' +
      "export async function app() {\n" +
      "  await db.insert(liveTable).values({});\n" +
      "  await db.select().from(liveTable);\n" +
      "  await db.select().from(backfilled);\n" +
      "  return db.select().from(seededRules);\n" +
      "}\n",
  );
  if (opts.withRunner) {
    write(
      "scripts/migrate.mjs",
      "export const statements = [\n" +
        '  `DELETE FROM "parked_table" WHERE id IS NULL`,\n' +
        '  `INSERT INTO "seeded_rules" ("k") VALUES (1)`,\n' +
        '  `UPDATE "parked_table" SET x = 1`,\n' +
        "  `SELECT * FROM parked_table`,\n" +
        "];\n",
    );
  }
  // A script that is NOT the migration runner still counts as a writer.
  write("scripts/backfill-once.mjs", 'export const q = `INSERT INTO "backfilled" ("k") VALUES (1)`;\n');
  write(
    "scripts/ratchets/reachability.json",
    JSON.stringify({
      name: "reachability",
      mode: "external",
      evaluator: "scripts/lint-reachability.mjs",
      direction: "down",
      migrationSources: ["scripts/migrate.mjs"],
      baselines: Object.fromEntries(Object.keys(REAL.baselines).map((k) => [k, 99])),
      minima: { ...Object.fromEntries(Object.keys(REAL.minima).map((k) => [k, 0])), productionFiles: 1 },
      allowlist: [],
    }),
  );
}

/** The findings listed under a family, as `varName ("table")` strings. */
function family(out: string, label: string): string[] {
  const lines = out.split("\n");
  const at = lines.findIndex((l) => l.includes(`${label}:`));
  expect(at, `${label} printed`).toBeGreaterThan(-1);
  const found: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.includes("[lint-reachability]")) break;
    const m = l.match(/\s(\w+) \("(\w+)"\)/);
    if (m) found.push(m[2]);
  }
  return found;
}

describe("migration SQL is not production use", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "reach-migrations-"));
    fixture(dir, { withRunner: true });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("each table is classified by app code alone", () => {
    // --measure: the fixture's counts are what is asserted, not its baselines.
    const { code, out } = run("--root", dir, "--measure", "--report");
    expect(code, out).toBe(0);
    const noWriter = family(out, "tables-no-writer");
    const noReader = family(out, "tables-no-reader");
    // Touched only by migration DELETE/UPDATE/SELECT: no writer, no reader.
    expect(noWriter).toContain("parked_table");
    expect(noReader).toContain("parked_table");
    // Seeded by a migration INSERT, read by the app: no writer, but read.
    expect(noWriter).toContain("seeded_rules");
    expect(noReader).not.toContain("seeded_rules");
    // Written and read by app code: neither.
    expect(noWriter).not.toContain("live_table");
    expect(noReader).not.toContain("live_table");
    // A non-runner script's INSERT still counts as a writer.
    expect(noWriter).not.toContain("backfilled");
  });
});

describe("the exclusion is an enumerated file, not a blind spot", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "reach-no-runner-"));
    fixture(dir, { withRunner: false });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a tree without scripts/migrate.mjs fails and names the file", () => {
    // --measure never gates on counts, so exit 1 here can only be the check.
    const { code, out } = run("--root", dir, "--measure", "--report");
    expect(code).toBe(1);
    expect(out).toContain("migration source scripts/migrate.mjs is not in the scanned population");
  });
});

describe("the real repo registers what surfaced, with reasons", () => {
  const SURFACED = [
    ["table-writer", "contractor_w9_documents"],
    ["table-reader", "contractor_w9_documents"],
    ["table-writer", "county_subdivision_timelines"],
    ["table-writer", "wholesaler_state_rules"],
    ["table-writer", "cause_categories"],
  ] as const;

  it("the real config declares the migration runner, and the file exists", () => {
    // A config without the key excludes nothing. That is right for the gate's
    // own fixtures, so the real config must say it explicitly.
    expect(REAL.migrationSources).toEqual(["scripts/migrate.mjs"]);
    expect(() => readFileSync(join(REPO_ROOT, "scripts/migrate.mjs"), "utf8")).not.toThrow();
  });

  it("each surfaced table is allowlisted, cites the ruling, and says it is kept or seed-only", () => {
    for (const [kind, id] of SURFACED) {
      const e = REAL.allowlist.find((a) => a.kind === kind && a.id === id);
      expect(e, `${kind}:${id}`).toBeDefined();
      expect(e!.reason).toContain("7888612269");
      expect(e!.reason).toMatch(/PARKED|SEED-ONLY/);
      expect(e!.reason).toContain("REVOCATION");
    }
  });

  it("the parked pair is registered as parked, never as deletable", () => {
    for (const id of ["contractor_w9_documents", "county_subdivision_timelines"]) {
      const e = REAL.allowlist.find((a) => a.kind === "table-writer" && a.id === id)!;
      expect(e.reason).toContain("PARKED, NO WRITER");
      expect(e.reason).toMatch(/STAYS \(no deletion\)/);
    }
  });
});
