/**
 * The nightly vertical self-test — the founder-side reader.
 *
 * Every night `.github/workflows/nightly-vertical-self-test.yml` walks each
 * launch vertical (Land, Notes, Wholesale, Buy-and-Hold, Tax) on STAGING and
 * leaves one verdict per vertical as a check-run annotation on its matrix job
 * (`shared/evidence/nightlySelfTest.ts` is the contract). This module reads
 * the LATEST completed run back through the GitHub API and answers, per
 * vertical: { verdict PASS | PARTIAL | FAIL, failing step, reason, runAt }.
 *
 * THE CHANNEL. CI never writes into production (no new authenticated
 * endpoint, no table): the verdicts live on GitHub, and this reads them with
 * the GitHub connection the founder already uses for the release-freshness
 * check (Controls → Connections → GitHub, or GITHUB_TOKEN / GITHUB_REPOSITORY).
 * The nightly workflow's own report job calls this same function against its
 * own run, so the read path is exercised every night, not only when the
 * Letter renders.
 *
 * HONESTY RULES:
 * - Anything unreadable is `not_measured` with the reason — never an empty
 *   list that reads like "nothing failed".
 * - A walk job that finished without leaving a verdict (timed out, cancelled,
 *   crashed before classifying) is a FAIL row naming the job's conclusion.
 * - A run older than STALE_AFTER_HOURS is flagged stale: a self-test that
 *   stopped running is not a self-test that passed.
 */
import {
  NIGHTLY_SELF_TEST_WORKFLOW_FILE,
  NIGHTLY_VERDICT_ANNOTATION_TITLE,
  NIGHTLY_WALK_JOB_PREFIX,
  decodeVerdictAnnotation,
  type NightlyWalkVerdict,
} from "@shared/evidence/nightlySelfTest";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";

/** A nightly run older than this is stale (one missed night plus slack). */
const STALE_AFTER_HOURS = 36;
const CACHE_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

export interface NightlySelfTestRun {
  id: number;
  url: string;
  event: string;
  conclusion: string | null;
  createdAt: string;
}

export type NightlySelfTestReading =
  | {
      status: "measured";
      run: NightlySelfTestRun;
      verticals: NightlyWalkVerdict[];
      counts: { pass: number; partial: number; fail: number };
      stale: boolean;
    }
  | { status: "not_measured"; reason: string; run?: NightlySelfTestRun };

export interface ReadNightlySelfTestDeps {
  /** Injected credentials (CI); otherwise resolved from the GitHub connection. */
  credentials?: { token: string | null; repository: string | null };
  /** Read this run instead of the latest completed one (the workflow's own report job). */
  runId?: number;
  fetchImpl?: typeof fetch;
  now?: Date;
  /** Skip the in-memory cache (tests, CI). */
  noCache?: boolean;
}

let cache: { at: number; key: string; value: NightlySelfTestReading } | null = null;

interface GhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
}
interface GhAnnotation {
  title?: string | null;
  message?: string | null;
}
interface GhRun {
  id: number;
  html_url: string;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
}

export async function readNightlySelfTest(deps: ReadNightlySelfTestDeps = {}): Promise<NightlySelfTestReading> {
  const now = deps.now ?? clock.now();
  let creds = deps.credentials;
  if (!creds) {
    try {
      const { resolveGithubCredentials } = await import("../connections/platformConnections");
      creds = await resolveGithubCredentials();
    } catch (err) {
      return { status: "not_measured", reason: `the GitHub connection could not be read (${err instanceof Error ? err.message : String(err)})` };
    }
  }
  const token = creds.token;
  const repo = creds.repository;
  if (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return {
      status: "not_measured",
      reason: "GitHub is not connected, so the nightly self-test results cannot be read here (Controls → Connections → GitHub).",
    };
  }

  const cacheKey = `${repo}:${deps.runId ?? "latest"}`;
  if (!deps.noCache && cache && cache.key === cacheKey && now.getTime() - cache.at < CACHE_MS) return cache.value;

  const doFetch = deps.fetchImpl ?? fetch;
  const gh = async <T>(pathAndQuery: string): Promise<{ ok: true; body: T } | { ok: false; status: number }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await doFetch(`https://api.github.com/repos/${repo}${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        signal: controller.signal,
      });
      if (!res.ok) return { ok: false, status: res.status };
      return { ok: true, body: (await res.json()) as T };
    } finally {
      clearTimeout(timer);
    }
  };

  let value: NightlySelfTestReading;
  try {
    value = await readFromGithub(gh, deps.runId, now);
  } catch (err) {
    logger.warn("[nightlySelfTest] read failed", { error: err instanceof Error ? err.message : String(err) });
    value = { status: "not_measured", reason: `the GitHub read failed (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!deps.noCache) cache = { at: now.getTime(), key: cacheKey, value };
  return value;
}

type Gh = <T>(pathAndQuery: string) => Promise<{ ok: true; body: T } | { ok: false; status: number }>;

async function readFromGithub(gh: Gh, runId: number | undefined, now: Date): Promise<NightlySelfTestReading> {
  let run: GhRun | undefined;
  if (runId !== undefined) {
    const r = await gh<GhRun>(`/actions/runs/${runId}`);
    if (!r.ok) return { status: "not_measured", reason: `GitHub would not return run ${runId} (HTTP ${r.status})` };
    run = r.body;
  } else {
    const r = await gh<{ workflow_runs?: GhRun[] }>(
      `/actions/workflows/${NIGHTLY_SELF_TEST_WORKFLOW_FILE}/runs?status=completed&per_page=10`,
    );
    if (!r.ok) {
      return {
        status: "not_measured",
        reason:
          r.status === 404
            ? "the nightly self-test workflow is not on the default branch yet"
            : `GitHub would not list the nightly self-test runs (HTTP ${r.status})`,
      };
    }
    run = (r.body.workflow_runs ?? []).find((w) => w.event === "schedule" || w.event === "workflow_dispatch");
    if (!run) return { status: "not_measured", reason: "the nightly self-test has not completed a run yet" };
  }
  const runInfo: NightlySelfTestRun = {
    id: run.id,
    url: run.html_url,
    event: run.event,
    conclusion: run.conclusion,
    createdAt: run.created_at,
  };

  const jobsRes = await gh<{ jobs?: GhJob[] }>(`/actions/runs/${run.id}/jobs?per_page=100`);
  if (!jobsRes.ok) return { status: "not_measured", reason: `GitHub would not list the run's jobs (HTTP ${jobsRes.status})`, run: runInfo };
  const walkJobs = (jobsRes.body.jobs ?? []).filter((j) => j.name.startsWith(NIGHTLY_WALK_JOB_PREFIX));
  const ran = walkJobs.filter((j) => j.conclusion !== "skipped");
  if (ran.length === 0) {
    return {
      status: "not_measured",
      reason: "the last nightly run walked nothing — the staging E2E token secret is not set (the run's summary says which)",
      run: runInfo,
    };
  }

  const verticals: NightlyWalkVerdict[] = [];
  for (const job of ran) {
    const specId = job.name.slice(NIGHTLY_WALK_JOB_PREFIX.length).trim();
    let decoded: NightlyWalkVerdict | null = null;
    if (job.status === "completed") {
      const ann = await gh<GhAnnotation[]>(`/check-runs/${job.id}/annotations?per_page=50`);
      if (ann.ok && Array.isArray(ann.body)) {
        for (const a of ann.body) {
          if (a.title === NIGHTLY_VERDICT_ANNOTATION_TITLE && a.message) {
            decoded = decodeVerdictAnnotation(a.message);
            if (decoded) break;
          }
        }
      } else if (!ann.ok) {
        return { status: "not_measured", reason: `GitHub would not return the verdict for ${specId} (HTTP ${ann.status})`, run: runInfo };
      }
    }
    verticals.push(
      decoded ?? {
        specId,
        vertical: specId,
        verdict: "FAIL",
        failingStep: null,
        notRun: [],
        needsOperatorInput: [],
        reason:
          job.status === "completed"
            ? `the walk job ended "${job.conclusion ?? "unknown"}" without recording a verdict`
            : `the walk job is still "${job.status}" in a completed run`,
        runAt: runInfo.createdAt,
        recordPath: null,
      },
    );
  }
  verticals.sort((a, b) => a.specId.localeCompare(b.specId));
  const counts = {
    pass: verticals.filter((v) => v.verdict === "PASS").length,
    partial: verticals.filter((v) => v.verdict === "PARTIAL").length,
    fail: verticals.filter((v) => v.verdict === "FAIL").length,
  };
  const ageHours = (now.getTime() - new Date(runInfo.createdAt).getTime()) / 3_600_000;
  return { status: "measured", run: runInfo, verticals, counts, stale: !(ageHours <= STALE_AFTER_HOURS) };
}
