/**
 * Every CI job that installs Playwright's system dependencies runs on
 * ubuntu-24.04, not ubuntu-latest.
 *
 * Measured 2026-12-10: GitHub's ubuntu-26.04 image (20261207.23) has no
 * candidates for the font packages `playwright install --with-deps` asks apt
 * for (fonts-unifont, xfonts-cyrillic, fonts-freefont-ttf …), so the step
 * exits 100 before a single test runs. Earlier images passed the same job the
 * same day. ubuntu-latest moves to that image without a commit, so every
 * Playwright job on it goes red on every PR, unrelated to the diff.
 *
 * The gate PARSES each workflow (js-yaml) rather than scanning text, so a
 * comment naming the command or the runner is never read as either.
 *
 * REVOCATION: when Playwright's dependency list supports 26.04, unpin the
 * jobs and delete this file in the same commit. Do not widen PINNED_RUNNER to
 * ubuntu-latest to make it pass: that is the defect.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import yaml from "js-yaml";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks every workflow file; repo sweeps declare their budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const WORKFLOWS = path.resolve(__dirname, "../../.github/workflows");
const PINNED_RUNNER = "ubuntu-24.04";

type Job = { "runs-on"?: unknown; steps?: Array<{ run?: unknown }> };

/** True when a job's steps install Playwright's apt dependencies. */
function installsPlaywrightDeps(job: Job): boolean {
  return (job.steps ?? []).some((s) => {
    const run = typeof s?.run === "string" ? s.run : "";
    // 2026-12-22: the workflows install through scripts/ci/install-playwright.sh,
    // which runs the same command with a time limit (playwrightInstallHasALimit.test.ts).
    return /playwright\s+install\b[^\n]*--with-deps|playwright\s+install-deps\b|scripts\/ci\/install-playwright\.sh/.test(run);
  });
}

function violations(doc: { jobs?: Record<string, Job> } | null, file: string): string[] {
  const out: string[] = [];
  for (const [name, job] of Object.entries(doc?.jobs ?? {})) {
    if (!installsPlaywrightDeps(job)) continue;
    if (job["runs-on"] !== PINNED_RUNNER) out.push(`${file} › ${name}: runs-on ${JSON.stringify(job["runs-on"])}`);
  }
  return out;
}

function playwrightJobs(): Array<{ file: string; job: string; runsOn: unknown }> {
  const out: Array<{ file: string; job: string; runsOn: unknown }> = [];
  for (const f of fs.readdirSync(WORKFLOWS).filter((n) => /\.ya?ml$/.test(n)).sort()) {
    const doc = yaml.load(fs.readFileSync(path.join(WORKFLOWS, f), "utf8")) as { jobs?: Record<string, Job> } | null;
    for (const [name, job] of Object.entries(doc?.jobs ?? {})) {
      if (installsPlaywrightDeps(job)) out.push({ file: f, job: name, runsOn: job["runs-on"] });
    }
  }
  return out;
}

describe("Playwright dependency installs run on a pinned runner", () => {
  it("reads a real population of Playwright jobs", () => {
    // 12 measured 2026-12-10. A parse that silently stops matching reads as clean.
    expect(playwrightJobs().length).toBeGreaterThanOrEqual(12);
  });

  it(`every such job runs on ${PINNED_RUNNER}`, () => {
    const bad = playwrightJobs()
      .filter((j) => j.runsOn !== PINNED_RUNNER)
      .map((j) => `${j.file} › ${j.job}: runs-on ${JSON.stringify(j.runsOn)}`);
    expect(bad).toEqual([]);
  });

  it("canaries: the predicate sees the defect, and does not see a comment", () => {
    const unpinned = yaml.load(
      "jobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx playwright install --with-deps chromium\n",
    ) as { jobs: Record<string, Job> };
    expect(violations(unpinned, "canary.yml")).toHaveLength(1);

    const installDeps = yaml.load(
      "jobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx playwright install-deps\n",
    ) as { jobs: Record<string, Job> };
    expect(violations(installDeps, "canary.yml")).toHaveLength(1);

    const byScript = yaml.load(
      "jobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bash scripts/ci/install-playwright.sh chromium\n",
    ) as { jobs: Record<string, Job> };
    expect(violations(byScript, "canary.yml")).toHaveLength(1);

    const commentOnly = yaml.load(
      "jobs:\n  unit:\n    # npx playwright install --with-deps chromium\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
    ) as { jobs: Record<string, Job> };
    expect(violations(commentOnly, "canary.yml")).toEqual([]);

    const pinned = yaml.load(
      "jobs:\n  e2e:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npx playwright install --with-deps chromium\n",
    ) as { jobs: Record<string, Job> };
    expect(violations(pinned, "canary.yml")).toEqual([]);
  });
});
