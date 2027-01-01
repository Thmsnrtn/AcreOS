/**
 * The coverage ratchet runs on a Fly runner for pull requests and on the
 * GitHub-hosted pool for everything else.
 *
 * Why this is pinned: on 2026-12-05 the merge queue stalled with 342 workflow
 * runs waiting on the account's hosted-runner slots while the Fly pool sat
 * idle. The coverage job was the largest single occupant (about 35 hosted
 * minutes a head) and needs nothing a Fly machine lacks. Two things must stay
 * true or the move is unsafe:
 *
 *   1. Only pull_request routes to Fly. The same workflow is the production
 *      deploy gate (deploy.yml calls it), and deploy gates stay hosted.
 *   2. A job that can land on Fly must not need what a Fly machine does not
 *      have: no `services:` (no Docker daemon), no `docker/*` action, and no
 *      `secrets.*` reference.
 *
 * Parsed with js-yaml, never pattern-matched: the workflow's own comments
 * describe the hosted and Fly labels in prose.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
type Job = { "runs-on"?: unknown; services?: unknown; steps?: Step[]; env?: Record<string, unknown>; uses?: string };
type Workflow = { jobs?: Record<string, Job> };

const FILE = path.resolve(process.cwd(), ".github/workflows/ci.yml");

/** Which runner label set a `runs-on` value resolves to for a given event. */
export function resolveRunsOn(value: unknown, eventName: string): string[] {
  if (Array.isArray(value)) return value.map(String);
  const text = String(value).trim();
  const m = /^\$\{\{\s*github\.event_name\s*==\s*'([a-z_]+)'\s*&&\s*fromJSON\('(\[[^']*\])'\)\s*\|\|\s*'([a-z0-9.-]+)'\s*\}\}$/.exec(text);
  if (m) return eventName === m[1] ? (JSON.parse(m[2]) as string[]) : [m[3]];
  if (text.includes("${{")) throw new Error(`runs-on expression this test cannot evaluate: ${text}`);
  return [text];
}

const canLandOnFly = (job: Job, events: string[]) =>
  events.some((e) => resolveRunsOn(job["runs-on"], e).includes("fly-ci"));

/** What makes a job unable to run on a Fly machine, or [] when nothing does. */
export function flyBlockers(job: Job): string[] {
  const out: string[] = [];
  if (job.services != null) out.push("declares services: (needs a Docker daemon)");
  for (const step of job.steps ?? []) {
    if (step.uses && /^docker\//.test(step.uses)) out.push(`uses ${step.uses}`);
    if (JSON.stringify(step).includes("secrets.")) out.push("a step reads secrets.*");
  }
  if (JSON.stringify(job.env ?? {}).includes("secrets.")) out.push("job env reads secrets.*");
  return out;
}

const EVENTS = ["pull_request", "push", "workflow_call", "workflow_dispatch", "schedule"];

describe("where the CI workflow's jobs run", () => {
  const wf = yaml.load(readFileSync(FILE, "utf8")) as Workflow;
  const jobs = wf.jobs ?? {};

  it("vacuity: ci.yml parses to its job graph, coverage and build included", () => {
    expect(Object.keys(jobs).length).toBeGreaterThanOrEqual(4);
    expect(jobs.coverage?.steps?.length ?? 0).toBeGreaterThan(2);
    expect(jobs.build?.steps?.length ?? 0).toBeGreaterThan(2);
  });

  it("the resolver reads each shape, and refuses one it cannot evaluate (canaries)", () => {
    expect(resolveRunsOn("ubuntu-latest", "pull_request")).toEqual(["ubuntu-latest"]);
    expect(resolveRunsOn(["self-hosted", "fly-ci"], "push")).toEqual(["self-hosted", "fly-ci"]);
    const expr = `\${{ github.event_name == 'pull_request' && fromJSON('["self-hosted", "fly-ci"]') || 'ubuntu-latest' }}`;
    expect(resolveRunsOn(expr, "pull_request")).toEqual(["self-hosted", "fly-ci"]);
    expect(resolveRunsOn(expr, "push")).toEqual(["ubuntu-latest"]);
    expect(() => resolveRunsOn("${{ matrix.runner }}", "push")).toThrow(/cannot evaluate/);
  });

  it("the blocker detector sees each thing a Fly machine lacks (canaries)", () => {
    expect(flyBlockers({ steps: [{ run: "npm ci" }] })).toEqual([]);
    expect(flyBlockers({ services: { postgres: {} }, steps: [] })).toHaveLength(1);
    expect(flyBlockers({ steps: [{ uses: "docker/setup-buildx-action@v4" }] })).toHaveLength(1);
    expect(flyBlockers({ steps: [{ run: "x", env: { T: "${{ secrets.TOKEN }}" } }] })).toHaveLength(1);
    expect(flyBlockers({ env: { T: "${{ secrets.TOKEN }}" }, steps: [] })).toHaveLength(1);
  });

  it("coverage runs on Fly for a pull request", () => {
    const labels = resolveRunsOn(jobs.coverage["runs-on"], "pull_request");
    expect(labels).toContain("fly-ci");
    expect(labels).toContain("self-hosted");
  });

  it("no job in this workflow lands on Fly for any event but pull_request — the deploy gate stays hosted", () => {
    const others = EVENTS.filter((e) => e !== "pull_request");
    for (const [name, job] of Object.entries(jobs)) {
      if (job.uses) continue;
      for (const e of others) {
        expect(resolveRunsOn(job["runs-on"], e), `${name} on ${e}`).not.toContain("fly-ci");
        expect(resolveRunsOn(job["runs-on"], e), `${name} on ${e}`).not.toContain("self-hosted");
      }
    }
  });

  it("every job that can land on Fly needs nothing a Fly machine lacks", () => {
    const onFly = Object.entries(jobs).filter(([, job]) => !job.uses && canLandOnFly(job, EVENTS));
    expect(onFly.map(([n]) => n)).toContain("coverage");
    for (const [name, job] of onFly) expect(flyBlockers(job), name).toEqual([]);
  });

  it("the Build job needs Docker, so it is not one of them", () => {
    expect(flyBlockers(jobs.build).length).toBeGreaterThan(0);
    expect(canLandOnFly(jobs.build, EVENTS)).toBe(false);
  });
});
