/**
 * A database backup is a backup only once it is off the machine.
 *
 * `runDbBackup` used to report `success: true` when the S3 upload failed or no
 * bucket was set: `uploadToS3` swallowed the error and returned `local:<path>`,
 * the caller deleted that file, and nobody was paged. And the production image
 * had no `pg_dump` at all. These tests drive the REAL upload path (only the S3
 * client and the dump step are replaced) and the real tool lookup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

type PutInput = { Bucket: string; Key: string; Body: unknown; ContentLength?: number };
const s3 = vi.hoisted(() => ({
  send: vi.fn(async (_cmd: unknown): Promise<unknown> => ({})),
  /** Each PUT as the job built it, plus the bytes its Body stream names (read here, from the file the stream is open on). */
  puts: [] as Array<PutInput & { content: Buffer | null; inode: number | null }>,
}));
const alerts = vi.hoisted(() => ({ raise: vi.fn(async (_a: unknown) => undefined) }));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = s3.send;
  },
  PutObjectCommand: class {
    constructor(readonly input: PutInput) {
      // Read what the Body stream is open on — positionally, from its own
      // descriptor, so the stream's file position is left untouched.
      const fd = (input.Body as { fd?: unknown } | null)?.fd;
      let content: Buffer | null = null;
      let inode: number | null = null;
      if (typeof fd === "number") {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const nodeFs = require("node:fs") as typeof import("node:fs");
        const st = nodeFs.fstatSync(fd);
        inode = st.ino;
        content = Buffer.alloc(st.size);
        nodeFs.readSync(fd, content, 0, content.length, 0);
      }
      s3.puts.push({ ...input, content, inode });
    }
  },
}));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: alerts.raise }));
vi.mock("../../server/utils/log", () => ({ log: vi.fn() }));

import { runDbBackup } from "../../server/jobs/dbBackup";

// AWS documents 5 GiB as the largest object one PutObject may carry. Pinned here
// independently of the module's private constant, so a wrong limit there fails this test.
const S3_SINGLE_PUT_MAX_BYTES = 5 * 1024 * 1024 * 1024;
import { BACKUP_MANIFEST_FORMAT, BACKUP_MANIFEST_SUFFIX, type BackupManifest } from "../../server/jobs/backupManifest";
import { pgMajorFromVersionNum, resolvePgClientTool } from "../../server/utils/pgClientTools";

const ENV = ["DB_BACKUP_S3_BUCKET", "AWS_REGION"] as const;
const saved: Record<string, string | undefined> = {};
let written: string[] = [];

const MANIFEST: BackupManifest = {
  format: BACKUP_MANIFEST_FORMAT,
  takenAt: "2026-12-06T03:00:00.000Z",
  serverMajor: 16,
  counts: { organizations: 3, leads: 40, properties: 12, deals: 5, financial_ledger: null },
};

/** A dump step that writes real bytes where the job asked for them, and says what they hold. */
const dumpWriting = (content: string) => async (outputPath: string) => {
  written.push(outputPath);
  fs.writeFileSync(outputPath, content);
  return MANIFEST;
};

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  s3.send.mockReset();
  s3.send.mockResolvedValue({});
  s3.puts.length = 0;
  alerts.raise.mockClear();
  written = [];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("runDbBackup — shipped off the machine, or failed", () => {
  it("a successful upload is the only success, and it names the S3 object", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const r = await runDbBackup({ dump: dumpWriting("-- dump\nCREATE TABLE t ();\n") });
    expect(r.success).toBe(true);
    expect(r.destination).toMatch(/^s3:\/\/synthetic-bucket\/database-backups\/\d{4}\/acreos-backup-.*\.sql$/);
    // The manifest lands first, beside the dump; then the dump.
    expect(s3.puts.map((p) => p.Key)).toEqual([expect.stringMatching(/\.sql\.manifest\.json$/), expect.stringMatching(/\.sql$/)]);
    expect(s3.puts[0].Key).toBe(s3.puts[1].Key + BACKUP_MANIFEST_SUFFIX);
    expect(JSON.parse(String(s3.puts[0].content))).toEqual(MANIFEST);
    expect(String(s3.puts[1].content)).toContain("CREATE TABLE t");
    expect(alerts.raise).not.toHaveBeenCalled();
  });

  it("the dump is STREAMED from disk with its exact length, never read whole into memory (K3 sizing note, 2026-12-08)", async () => {
    // The defect: `Body: fs.readFileSync(dump)` held a ~497 MB staging dump in
    // memory — not viable on a ~1 GB machine. A buffer, a Readable.from(buffer)
    // or any stream not open on the dump file itself fails here.
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const body = "-- dump\nCREATE TABLE t ();\n";
    let dumpInode = -1;
    const r = await runDbBackup({
      dump: async (outputPath: string) => {
        const m = await dumpWriting(body)(outputPath);
        dumpInode = fs.statSync(outputPath).ino;
        return m;
      },
    });
    expect(r.success).toBe(true);
    const dumpPut = s3.puts[1];
    expect(dumpPut.Body).toBeInstanceOf(fs.ReadStream);
    // The stream is open on the dump file itself (same inode), not on a copy.
    expect(dumpPut.inode).toBe(dumpInode);
    expect(Buffer.isBuffer(dumpPut.Body)).toBe(false);
    expect(dumpPut.ContentLength).toBe(Buffer.byteLength(body));
    expect(dumpPut.content?.equals(Buffer.from(body))).toBe(true);
    // The stream is closed once the PUT settles, so no descriptor outlives the job.
    expect((dumpPut.Body as fs.ReadStream).destroyed).toBe(true);
  });

  it("a dump past S3's single-PUT limit is refused by name, never sent to fail generically", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const r = await runDbBackup({
      dump: async (outputPath: string) => {
        written.push(outputPath);
        fs.writeFileSync(outputPath, "-- dump\n");
        fs.truncateSync(outputPath, S3_SINGLE_PUT_MAX_BYTES + 1); // sparse: no real disk spent
        return MANIFEST;
      },
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/exceeds the single-PUT limit \(5368709120\).* must move to multipart/);
    expect(s3.puts.map((p) => p.Key)).toEqual([expect.stringMatching(/\.manifest\.json$/)]);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(written[0])).toBe(false);
  });

  it("the dump is written inside a private directory, never at a guessable path in the shared temp dir", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    let dirMode = -1;
    const r = await runDbBackup({
      dump: async (outputPath: string) => {
        written.push(outputPath);
        dirMode = fs.statSync(path.dirname(outputPath)).mode & 0o777;
        fs.writeFileSync(outputPath, "-- dump\n");
        return MANIFEST;
      },
    });
    expect(r.success).toBe(true);
    const dir = path.dirname(written[0]);
    expect(dir).not.toBe(path.resolve(os.tmpdir()));
    expect(path.basename(dir)).toMatch(/^acreos-backup-.{6}$/);
    if (process.platform !== "win32") expect(dirMode).toBe(0o700);
    expect(fs.existsSync(dir), "the private directory is removed with everything in it").toBe(false);
  });

  it("a manifest that does not land is a FAILED backup, and its dump is never uploaded (data audit D-6(d))", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    s3.send.mockRejectedValueOnce(new Error("SlowDown"));
    const r = await runDbBackup({ dump: dumpWriting("-- dump\n") });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/\.manifest\.json failed: SlowDown/);
    expect(s3.puts).toHaveLength(1); // the manifest attempt only
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(written[0])).toBe(false);
    expect(fs.existsSync(written[0] + BACKUP_MANIFEST_SUFFIX)).toBe(false);
  });

  it("a dump step that returns no manifest is a failed backup — the restore could not be held to its counts", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const r = await runDbBackup({
      dump: (async (outputPath: string) => {
        fs.writeFileSync(outputPath, "-- dump\n");
      }) as never,
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/no manifest/);
    expect(s3.send).not.toHaveBeenCalled();
  });

  it("a failed upload is a FAILED backup: not success, the founder is paged, nothing claims a destination", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    s3.send.mockRejectedValue(new Error("AccessDenied"));
    const r = await runDbBackup({ dump: dumpWriting("-- dump\n") });
    expect(r.success).toBe(false);
    expect(r.destination).toBeUndefined();
    expect(r.error).toMatch(/upload to s3:\/\/synthetic-bucket\/.* failed: AccessDenied/);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(alerts.raise.mock.calls[0][0]).toMatchObject({ severity: "critical", source: "dbBackup" });
    // The dump is not left on the container's disk either way.
    expect(written).toHaveLength(1);
    expect(fs.existsSync(written[0])).toBe(false);
  });

  it("no bucket is a FAILED backup too — a file on this machine is never reported as one", async () => {
    delete process.env.DB_BACKUP_S3_BUCKET;
    const r = await runDbBackup({ dump: dumpWriting("-- dump\n") });
    expect(r.success).toBe(false);
    expect(r.destination).toBeUndefined();
    expect(r.error).toMatch(/DB_BACKUP_S3_BUCKET is not set/);
    expect(s3.send).not.toHaveBeenCalled();
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r)).not.toContain("local:");
  });

  it("an empty dump is not a backup, and is never uploaded", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const r = await runDbBackup({ dump: dumpWriting("") });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/empty file/);
    expect(s3.send).not.toHaveBeenCalled();
    expect(alerts.raise).toHaveBeenCalledTimes(1);
  });

  it("a dump step that throws is a failed backup with a page", async () => {
    process.env.DB_BACKUP_S3_BUCKET = "synthetic-bucket";
    const r = await runDbBackup({
      dump: async () => {
        throw new Error("no pg_dump for PostgreSQL 16 on this machine");
      },
    });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/no pg_dump for PostgreSQL 16/);
    expect(alerts.raise).toHaveBeenCalledTimes(1);
  });
});

describe("resolvePgClientTool — the server's major version, or a refusal", () => {
  const probeOf = (table: Record<string, string>) => async (candidate: string) => table[candidate] ?? null;

  it("reads the versions it is given", () => {
    expect(pgMajorFromVersionNum("160004")).toBe(16);
    expect(pgMajorFromVersionNum(170002)).toBe(17);
    expect(() => pgMajorFromVersionNum("")).toThrow(/could not read/);
    expect(() => pgMajorFromVersionNum("16.4")).toThrow(/could not read/);
  });

  it("reads a program's major from its own --version line, and treats an unreadable answer as absent", async () => {
    const at = "/usr/lib/postgresql/16/bin/pg_dump";
    expect(await resolvePgClientTool("pg_dump", 16, { env: {}, probe: async (c) => (c === at ? "pg_dump (PostgreSQL) 16.4 (Debian 16.4-1.pgdg120+1)" : null) })).toBe(at);
    const p17 = "/usr/lib/postgresql/17/bin/psql";
    expect(await resolvePgClientTool("psql", 17, { env: {}, probe: async (c) => (c === p17 ? "psql (PostgreSQL) 17.2" : null) })).toBe(p17);
    const err = await resolvePgClientTool("pg_dump", 16, { env: {}, probe: async () => "bash: pg_dump: command not found" }).catch((e) => e);
    expect(String(err.message)).toMatch(/found none/);
  });

  it("picks the versioned install of the server's major, even when PATH holds a newer one", async () => {
    const tool = await resolvePgClientTool("pg_dump", 16, {
      env: {},
      probe: probeOf({
        "/usr/lib/postgresql/16/bin/pg_dump": "pg_dump (PostgreSQL) 16.9",
        pg_dump: "pg_dump (PostgreSQL) 17.2",
      }),
    });
    expect(tool).toBe("/usr/lib/postgresql/16/bin/pg_dump");
  });

  it("accepts the PATH program only when its major matches", async () => {
    const probe = probeOf({ pg_dump: "pg_dump (PostgreSQL) 16.9" });
    expect(await resolvePgClientTool("pg_dump", 16, { env: {}, probe })).toBe("pg_dump");
  });

  it("REFUSES a client of another major, and names the package to install", async () => {
    const probe = probeOf({ pg_dump: "pg_dump (PostgreSQL) 17.2", "/usr/lib/postgresql/15/bin/pg_dump": "pg_dump (PostgreSQL) 15.8" });
    const err = await resolvePgClientTool("pg_dump", 16, { env: {}, probe }).catch((e) => e);
    expect(err.name).toBe("PgClientToolMissingError");
    expect(String(err.message)).toMatch(/no pg_dump for PostgreSQL 16/);
    expect(String(err.message)).toMatch(/Install postgresql-client-16/);
    expect(String(err.message)).toMatch(/pg_dump is 17/);
  });

  it("refuses when there is no client at all (the production image before this change)", async () => {
    const err = await resolvePgClientTool("psql", 16, { env: {}, probe: async () => null }).catch((e) => e);
    expect(err.name).toBe("PgClientToolMissingError");
    expect(String(err.message)).toMatch(/found none/);
  });

  it("PG_CLIENT_BIN_DIR is tried first, and still has to match", async () => {
    const env = { PG_CLIENT_BIN_DIR: "/opt/pg/bin/" };
    const ok = await resolvePgClientTool("pg_dump", 16, { env, probe: probeOf({ "/opt/pg/bin/pg_dump": "pg_dump (PostgreSQL) 16.1" }) });
    expect(ok).toBe("/opt/pg/bin/pg_dump");
    const err = await resolvePgClientTool("pg_dump", 16, { env, probe: probeOf({ "/opt/pg/bin/pg_dump": "pg_dump (PostgreSQL) 15.1" }) }).catch((e) => e);
    expect(err.name).toBe("PgClientToolMissingError");
  });
});

describe("the image carries the clients, and CI runs them in the image", () => {
  const ROOT = path.resolve(__dirname, "../..");
  /** Dockerfile instructions with comment lines dropped and continuations joined. */
  const dockerInstructions = fs
    .readFileSync(path.join(ROOT, "Dockerfile"), "utf8")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n")
    .replace(/\\\n/g, " ");
  const majorsArg = /^ARG PG_CLIENT_MAJORS="([0-9 ]+)"$/m.exec(dockerInstructions);
  const majors = (majorsArg?.[1] ?? "").split(/\s+/).filter(Boolean);

  it("the runtime stage installs a client package per declared major", () => {
    expect(majors.length).toBeGreaterThan(0);
    // The runtime stage is the LAST stage: everything after the final FROM.
    const runtime = dockerInstructions.slice(dockerInstructions.lastIndexOf("\nFROM "));
    expect(runtime).toContain(majorsArg![0]);
    const install = runtime.split("\n").find((l) => l.startsWith("RUN ") && l.includes("postgresql-client-"));
    expect(install, "no RUN in the runtime stage installs postgresql-client-*").toBeTruthy();
    expect(install).toMatch(/for major in \$\{PG_CLIENT_MAJORS\}; do apt-get install [^;]*"postgresql-client-\$\{major\}" \|\| exit 1; done/);
  });

  it("ci.yml runs pg_dump and psql of exactly those majors inside the image it built, and the step can fail the job", () => {
    const ci = yaml.load(fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string; uses?: string; with?: Record<string, unknown>; "continue-on-error"?: unknown; if?: unknown }> }>;
    };
    const steps = ci.jobs.build.steps;
    const buildIdx = steps.findIndex((s) => String(s.uses ?? "").startsWith("docker/build-push-action@"));
    expect(buildIdx).toBeGreaterThanOrEqual(0);
    // Without load:true the image never reaches the runner's Docker and the
    // next step would be running nothing.
    expect(steps[buildIdx].with?.load).toBe(true);
    const tag = String(steps[buildIdx].with?.tags);
    const runIdx = steps.findIndex((s) => typeof s.run === "string" && s.run.includes("docker run") && s.run.includes("/usr/lib/postgresql/"));
    expect(runIdx).toBeGreaterThan(buildIdx);
    const step = steps[runIdx];
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.if).toBeUndefined();
    const run = step.run!;
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain(`"${tag}"`);
    const loop = /for major in ([0-9 ]+); do/.exec(run);
    expect(loop?.[1].trim().split(/\s+/)).toEqual(majors);
    expect(run).toMatch(/for tool in pg_dump psql; do/);
    expect(run).toMatch(/grep -Eq [^\n]* \|\| \{ [^\n]*exit 1; \}/);
  });
});
