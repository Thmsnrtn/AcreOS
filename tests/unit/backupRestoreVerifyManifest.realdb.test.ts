/**
 * The weekly restore proof holds a restore to its backup's OWN manifest —
 * against a REAL database, a REAL dump and the REAL psql restore. Only S3 is
 * replaced (it serves the dump and manifest this test made).
 *
 * Data audit D-6(d) (#1099): the proof compared a restore with LIVE production
 * within 20%. The pure comparison is unit-tested in backupManifest.test.ts;
 * this proves the job actually uses it — an exact manifest verifies, a
 * manifest one lead off fails and pages, and a backup from before manifests
 * falls back to live counts, saying so.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("backupRestoreVerifyManifest.realdb.test.ts");

const store = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  /** A listed Size that differs from the bytes served — a short download. */
  listedSize: new Map<string, number>(),
  /** Keys whose whole body was pulled into memory (transformToByteArray). */
  buffered: [] as string[],
}));
vi.mock("@aws-sdk/client-s3", async () => {
  const { Readable } = await import("node:stream");
  class ListObjectsV2Command { constructor(readonly input: { Prefix: string }) {} }
  class GetObjectCommand { constructor(readonly input: { Key: string }) {} }
  class S3Client {
    async send(cmd: unknown) {
      if (cmd instanceof ListObjectsV2Command) {
        return { Contents: [...store.objects.entries()].map(([Key, b]) => ({ Key, Size: store.listedSize.get(Key) ?? b.length, LastModified: new Date("2026-12-06T03:00:00Z") })) };
      }
      if (cmd instanceof GetObjectCommand) {
        const key = cmd.input.Key;
        const b = store.objects.get(key);
        if (!b) throw Object.assign(new Error("The specified key does not exist."), { name: "NoSuchKey" });
        // As the Node SDK serves it: a Readable carrying the SDK's
        // transform helpers. Using the whole-body helper is recorded.
        const chunks = [];
        for (let i = 0; i < b.length; i += 64 * 1024) chunks.push(b.subarray(i, i + 64 * 1024));
        return {
          Body: Object.assign(Readable.from(chunks), {
            transformToByteArray: async () => { store.buffered.push(key); return new Uint8Array(b); },
            transformToString: async () => b.toString("utf8"),
          }),
        };
      }
      throw new Error("unexpected S3 command");
    }
  }
  return { S3Client, ListObjectsV2Command, GetObjectCommand };
});
const alerts = vi.hoisted(() => ({ raise: vi.fn(async (_a: unknown) => undefined) }));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: alerts.raise }));
vi.mock("../../server/utils/log", () => ({ log: vi.fn() }));

const KEY = `database-backups/2026/acreos-backup-d6d-${Date.now().toString(36)}.sql`;
const ENV = { DB_BACKUP_S3_BUCKET: "synthetic-bucket", AWS_ACCESS_KEY_ID: "synthetic", AWS_SECRET_ACCESS_KEY: "synthetic" };
const saved: Record<string, string | undefined> = {};

describe.runIf(realDbAvailable)("backup restore proof — held to the backup's own manifest (data audit D-6(d))", () => {
  let dump: Buffer;
  let manifestText: string;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { dumpWithManifest } = await import("../../server/jobs/dbBackup");
    const out = path.join(os.tmpdir(), `d6d-verify-${Date.now()}.sql`);
    const manifest = await dumpWithManifest(out);
    dump = fs.readFileSync(out);
    fs.unlinkSync(out);
    manifestText = JSON.stringify(manifest);
    expect(typeof manifest.counts.leads).toBe("number");
  }, 300_000);

  afterAll(async () => {
    for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    const { db, pool } = await import("../../server/db");
    const { backupVerified } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.delete(backupVerified).where(eq(backupVerified.backupKey, KEY)).catch(() => undefined);
    await pool.end();
  });

  const run = async (objects: Record<string, Buffer>, listedSize: Record<string, number> = {}) => {
    store.objects = new Map(Object.entries(objects));
    store.listedSize = new Map(Object.entries(listedSize));
    store.buffered = [];
    alerts.raise.mockClear();
    const { runBackupRestoreVerification } = await import("../../server/jobs/backupRestoreVerify");
    return runBackupRestoreVerification();
  };

  it("an exact manifest verifies, on the manifest basis", async () => {
    const r = await run({ [KEY]: dump, [KEY + ".manifest.json"]: Buffer.from(manifestText) });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ status: "verified", basis: "manifest", backupKey: KEY });
    expect(alerts.raise).not.toHaveBeenCalled();
    // The dump was streamed to disk, never pulled whole into memory (K3
    // sizing note, 2026-12-08: ~497 MB on staging, held twice over).
    expect(store.buffered).not.toContain(KEY);
  }, 300_000);

  it("a download shorter than the object S3 lists FAILS and pages — a truncated dump is not restored", async () => {
    const r = await run(
      { [KEY]: dump, [KEY + ".manifest.json"]: Buffer.from(manifestText) },
      { [KEY]: dump.length + 1 },
    );
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/download is incomplete/);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("a manifest one lead off FAILS and pages — the live-tolerance proof would have passed it", async () => {
    const m = JSON.parse(manifestText);
    m.counts.leads = Number(m.counts.leads) + 1;
    const r = await run({ [KEY]: dump, [KEY + ".manifest.json"]: Buffer.from(JSON.stringify(m)) });
    expect(r).toMatchObject({ status: "failed", basis: "manifest" });
    expect(JSON.stringify(r.tables)).toMatch(/leads/);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
  }, 300_000);

  it("a backup from before manifests is held to live counts, and says so", async () => {
    // The live counts are read from a database other test files write to at
    // the same time (CI runs them in parallel), so whether live has drifted
    // past tolerance since the dump is not this test's to decide: a run saw 0
    // deals in the dump and 5 live, and the job rightly failed it. What IS
    // fixed: the restore is real (every restored count is the dump's own,
    // exact), the comparison is against live (each live count is a number,
    // not the manifest's), and the verdict is the verdict of that comparison.
    const r = await run({ [KEY]: dump });
    expect(r.error).toBeUndefined();
    expect(r.basis).toBe("live");
    const manifest = JSON.parse(manifestText) as { counts: Record<string, number | null> };
    const { compareCrownJewelCounts } = await import("../../server/jobs/backupRestoreVerify");
    type LiveCheck = ReturnType<typeof compareCrownJewelCounts>["tables"][number];
    const all = r.tables ?? [];
    const tables = all.filter((t): t is LiveCheck => "prodCount" in t);
    expect(tables).toHaveLength(all.length); // every row is a live comparison
    expect(tables.map((t) => t.table).sort()).toEqual(Object.keys(manifest.counts).sort());
    for (const t of tables) {
      expect(t.scratchCount, t.table).toBe(manifest.counts[t.table]);
      expect(typeof t.prodCount, t.table).toBe("number");
    }
    const recomputed = compareCrownJewelCounts(tables.map(({ table, prodCount, scratchCount }) => ({ table, prodCount, scratchCount })));
    expect(r.status).toBe(recomputed.ok ? "verified" : "failed");
    expect(alerts.raise).toHaveBeenCalledTimes(recomputed.ok ? 0 : 1);
  }, 300_000);
  // The live rule itself (an empty restore of a live table fails; drift past
  // tolerance fails) is pinned deterministically in backupRestoreVerify.test.ts.
});
