/**
 * The launch-readiness backup item reads the NEWEST real proof from
 * `backup_verified`, ignores rows that are not proofs, and evaluates the job
 * registry's own config predicate — against a real Postgres.
 *
 * Rows are dated in 2099 so they are the newest in a shared database, and
 * `now` is passed explicitly beside them; every row this file writes is
 * deleted by key afterwards.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("backupProofOnLaunchReadiness.realdb.test.ts");

const KEY = "test/backupProofOnLaunchReadiness";
const NOW = new Date("2099-06-20T12:00:00Z");
const at = (iso: string) => new Date(iso);

describe.runIf(realDbAvailable)("loadBackupReadinessItem against real backup_verified rows", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let load: typeof import("../../server/services/backupReadiness").backupReadiness.load;
  const ENV = { DB_BACKUP_S3_BUCKET: "test-bucket", AWS_ACCESS_KEY_ID: "test-id", AWS_SECRET_ACCESS_KEY: "test-secret" };
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ backupReadiness: { load } } = await import("../../server/services/backupReadiness"));
    for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  });

  const clear = () => db.delete(schema.backupVerified).where(orm.like(schema.backupVerified.backupKey, `${KEY}%`));
  afterEach(clear);
  afterAll(async () => {
    await clear();
    for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const insert = (status: string, verifiedAt: Date, extra: { error?: string; maxDriftPct?: number } = {}) =>
    db.insert(schema.backupVerified).values({
      backupKey: `${KEY}/${status}/${verifiedAt.toISOString()}`,
      status,
      verifiedAt,
      error: extra.error ?? null,
      maxDriftPct: extra.maxDriftPct ?? null,
    });

  it("the newest proof wins: an older pass under a newer failure reads as failed", async () => {
    await insert("verified", at("2099-06-12T05:00:00Z"), { maxDriftPct: 0.1 });
    await insert("failed", at("2099-06-19T05:00:00Z"), { error: "restore exited 1" });
    const item = await load(NOW);
    expect(item.status).toBe("incomplete");
    expect(item.description).toContain("FAILED on 2099-06-19");
    expect(item.helpText).toContain("restore exited 1");
  });

  it("a newer pass over an older failure reads as complete", async () => {
    await insert("failed", at("2099-06-12T05:00:00Z"), { error: "old" });
    await insert("verified", at("2099-06-19T05:00:00Z"), { maxDriftPct: 0.5 });
    const item = await load(NOW);
    expect(item.status).toBe("complete");
    expect(item.description).toContain("2099-06-19");
  });

  it("a newer skipped_config row is not a proof and does not hide the real one", async () => {
    await insert("verified", at("2099-06-18T05:00:00Z"), { maxDriftPct: 0.2 });
    await insert("skipped_config", at("2099-06-19T05:00:00Z"));
    const item = await load(NOW);
    expect(item.status).toBe("complete");
    expect(item.description).toContain("2099-06-18");
  });

  it("a stale pass reads as stopped", async () => {
    await insert("verified", at("2099-06-01T05:00:00Z"));
    const item = await load(NOW);
    expect(item.status).toBe("incomplete");
    expect(item.description).toMatch(/has stopped running/);
  });

  it("config missing wins over any proof (the registry's predicate, read live)", async () => {
    await insert("verified", at("2099-06-19T05:00:00Z"));
    const keep = process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    try {
      const item = await load(NOW);
      expect(item.status).toBe("incomplete");
      expect(item.helpText).toMatch(/AWS credentials unset/);
    } finally {
      process.env.AWS_SECRET_ACCESS_KEY = keep;
    }
  });
});
