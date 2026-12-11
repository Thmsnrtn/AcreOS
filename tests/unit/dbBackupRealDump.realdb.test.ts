/**
 * The backup job against a REAL database and the REAL client programs on this
 * machine: the server is asked its version, the pg_dump of that major is
 * found, it runs with credentials in the environment, and what reaches the
 * uploader is a real dump of this schema. Only the S3 client is replaced.
 *
 * A mock cannot show any of that — the defect this guards was that the
 * program did not exist where the job ran.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dbBackupRealDump.realdb.test.ts");

const s3 = vi.hoisted(() => ({ bodies: [] as Buffer[] }));
// The uploader streams the dump from disk (PutObject with a ReadStream Body),
// so the fake S3 consumes the Body the way the SDK does — inside send(),
// while the job still holds the file open — and records the bytes it got.
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    async send(cmd: { input: { Body: unknown } }) {
      const body = cmd.input.Body;
      if (typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array) {
        s3.bodies.push(Buffer.from(body as Uint8Array));
      } else {
        const chunks: Buffer[] = [];
        for await (const c of body as AsyncIterable<Buffer | string>) chunks.push(Buffer.from(c));
        s3.bodies.push(Buffer.concat(chunks));
      }
      return {};
    }
  },
  PutObjectCommand: class {
    input: { Body: unknown };
    constructor(input: { Body: unknown }) {
      this.input = input;
    }
  },
}));
const alerts = vi.hoisted(() => ({ raise: vi.fn(async (_a: unknown) => undefined) }));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: alerts.raise }));
vi.mock("../../server/utils/log", () => ({ log: vi.fn() }));

describe.runIf(realDbAvailable)("runDbBackup — real server, real pg_dump", () => {
  const savedBucket = process.env.DB_BACKUP_S3_BUCKET;

  afterAll(async () => {
    if (savedBucket === undefined) delete process.env.DB_BACKUP_S3_BUCKET;
    else process.env.DB_BACKUP_S3_BUCKET = savedBucket;
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("dumps the connected database with the client of the server's own major version", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { pgMajorFromVersionNum, resolvePgClientTool } = await import("../../server/utils/pgClientTools");
    const { execFileSync } = await import("node:child_process");

    const res = await db.execute(sql`show server_version_num`);
    const serverMajor = pgMajorFromVersionNum(
      String((res as unknown as { rows: Array<Record<string, unknown>> }).rows[0].server_version_num),
    );
    // The lookup, against this machine's real programs.
    const pgDump = await resolvePgClientTool("pg_dump", serverMajor);
    expect(execFileSync(pgDump, ["--version"]).toString()).toMatch(new RegExp(`\\(PostgreSQL\\) ${serverMajor}\\.`));

    const { runDbBackup } = await import("../../server/jobs/dbBackup");
    const r = await runDbBackup();
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(r.destination).toMatch(/^s3:\/\/synthetic-bucket\//);
    expect(alerts.raise).not.toHaveBeenCalled();

    // The manifest lands first, then the dump (data audit D-6(d)).
    expect(s3.bodies).toHaveLength(2);
    const manifest = JSON.parse(s3.bodies[0].toString("utf8"));
    expect(manifest.format).toBe("acreos-backup-manifest/1");
    expect(manifest.serverMajor).toBe(serverMajor);
    expect(typeof manifest.counts.organizations).toBe("number");
    const dump = s3.bodies[1].toString("utf8");
    expect(r.sizeBytes).toBe(s3.bodies[1].length);
    expect(dump).toContain("PostgreSQL database dump");
    // A dump of THIS schema, not an empty database's preamble.
    expect(dump).toMatch(/CREATE TABLE public\.organizations \(/);
    expect(dump).toMatch(/CREATE TABLE public\.notes \(/);
    // --no-owner / --no-acl: nothing role-specific to fail a restore elsewhere.
    expect(dump).not.toMatch(/^ALTER TABLE .* OWNER TO /m);
    // The connection password is in the child's environment, never in the dump.
    const password = new URL(process.env.DATABASE_URL!).password;
    if (password.length >= 8) expect(dump).not.toContain(password);
  }, 180_000);

  it("the dump and its manifest are one snapshot: a row written between them is in neither, and a restore reproduces the counts exactly", async () => {
    const pg = (await import("pg")).default;
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { pgMajorFromVersionNum, resolvePgClientTool } = await import("../../server/utils/pgClientTools");
    const { pgEnvFromDatabaseUrl } = await import("../../server/utils/pgEnv");
    const { dumpWithManifest } = await import("../../server/jobs/dbBackup");
    const { compareRestoreToManifest } = await import("../../server/jobs/backupManifest");

    const url = process.env.DATABASE_URL!;
    const tag = `d6d${Date.now().toString(36)}`;
    const scratch = `${tag}_restore`;
    const out = path.join(os.tmpdir(), `${tag}.sql`);
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    let insertedId = 0;
    try {
      const manifest = await dumpWithManifest(out, {
        // Written AFTER the snapshot, BEFORE pg_dump starts: in live, in neither the counts nor the dump.
        afterSnapshot: async () => {
          const ins = await admin.query(`INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id`, [tag, `${tag}-o`]);
          insertedId = Number(ins.rows[0].id);
        },
      });
      expect(insertedId).toBeGreaterThan(0);
      // The row written between snapshot and dump is judged by ITS OWN identity, never by a
      // whole-table count: other realdb files share this database and write organizations
      // concurrently, so `live count == manifest + 1` failed whenever one of them did.
      // It is live, and it is absent from the dump text and (below) from the restore.
      expect(Number((await admin.query(`SELECT count(*)::bigint AS c FROM organizations WHERE id = $1`, [insertedId])).rows[0].c)).toBe(1);
      expect(fs.readFileSync(out, "utf8")).not.toContain(tag);

      const major = pgMajorFromVersionNum(
        String(((await db.execute(sql`show server_version_num`)) as unknown as { rows: Array<Record<string, unknown>> }).rows[0].server_version_num),
      );
      const psql = await resolvePgClientTool("psql", major);
      await admin.query(`CREATE DATABASE "${scratch}"`);
      execFileSync(psql, ["-q", "-v", "ON_ERROR_STOP=0", "-f", out], { env: { ...process.env, ...pgEnvFromDatabaseUrl(url, scratch) }, stdio: "ignore" });

      const target = new URL(url);
      target.pathname = `/${scratch}`;
      const restoredDb = new pg.Client({ connectionString: target.toString() });
      await restoredDb.connect();
      const restored: Array<{ table: string; restored: number | null }> = [];
      let lateRowRestored = -1;
      try {
        lateRowRestored = Number((await restoredDb.query(`SELECT count(*)::bigint AS c FROM organizations WHERE slug = $1`, [tag])).rows[0].c);
        for (const table of Object.keys(manifest.counts)) {
          const present = (await restoredDb.query("SELECT to_regclass($1) IS NOT NULL AS present", [`public."${table}"`])).rows[0].present === true;
          restored.push({ table, restored: present ? Number((await restoredDb.query(`SELECT count(*)::bigint AS c FROM "${table}"`)).rows[0].c) : null });
        }
      } finally {
        await restoredDb.end();
      }
      // In neither: the restore (exactly the manifest's counts, asserted next) does not hold it.
      expect(lateRowRestored).toBe(0);
      const verdict = compareRestoreToManifest(manifest, restored);
      expect(verdict.tables.filter((t) => !t.ok)).toEqual([]);
      // Not vacuous: the restore really holds the schema's rows.
      expect(restored.find((r) => r.table === "organizations")?.restored).toBe(manifest.counts.organizations);
    } finally {
      if (insertedId) await admin.query(`DELETE FROM organizations WHERE id = $1`, [insertedId]).catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch(() => undefined);
      await admin.end();
      try { fs.unlinkSync(out); } catch { /* tmp */ }
    }
  }, 300_000);
});
