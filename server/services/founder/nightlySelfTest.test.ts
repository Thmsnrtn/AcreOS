/**
 * The founder-side reader of the nightly self-test. GitHub is stubbed with the
 * shapes its REST API returns; the verdict annotations are produced by the
 * real encoder (`verdictAnnotationLine`) and unescaped the way GitHub stores
 * them, so the reader is held to what CI actually emits.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../connections/platformConnections", () => ({
  resolveGithubCredentials: async () => ({ token: null, repository: null }),
}));

import { readNightlySelfTest } from "./nightlySelfTest";
import {
  NIGHTLY_VERDICT_ANNOTATION_TITLE,
  verdictAnnotationLine,
  type NightlyWalkVerdict,
} from "@shared/evidence/nightlySelfTest";

const creds = { token: "t", repository: "owner/acreos" };
const NOW = new Date("2026-12-19T12:00:00Z");

function annotationFor(v: NightlyWalkVerdict) {
  const line = verdictAnnotationLine(v);
  const data = line.slice(line.indexOf("::", 2) + 2).replace(/%0A/g, "\n").replace(/%0D/g, "\r").replace(/%25/g, "%");
  return { title: NIGHTLY_VERDICT_ANNOTATION_TITLE, message: data, annotation_level: "warning" };
}

function v(specId: string, verdict: NightlyWalkVerdict["verdict"], failingStep: string | null = null): NightlyWalkVerdict {
  return { specId, vertical: specId, verdict, failingStep, notRun: [], needsOperatorInput: [], reason: "r", runAt: "2026-12-19T08:47:00Z", recordPath: null };
}

interface World {
  runsStatus?: number;
  runs?: Array<{ id: number; event: string; created_at?: string }>;
  jobs?: Array<{ id: number; name: string; status?: string; conclusion: string | null }>;
  annotations?: Record<number, unknown[]>;
}

function fetchFor(w: World): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const json = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    const u = String(url);
    if (u.includes("/actions/workflows/nightly-vertical-self-test.yml/runs")) {
      if (w.runsStatus) return json(w.runsStatus, {});
      return json(200, {
        workflow_runs: (w.runs ?? []).map((r) => ({ html_url: `https://github.com/r/${r.id}`, status: "completed", conclusion: "success", created_at: "2026-12-19T08:47:00Z", ...r })),
      });
    }
    const runOne = /\/actions\/runs\/(\d+)$/.exec(u);
    if (runOne) return json(200, { id: Number(runOne[1]), html_url: "h", event: "schedule", status: "in_progress", conclusion: null, created_at: "2026-12-19T08:47:00Z" });
    if (/\/actions\/runs\/\d+\/jobs/.test(u)) return json(200, { jobs: (w.jobs ?? []).map((j) => ({ status: "completed", ...j })) });
    const ann = /\/check-runs\/(\d+)\/annotations/.exec(u);
    if (ann) return json(200, w.annotations?.[Number(ann[1])] ?? []);
    return json(404, {});
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

describe("readNightlySelfTest", () => {
  it("no GitHub connection → not_measured with the reason (never an empty 'all clear')", async () => {
    const r = await readNightlySelfTest({ noCache: true, now: NOW });
    expect(r.status).toBe("not_measured");
    if (r.status === "not_measured") expect(r.reason).toMatch(/GitHub is not connected/);
  });

  it("workflow not on the default branch (404) → not_measured", async () => {
    const { fetchImpl } = fetchFor({ runsStatus: 404 });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r).toMatchObject({ status: "not_measured" });
    if (r.status === "not_measured") expect(r.reason).toMatch(/not on the default branch/);
  });

  it("no completed run → not_measured", async () => {
    const { fetchImpl } = fetchFor({ runs: [] });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r).toMatchObject({ status: "not_measured", reason: "the nightly self-test has not completed a run yet" });
  });

  it("a run whose walk jobs were all skipped (token unset) → not_measured, not 'zero failures'", async () => {
    const { fetchImpl } = fetchFor({
      runs: [{ id: 9, event: "schedule" }],
      jobs: [
        { id: 1, name: "Preflight (staging token configured?)", conclusion: "success" },
        { id: 2, name: "walk ${{ matrix.spec }}", conclusion: "skipped" },
      ],
    });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r.status).toBe("not_measured");
    if (r.status === "not_measured") expect(r.reason).toMatch(/token secret is not set/);
  });

  it("reads each vertical's verdict from its job's annotation; a job without one is a FAIL row", async () => {
    const { fetchImpl, urls } = fetchFor({
      runs: [{ id: 9, event: "schedule" }],
      jobs: [
        { id: 1, name: "Preflight (staging token configured?)", conclusion: "success" },
        { id: 11, name: "walk land", conclusion: "success" },
        { id: 12, name: "walk notes", conclusion: "success" },
        { id: 13, name: "walk wholesale", conclusion: "failure" },
        { id: 14, name: "walk tax", conclusion: "timed_out" },
        { id: 99, name: "Report (all verticals)", conclusion: "success" },
      ],
      annotations: {
        11: [{ title: "something else", message: "x" }, annotationFor(v("land", "PASS"))],
        12: [annotationFor(v("notes", "PARTIAL", "pax-get-notes"))],
        13: [annotationFor(v("wholesale", "FAIL", "contract-compliance"))],
      },
    });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r.status).toBe("measured");
    if (r.status !== "measured") return;
    expect(r.verticals.map((x) => [x.specId, x.verdict, x.failingStep])).toEqual([
      ["land", "PASS", null],
      ["notes", "PARTIAL", "pax-get-notes"],
      ["tax", "FAIL", null],
      ["wholesale", "FAIL", "contract-compliance"],
    ]);
    expect(r.verticals.find((x) => x.specId === "tax")!.reason).toMatch(/timed_out/);
    expect(r.counts).toEqual({ pass: 1, partial: 1, fail: 2 });
    expect(r.stale).toBe(false);
    // Only walk jobs are read — the preflight and report jobs carry no verdict.
    expect(urls.some((u) => u.includes("/check-runs/1/"))).toBe(false);
    expect(urls.some((u) => u.includes("/check-runs/99/"))).toBe(false);
  });

  it("a run older than 36h is stale — a self-test that stopped is not one that passed", async () => {
    const { fetchImpl } = fetchFor({
      runs: [{ id: 9, event: "schedule", created_at: "2026-12-15T08:47:00Z" }],
      jobs: [{ id: 11, name: "walk land", conclusion: "success" }],
      annotations: { 11: [annotationFor(v("land", "PASS"))] },
    });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r.status === "measured" && r.stale).toBe(true);
  });

  it("an annotation read that GitHub refuses → not_measured, never a guessed verdict", async () => {
    const base = fetchFor({ runs: [{ id: 9, event: "schedule" }], jobs: [{ id: 11, name: "walk land", conclusion: "success" }] });
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/annotations")) return { ok: false, status: 403, json: async () => ({}) } as Response;
      return base.fetchImpl(url);
    }) as unknown as typeof fetch;
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW });
    expect(r.status).toBe("not_measured");
  });

  it("runId reads that run (the workflow's own report job)", async () => {
    const { fetchImpl, urls } = fetchFor({ jobs: [{ id: 11, name: "walk land", conclusion: "success" }], annotations: { 11: [annotationFor(v("land", "PASS"))] } });
    const r = await readNightlySelfTest({ credentials: creds, fetchImpl, noCache: true, now: NOW, runId: 4242 });
    expect(r.status).toBe("measured");
    expect(urls[0]).toContain("/actions/runs/4242");
  });
});
