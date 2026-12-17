/**
 * Migration 0328 drops the Academy course tables ONLY when all three are
 * empty — against a REAL database. SYNTHETIC data, scratch schemas only.
 *
 * Founder ruling 2026-12-17: "drop the course tables after checking they are
 * empty". The check happens at release time, on the database being released
 * to, so a mock cannot prove it: the guard is the migration's own SQL.
 *
 * Each case builds the three tables plus tutor_sessions from the immutable
 * 0003_robust_namora.sql DDL (read, not restated) in its own scratch schema,
 * with search_path pinned to that schema, then runs the 0328 FILE there:
 *
 *   1. one row in ANY of the three -> all three survive, rows intact, the
 *      tutor_sessions key to courses survives;
 *   2. all three empty -> all three are gone, tutor_sessions and its
 *      course_id column stay, and only its key to courses is dropped;
 *   3. a second run over the dropped state is a no-op, not an error;
 *   4. a foreign key INTO courses from a table the migration does not know
 *      leaves all three in place (no CASCADE, no silent widening);
 *   5. the scripts/migrate.mjs mirror statement runs the same body as the
 *      file — the release path is what production executes.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("courseTablesDropOnlyWhenEmpty.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ROOT = path.resolve(__dirname, "../..");
const tag = `crs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const MIGRATION = fs.readFileSync(path.join(ROOT, "migrations/0328_drop_course_tables.sql"), "utf8");
const COURSE_TABLES = ["course_enrollments", "course_modules", "courses"] as const;
const made: string[] = [];

/** The 0003 statements that build the three tables, tutor_sessions and their keys. */
function legacyDdl(): string[] {
  const src = fs.readFileSync(path.join(ROOT, "migrations/0003_robust_namora.sql"), "utf8");
  const statements = src.split("--> statement-breakpoint").map((s) => s.trim());
  const wanted = (s: string) =>
    /^CREATE TABLE "(course_enrollments|course_modules|courses|tutor_sessions)"/.test(s) ||
    /^ALTER TABLE "(course_enrollments|course_modules|tutor_sessions)" ADD CONSTRAINT "[a-z_]+_course_id_courses_id_fk"/.test(s);
  // REFERENCES "public"."courses" -> "courses", so the key lands in the scratch schema.
  return statements.filter(wanted).map((s) => s.replace(/"public"\./g, ""));
}

type Row = Record<string, unknown>;

async function inScratch(name: string, fn: (q: (text: string) => Promise<Row[]>) => Promise<void>): Promise<void> {
  const { pool } = await import("../../server/db");
  const schema = `${tag}_${name}`;
  made.push(schema);
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"`);
    await fn(async (text) => (await client.query(text)).rows as Row[]);
  } finally {
    await client.query(`SET search_path TO DEFAULT`).catch(() => undefined);
    client.release();
  }
}

const present = async (q: (t: string) => Promise<Row[]>) =>
  (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name`)).map((r) => String(r.table_name));

const tutorKeys = async (q: (t: string) => Promise<Row[]>) =>
  (await q(`SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = to_regclass('tutor_sessions')`)).map((r) => String(r.conname));

async function build(q: (t: string) => Promise<Row[]>): Promise<void> {
  const ddl = legacyDdl();
  // Population: 4 CREATEs + 3 keys. A 0003 parse that stops matching must fail here, not pass over nothing.
  expect(ddl.filter((s) => s.startsWith("CREATE TABLE")).length).toBe(4);
  expect(ddl.filter((s) => s.startsWith("ALTER TABLE")).length).toBe(3);
  for (const s of ddl) await q(s);
  expect(await present(q)).toEqual([...COURSE_TABLES, "tutor_sessions"].sort());
  expect(await tutorKeys(q)).toEqual(["tutor_sessions_course_id_courses_id_fk"]);
}

describe.runIf(realDbAvailable)("0328 drops the course tables only when all three are empty — real database", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const s of made) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => undefined);
    await pool.end();
  });

  for (const holder of COURSE_TABLES) {
    it(`a row in ${holder} leaves all three tables and the tutor key in place`, async () => {
      await inScratch(`hold_${holder}`, async (q) => {
        await build(q);
        const courseId = Number((await q(`INSERT INTO courses (title, category, price) VALUES ('Synthetic ${tag}', 'synthetic', 0) RETURNING id`))[0].id);
        if (holder === "course_modules") {
          await q(`INSERT INTO course_modules (course_id, title, content_type, sort_order) VALUES (${courseId}, 'm', 'text', 1)`);
        }
        if (holder === "course_enrollments") {
          await q(`INSERT INTO course_enrollments (user_id, course_id) VALUES ('${tag}-u', ${courseId})`);
        }
        if (holder !== "courses") {
          // Make the named child table the ONLY holder: drop its key to courses and empty
          // courses, so a guard that counted courses alone would wrongly drop here.
          await q(`ALTER TABLE ${holder} DROP CONSTRAINT ${holder}_course_id_courses_id_fk`);
          await q(`DELETE FROM courses`);
        }
        const before = await q(`SELECT count(*)::int AS n FROM ${holder}`);
        expect(before[0].n).toBe(1);

        await q(MIGRATION);

        expect(await present(q)).toEqual([...COURSE_TABLES, "tutor_sessions"].sort());
        expect((await q(`SELECT count(*)::int AS n FROM ${holder}`))[0].n).toBe(1);
        expect(await tutorKeys(q)).toEqual(["tutor_sessions_course_id_courses_id_fk"]);
      });
    });
  }

  it("all three empty: drops all three, keeps tutor_sessions.course_id, drops only its key to courses; a re-run is a no-op", async () => {
    await inScratch("empty", async (q) => {
      await build(q);
      await q(`INSERT INTO tutor_sessions (user_id, course_id, topic) VALUES ('${tag}-u', NULL, 'kept')`);

      await q(MIGRATION);

      expect(await present(q)).toEqual(["tutor_sessions"]);
      expect(await tutorKeys(q)).toEqual([]);
      const col = await q(`SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'tutor_sessions' AND column_name = 'course_id'`);
      expect(col).toEqual([{ data_type: "integer" }]);
      expect((await q(`SELECT topic FROM tutor_sessions`))).toEqual([{ topic: "kept" }]);

      // Idempotent: the tables are absent now, and the release must not fail on that.
      await q(MIGRATION);
      expect(await present(q)).toEqual(["tutor_sessions"]);
    });
  });

  it("an unknown foreign key into courses leaves all three in place", async () => {
    await inScratch("dependent", async (q) => {
      await build(q);
      await q(`CREATE TABLE stray_ref (id serial PRIMARY KEY, course_id integer REFERENCES courses(id))`);

      await q(MIGRATION);

      expect(await present(q)).toEqual([...COURSE_TABLES, "stray_ref", "tutor_sessions"].sort());
      expect(await tutorKeys(q)).toEqual(["tutor_sessions_course_id_courses_id_fk"]);
    });
  });

  it("the release path (scripts/migrate.mjs) runs the same body as the file", () => {
    const migrate = fs.readFileSync(path.join(ROOT, "scripts/migrate.mjs"), "utf8");
    const body = (s: string) => {
      const m = s.match(/DO \$mig0328\$[\s\S]*?END \$mig0328\$;/);
      expect(m, "0328 DO block not found").not.toBeNull();
      return m![0];
    };
    expect(body(migrate)).toBe(body(MIGRATION));
    expect(migrate).toContain("-- destructive-reviewed: drops the three Academy course tables only when all three are empty");
  });
});
