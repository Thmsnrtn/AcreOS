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
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    async send() {
      return {};
    }
  },
  PutObjectCommand: class {
    constructor(input: { Body: Buffer }) {
      s3.bodies.push(input.Body);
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

    expect(s3.bodies).toHaveLength(1);
    const dump = s3.bodies[0].toString("utf8");
    expect(r.sizeBytes).toBe(s3.bodies[0].length);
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
});
