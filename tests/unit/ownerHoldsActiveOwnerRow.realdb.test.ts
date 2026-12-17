/**
 * DEFECT-0265 (1): an organization's owner holds an ACTIVE `owner` team row —
 * against a REAL database. SYNTHETIC data, scratch schemas only.
 *
 * `requireRole` authorizes from an active team_members row and nothing else,
 * so an owner without one is refused by their own org. Two halves, both on
 * real Postgres:
 *
 *   A. migration 0329 (the release-time repair of existing data), run from
 *      the FILE in a scratch schema:
 *        1. an owner with NO team row gets exactly one active owner row;
 *        2. an owner whose only row is INACTIVE is left as-is and counted;
 *        3. an owner whose active row has another role is left and counted;
 *        4. an owner who already holds the row, and an org with no owner,
 *           are untouched;
 *        5. the [owner-team-row-backfill] NOTICE carries the three counts,
 *           and a second run inserts nothing;
 *        6. the scripts/migrate.mjs statement runs the same body as the file.
 *   B. ensureActiveOwnerRow (the one runtime writer): inserted / promoted /
 *      unchanged, each read back from the table.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("ownerHoldsActiveOwnerRow.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ROOT = path.resolve(__dirname, "../..");
const tag = `own${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const MIGRATION = fs.readFileSync(path.join(ROOT, "migrations/0329_owner_team_row_backfill.sql"), "utf8");
const made: string[] = [];

// The columns the migration and the helper touch, with production's
// nullability and defaults (shared/schema.ts teamMembers).
const DDL = [
  `CREATE TABLE organizations (id serial PRIMARY KEY, owner_id text)`,
  `CREATE TABLE team_members (
     id serial PRIMARY KEY,
     organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
     user_id text NOT NULL,
     email text,
     display_name text,
     role text NOT NULL DEFAULT 'member',
     permissions jsonb,
     view_only_assigned_leads boolean,
     is_active boolean NOT NULL DEFAULT true,
     invited_at timestamp DEFAULT now(),
     joined_at timestamp
   )`,
];

type Row = Record<string, unknown>;

async function inScratch(
  name: string,
  fn: (client: PoolClient, q: (text: string) => Promise<Row[]>, notices: string[]) => Promise<void>,
): Promise<void> {
  const { pool } = await import("../../server/db");
  const schema = `${tag}_${name}`;
  made.push(schema);
  const client = await pool.connect();
  const notices: string[] = [];
  const onNotice = (n: { message?: string }) => notices.push(String(n.message ?? ""));
  client.on("notice", onNotice);
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    for (const s of DDL) await client.query(s);
    await fn(client, async (text) => (await client.query(text)).rows as Row[], notices);
  } finally {
    client.off("notice", onNotice);
    await client.query("RESET search_path").catch(() => {});
    client.release();
  }
}

/** Seed one org per scenario; returns ids keyed by scenario. */
async function seed(q: (text: string) => Promise<Row[]>): Promise<Record<string, number>> {
  const ids: Record<string, number> = {};
  for (const [key, owner] of [
    ["missing", "u_missing"],
    ["inactive", "u_inactive"],
    ["admin", "u_admin"],
    ["held", "u_held"],
    ["ownerless", null],
  ] as const) {
    const [r] = await q(`INSERT INTO organizations (owner_id) VALUES (${owner ? `'${owner}'` : "NULL"}) RETURNING id`);
    ids[key] = Number(r.id);
  }
  await q(`INSERT INTO team_members (organization_id, user_id, role, is_active) VALUES
    (${ids.inactive}, 'u_inactive', 'owner', false),
    (${ids.admin}, 'u_admin', 'admin', true),
    (${ids.held}, 'u_held', 'owner', true),
    (${ids.missing}, 'u_someone_else', 'member', true)`);
  return ids;
}

const rowsFor = (q: (t: string) => Promise<Row[]>, org: number) =>
  q(`SELECT user_id, role, is_active FROM team_members WHERE organization_id = ${org} ORDER BY id`);

function migrateMjsBody(): string {
  const src = fs.readFileSync(path.join(ROOT, "scripts/migrate.mjs"), "utf8");
  const start = src.indexOf("`DO $mig0329$");
  expect(start, "scripts/migrate.mjs carries the 0329 statement").toBeGreaterThan(-1);
  const end = src.indexOf("$mig0329$;`", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start + 1, end + "$mig0329$;".length);
}

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const s of made) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => {});
});

describe.skipIf(!realDbAvailable)("migration 0329 — owner team-row backfill", () => {
  it("inserts the missing owner row, leaves inactive and other-role rows, logs all three counts", async () => {
    await inScratch("file", async (_c, q, notices) => {
      const ids = await seed(q);
      await q(MIGRATION);

      expect(await rowsFor(q, ids.missing)).toEqual([
        { user_id: "u_someone_else", role: "member", is_active: true },
        { user_id: "u_missing", role: "owner", is_active: true },
      ]);
      expect(await rowsFor(q, ids.inactive)).toEqual([{ user_id: "u_inactive", role: "owner", is_active: false }]);
      expect(await rowsFor(q, ids.admin)).toEqual([{ user_id: "u_admin", role: "admin", is_active: true }]);
      expect(await rowsFor(q, ids.held)).toEqual([{ user_id: "u_held", role: "owner", is_active: true }]);
      expect(await rowsFor(q, ids.ownerless)).toEqual([]);

      expect(notices).toContain("[owner-team-row-backfill] inserted=1 inactive_left=1 nonowner_role=1");
      expect(notices.some((n) => n.includes("were left unchanged"))).toBe(true);
    });
  });

  it("is idempotent: a second run inserts nothing and reports inserted=0", async () => {
    await inScratch("rerun", async (_c, q, notices) => {
      await seed(q);
      await q(MIGRATION);
      const [{ n: before }] = await q(`SELECT count(*)::int AS n FROM team_members`);
      notices.length = 0;
      await q(MIGRATION);
      const [{ n: after }] = await q(`SELECT count(*)::int AS n FROM team_members`);
      expect(after).toBe(before);
      expect(notices).toContain("[owner-team-row-backfill] inserted=0 inactive_left=1 nonowner_role=1");
    });
  });

  it("a clean database logs zeros and no warning", async () => {
    await inScratch("clean", async (_c, q, notices) => {
      const [r] = await q(`INSERT INTO organizations (owner_id) VALUES ('u_ok') RETURNING id`);
      await q(`INSERT INTO team_members (organization_id, user_id, role, is_active) VALUES (${r.id}, 'u_ok', 'owner', true)`);
      await q(MIGRATION);
      expect(notices).toContain("[owner-team-row-backfill] inserted=0 inactive_left=0 nonowner_role=0");
      expect(notices.some((n) => n.includes("were left unchanged"))).toBe(false);
    });
  });

  it("the release-path statement in scripts/migrate.mjs runs the same body as the file", async () => {
    const fileBody = MIGRATION.slice(MIGRATION.indexOf("DO $mig0329$")).trimEnd();
    expect(migrateMjsBody()).toBe(fileBody);
    await inScratch("mirror", async (_c, q, notices) => {
      const ids = await seed(q);
      await q(migrateMjsBody());
      expect(await rowsFor(q, ids.missing)).toContainEqual({ user_id: "u_missing", role: "owner", is_active: true });
      expect(notices).toContain("[owner-team-row-backfill] inserted=1 inactive_left=1 nonowner_role=1");
    });
  });
});

describe.skipIf(!realDbAvailable)("ensureActiveOwnerRow — the one runtime writer", () => {
  it("inserted / promoted / unchanged, each read back", async () => {
    const { ensureActiveOwnerRow } = await import("../../server/services/orgOwnerRow");
    const schema = await import("@shared/schema");
    await inScratch("helper", async (client, q) => {
      const tx = drizzle(client, { schema }) as unknown as Parameters<typeof ensureActiveOwnerRow>[0];
      const ids = await seed(q);

      expect(await ensureActiveOwnerRow(tx, { organizationId: ids.missing, userId: "u_missing", displayName: "M" })).toBe("inserted");
      expect(await rowsFor(q, ids.missing)).toContainEqual({ user_id: "u_missing", role: "owner", is_active: true });

      expect(await ensureActiveOwnerRow(tx, { organizationId: ids.inactive, userId: "u_inactive" })).toBe("promoted");
      expect(await rowsFor(q, ids.inactive)).toEqual([{ user_id: "u_inactive", role: "owner", is_active: true }]);

      expect(await ensureActiveOwnerRow(tx, { organizationId: ids.admin, userId: "u_admin" })).toBe("promoted");
      expect(await rowsFor(q, ids.admin)).toEqual([{ user_id: "u_admin", role: "owner", is_active: true }]);

      expect(await ensureActiveOwnerRow(tx, { organizationId: ids.held, userId: "u_held" })).toBe("unchanged");
      expect(await rowsFor(q, ids.held)).toEqual([{ user_id: "u_held", role: "owner", is_active: true }]);

      // Calling twice never duplicates the row.
      expect(await ensureActiveOwnerRow(tx, { organizationId: ids.missing, userId: "u_missing" })).toBe("unchanged");
      const [{ n }] = await q(`SELECT count(*)::int AS n FROM team_members WHERE organization_id = ${ids.missing} AND user_id = 'u_missing'`);
      expect(n).toBe(1);
    });
  });
});
