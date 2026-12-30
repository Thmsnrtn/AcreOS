/**
 * A Field Scout photo saves on a database built from this repository, and on
 * the canonical table shape — against a REAL database. SYNTHETIC data.
 *
 * Data audit D-2 (#1099): on a repo-built database 0003's stale shape kept
 * `filename` / `mime_type` / `size_bytes` / `lead_id` NOT NULL, the route
 * writes none of the first three, and every DriveMode upload returned 500. On
 * the canonical shape the same photo saved with `visit_id = 0`, a visit that
 * does not exist. A mock cannot show either: both are the table's own rules.
 *
 *   1. The route's exact insert (storage.createFieldScoutPhoto, the columns
 *      routes-field-scout.ts writes) succeeds with no visit, and with a real
 *      visit of the org.
 *   2. POPULATION: every NOT NULL column without a default on both tables is
 *      one shared/schema.ts declares NOT NULL — read from the database, so a
 *      stale column added by any migration is what fails here.
 *   3. 0324 converges the canonical shape too: its CREATE (read out of
 *      scripts/migrate.mjs, not restated) is built in a scratch schema with a
 *      visit-0 row, the migration file is run there, and the row is corrected.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("fieldScoutPhotoInsert.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ROOT = path.resolve(__dirname, "../..");
const tag = `fsp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const scratch = `${tag}_canonical`;
let orgId = 0;

type Row = Record<string, unknown>;
const rows = async (text: string): Promise<Row[]> => {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
};

describe.runIf(realDbAvailable)("Field Scout photos save — real database", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    await attempt(rows(`DROP SCHEMA IF EXISTS "${scratch}" CASCADE`));
    if (orgId) {
      await attempt(rows(`DELETE FROM field_scout_photos WHERE organization_id = ${orgId}`));
      await attempt(rows(`DELETE FROM field_scout_visits WHERE organization_id = ${orgId}`));
      await attempt(rows(`DELETE FROM leads WHERE organization_id = ${orgId}`));
      await attempt(rows(`DELETE FROM organizations WHERE id = ${orgId}`));
    }
    await pool.end();
  });

  it("the route's insert succeeds with no visit, and with this org's visit", async () => {
    const { storage } = await import("../../server/storage");
    orgId = Number((await rows(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}', '${tag}', '${tag}-o') RETURNING id`))[0].id);
    const leadId = Number((await rows(`INSERT INTO leads (organization_id, first_name, last_name) VALUES (${orgId}, 'Synthetic', '${tag}') RETURNING id`))[0].id);
    const visit = await storage.createFieldScoutVisit({ organizationId: orgId, visitorId: `${tag}-u`, leadId, latitude: 30.1, longitude: -97.7 } as never);

    // Exactly the column set routes-field-scout.ts writes.
    const routeRow = (visitId: number | null) => ({
      organizationId: orgId,
      visitId,
      leadId,
      url: `s3://synthetic/org/${orgId}/field-scout/${tag}`,
      caption: null,
      latitude: 30.1,
      longitude: -97.7,
      imageHash: null,
      thumbnailUrl: null,
      cardUrl: null,
      fullUrl: null,
      bytes: 3,
      mime: "image/jpeg",
    });
    const outside = await storage.createFieldScoutPhoto(routeRow(null) as never);
    expect(outside.visitId).toBeNull();
    const inside = await storage.createFieldScoutPhoto(routeRow(visit.id) as never);
    expect(inside.visitId).toBe(visit.id);
  });

  it("a lead's photos are its own, inside its organization, and a repeat finds this lead's record first", async () => {
    const { storage } = await import("../../server/storage");
    const lead = async (name: string) =>
      Number((await rows(`INSERT INTO leads (organization_id, first_name, last_name) VALUES (${orgId}, '${name}', '${tag}') RETURNING id`))[0].id);
    const [a, b] = [await lead("A"), await lead("B")];
    const add = (leadId: number) => storage.createFieldScoutPhoto({
      organizationId: orgId, visitId: null, leadId, url: `s3://synthetic/org/${orgId}/field-scout/${tag}-same`, imageHash: `${tag}-same`,
    } as never);
    const onA = await add(a);
    const onB = await add(b);

    expect((await storage.getFieldScoutPhotosByLead(orgId, a)).map((p) => p.id)).toEqual([onA.id]);
    expect(await storage.getFieldScoutPhotosByLead(orgId + 1_000_000, a)).toEqual([]);

    // The route asks this before it answers: another organization's lead, or a deleted one, is not there.
    const { liveLeadExists } = await import("../../server/storage/leadScope");
    expect(await liveLeadExists(orgId, a)).toBe(true);
    expect(await liveLeadExists(orgId + 1_000_000, a)).toBe(false);
    const gone = await lead("Gone");
    await rows(`UPDATE leads SET deleted_at = now() WHERE id = ${gone}`);
    expect(await liveLeadExists(orgId, gone)).toBe(false);
    expect((await storage.findFieldScoutPhotoByHash(orgId, `${tag}-same`, a))?.id).toBe(onA.id);
    expect((await storage.findFieldScoutPhotoByHash(orgId, `${tag}-same`, b))?.id).toBe(onB.id);
    // A third lead has none of its own: any record of the same picture will do, for its stored file.
    expect([onA.id, onB.id]).toContain((await storage.findFieldScoutPhotoByHash(orgId, `${tag}-same`, a + b))?.id);
  });

  it("every NOT NULL column the database enforces on these tables is one the schema declares", async () => {
    const { fieldScoutPhotos, fieldScoutVisits } = await import("@shared/schema");
    for (const table of [fieldScoutPhotos, fieldScoutVisits]) {
      const cfg = getTableConfig(table);
      const declared = new Set(cfg.columns.filter((c) => c.notNull).map((c) => c.name));
      const columns = await rows(
        `SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${cfg.name}'`,
      );
      // Not vacuous: the table was read, including the stale 0003 columns a
      // repo-built database carries (on the canonical shape they are absent).
      expect(columns.length, cfg.name).toBeGreaterThanOrEqual(cfg.columns.length);
      const enforced = columns.filter((r) => r.is_nullable === "NO" && r.column_default === null);
      const stale = enforced.map((r) => String(r.column_name)).filter((c) => !declared.has(c));
      expect(stale, `${cfg.name}: NOT NULL in the database, not in shared/schema.ts`).toEqual([]);
    }
  });

  it("0324 converges the canonical shape: visit_id nullable, and a visit-0 row corrected", async () => {
    const migrate = fs.readFileSync(path.join(ROOT, "scripts/migrate.mjs"), "utf8");
    const create = /`(CREATE TABLE IF NOT EXISTS "field_scout_photos" \([\s\S]*?\))`/.exec(migrate)?.[1];
    expect(create, "the canonical CREATE in scripts/migrate.mjs").toBeTruthy();
    expect(create).toMatch(/"visit_id" INTEGER NOT NULL/); // the shape this proves against
    const migration = fs.readFileSync(path.join(ROOT, "migrations/0324_field_scout_photos_save.sql"), "utf8");

    const { pool } = await import("../../server/db");
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${scratch}"`);
      await client.query(`SET search_path TO "${scratch}"`);
      await client.query(create!);
      await client.query(`INSERT INTO field_scout_photos (organization_id, visit_id, url) VALUES (1, 0, 'x'), (1, 5, 'y')`);
      await client.query(migration);
      // visit_id is nullable now: proved by the table accepting a NULL, not by
      // reading the catalog's description of it.
      await client.query(`INSERT INTO field_scout_photos (organization_id, visit_id, url) VALUES (1, NULL, 'z')`);
      const after = await client.query(`SELECT url, visit_id FROM field_scout_photos ORDER BY url`);
      expect(after.rows).toEqual([
        { url: "x", visit_id: null },
        { url: "y", visit_id: 5 },
        { url: "z", visit_id: null },
      ]);
      // Idempotent: a second run changes nothing and does not fail.
      await client.query(migration);
    } finally {
      await client.query(`SET search_path TO DEFAULT`).catch(() => undefined);
      client.release();
    }
  });
});
