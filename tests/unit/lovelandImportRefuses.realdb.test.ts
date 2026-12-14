/**
 * DEFECT-0202 — the loveland export import writes GLOBAL parcel snapshots
 * (organization_id NULL), read by every org. Loveland Technologies is Regrid's
 * former name, so an export is Regrid data under Regrid's licence, which the
 * register holds at "no". The import ran anyway; the reader hid the rows
 * (source "loveland" is not a shared family), but the writer still stored —
 * and overwrote whatever row shared the parcel's natural key, a kept
 * owned_pipeline parcel included.
 *
 * Run as the founder runs it: the real script, in its own process, against a
 * database built from this repository.
 */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realDbAvailable, realDbUrl, useRealDb } from "../helpers/realDb";

useRealDb("lovelandImportRefuses.realdb.test.ts");

const ROOT = path.resolve(__dirname, "../..");
const APN = "LV-0202-REFUSE-1";
const STATE = "ZZ";
const COUNTY = "Defect0202";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loveland-0202-"));
const csv = path.join(dir, "export.csv");
fs.writeFileSync(csv, `apn,owner,deeded_acres\n${APN},Fixture Owner,5\n`);

function runImport(extra: string[] = []) {
  return spawnSync(
    path.join(ROOT, "node_modules/.bin/tsx"),
    ["scripts/import-loveland-export.ts", csv, "--state", STATE, "--county", COUNTY, ...extra],
    { cwd: ROOT, env: { ...process.env, DATABASE_URL: realDbUrl }, encoding: "utf8", timeout: 120_000 },
  );
}

describe.skipIf(!realDbAvailable)("the loveland import refuses while Regrid's licence says no", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let orm: typeof import("drizzle-orm");

  const rowsForKey = async () =>
    db
      .select({ id: schema.parcelSnapshots.id })
      .from(schema.parcelSnapshots)
      .where(
        orm.and(
          orm.eq(schema.parcelSnapshots.apn, APN),
          orm.eq(schema.parcelSnapshots.state, STATE),
          orm.eq(schema.parcelSnapshots.county, COUNTY),
        ),
      );

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (db) {
      await db
        .delete(schema.parcelSnapshots)
        .where(orm.and(orm.eq(schema.parcelSnapshots.apn, APN), orm.eq(schema.parcelSnapshots.state, STATE)));
    }
  });

  it("the export parses (so the refusal below is not a parse failure)", () => {
    const r = runImport(["--dry-run"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("parsed 1 row(s)");
  });

  it("a real run exits non-zero, says why, and writes no row", async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    orm = await import("drizzle-orm");
    expect(await rowsForKey()).toEqual([]);

    const r = runImport();
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toMatch(/refused: the Regrid licence does not allow a shared parcel cache/);
    expect(r.stderr).toContain("Nothing was written.");
    expect(await rowsForKey()).toEqual([]);
  });
});
