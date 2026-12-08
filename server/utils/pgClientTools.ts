/**
 * pgClientTools.ts — find the PostgreSQL client program that matches the
 * server, or refuse.
 *
 * The backup job shells out to `pg_dump`, and the weekly restore proof to
 * `psql`. Two things went wrong with a bare program name:
 *
 *   1. The production image carried no PostgreSQL client at all, so the job
 *      could not have produced a backup on the day its bucket was provisioned.
 *   2. A client of another major version is how a backup becomes one that
 *      cannot be restored (2026-10-26: a pg_restore 17 wrote a setting
 *      PostgreSQL 16 does not have). `scripts/lib/pg-client-for-server.sh`
 *      already holds this rule for the shell scripts; this is the same rule
 *      for the job that runs in production.
 *
 * So the program is chosen BY the server's major version. A missing match is
 * an error that names the package to install — never a fallback to whatever
 * `PATH` happens to hold.
 *
 * Dependency-free on purpose (no db import): the caller passes the server's
 * `server_version_num`, and tests drive the lookup with injected probes.
 */
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export type PgClientTool = "pg_dump" | "psql" | "pg_restore";

/** `server_version_num` (e.g. 160004) → the major version (16). */
export function pgMajorFromVersionNum(versionNum: string | number): number {
  const n = Number(versionNum);
  if (!Number.isInteger(n) || n < 100000) {
    throw new Error(`could not read the PostgreSQL server version (got '${String(versionNum)}')`);
  }
  return Math.floor(n / 10000);
}

/** `pg_dump (PostgreSQL) 16.4 (Debian 16.4-1.pgdg120+1)` → 16; null when unreadable. */
function pgMajorFromToolVersion(versionOutput: string): number | null {
  const m = /\(PostgreSQL\)\s+(\d+)/.exec(versionOutput);
  return m ? Number(m[1]) : null;
}

/**
 * Where to look, in order. The versioned directory is where Debian's
 * `postgresql-client-<major>` packages install side by side; the bare name
 * (resolved on PATH) is last and only accepted when its major matches.
 */
function pgToolCandidates(tool: PgClientTool, major: number, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.PG_CLIENT_BIN_DIR) out.push(`${env.PG_CLIENT_BIN_DIR.replace(/\/+$/, "")}/${tool}`);
  out.push(`/usr/lib/postgresql/${major}/bin/${tool}`);
  out.push(`/usr/pgsql-${major}/bin/${tool}`);
  out.push(tool);
  return out;
}

class PgClientToolMissingError extends Error {
  constructor(
    readonly tool: PgClientTool,
    readonly serverMajor: number,
    readonly seen: Array<{ candidate: string; major: number | null }>,
  ) {
    const found = seen.filter((s) => s.major !== null).map((s) => `${s.candidate} is ${s.major}`);
    super(
      `no ${tool} for PostgreSQL ${serverMajor} on this machine (the server is ${serverMajor}; ` +
        `${found.length > 0 ? `found: ${found.join(", ")}` : "found none"}). ` +
        `Install postgresql-client-${serverMajor}. A client of another major version is not used: ` +
        `it can write a backup the server cannot restore.`,
    );
    this.name = "PgClientToolMissingError";
  }
}

/** Runs `<candidate> --version`; null when the program is absent or will not run. */
export type PgToolVersionProbe = (candidate: string) => Promise<string | null>;

const defaultProbe: PgToolVersionProbe = async (candidate) => {
  try {
    const { stdout } = await execFileAsync(candidate, ["--version"], { timeout: 10_000 });
    return stdout;
  } catch {
    return null;
  }
};

/**
 * The path (or PATH name) of `tool` whose major version equals the server's.
 * Throws PgClientToolMissingError when there is none.
 */
export async function resolvePgClientTool(
  tool: PgClientTool,
  serverMajor: number,
  opts: { env?: NodeJS.ProcessEnv; probe?: PgToolVersionProbe } = {},
): Promise<string> {
  const probe = opts.probe ?? defaultProbe;
  const seen: Array<{ candidate: string; major: number | null }> = [];
  for (const candidate of pgToolCandidates(tool, serverMajor, opts.env)) {
    const version = await probe(candidate);
    const major = version === null ? null : pgMajorFromToolVersion(version);
    seen.push({ candidate, major });
    if (major === serverMajor) return candidate;
  }
  throw new PgClientToolMissingError(tool, serverMajor, seen);
}
