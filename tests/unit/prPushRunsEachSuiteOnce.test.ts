/**
 * One push to a pull request runs each CI suite once.
 *
 * ── THE DEFECT (2026-12-05) ─────────────────────────────────────────────────
 * Four workflows — Test, E2E Mobile, E2E Offline and Customer Surface Monitor —
 * listed both `pull_request` and `push: branches: [main, "claude/**"]`. Every
 * working branch has a pull request, so each push to one started every suite
 * twice for the same commit. With a dozen PRs in flight the account's
 * concurrent-job slots filled: ~280 runs queued, 40 minutes to a first shard.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 * Over EVERY workflow file (parsed, so a comment cannot satisfy or trip it): a
 * workflow that runs on `pull_request` may run on `push` only for `main`.
 * The other direction is not forbidden — a workflow may be push-only.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const DIR = path.resolve(__dirname, "../../.github/workflows");

interface Triggers { file: string; pullRequest: boolean; pushBranches: string[] | null }

function triggersOf(file: string, text: string): Triggers {
  const doc = yaml.load(text) as Record<string, unknown>;
  // YAML 1.1 reads a bare `on:` key as boolean true; js-yaml keeps it as "on"
  // for the default schema, but accept both so the read cannot go vacuous.
  const on = (doc.on ?? (doc as Record<string, unknown>)["true"]) as unknown;
  const has = (k: string) => (typeof on === "string" ? on === k : Array.isArray(on) ? on.includes(k) : !!on && typeof on === "object" && k in (on as object));
  let pushBranches: string[] | null = null;
  if (has("push")) {
    const push = on && typeof on === "object" && !Array.isArray(on) ? (on as Record<string, { branches?: string[] } | null>).push : null;
    // No branch filter means every branch.
    pushBranches = push?.branches ?? ["**"];
  }
  return { file, pullRequest: has("pull_request"), pushBranches };
}

const offending = (t: Triggers) => t.pullRequest && t.pushBranches !== null && t.pushBranches.some((b) => b !== "main");

describe("a pull request's push runs each suite once", () => {
  it("the reader sees the doubled shape, and the single shapes pass (canaries)", () => {
    const t = (y: string) => offending(triggersOf("x.yml", y));
    expect(t(`on:\n  push:\n    branches: [main, "claude/**"]\n  pull_request:\n    branches: [main]\n`)).toBe(true);
    expect(t(`on:\n  push:\n  pull_request:\n`)).toBe(true); // unfiltered push = every branch
    expect(t(`on: [push, pull_request]\n`)).toBe(true);
    expect(t(`on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n`)).toBe(false);
    expect(t(`on:\n  push:\n    branches: ["claude/**"]\n`)).toBe(false); // push-only is allowed
    expect(t(`# push: branches: [main, "claude/**"]\non:\n  pull_request:\n`)).toBe(false);
  });

  it("holds for every workflow in the repository", () => {
    const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
    const all = files.map((f) => triggersOf(f, fs.readFileSync(path.join(DIR, f), "utf8")));
    // Vacuity: the four suites this was written for are read, and each still
    // runs on pull requests and on main.
    for (const f of ["test.yml", "e2e-mobile.yml", "e2e-offline.yml", "customer-surface-monitor.yml"]) {
      const t = all.find((x) => x.file === f);
      expect(t, `${f} was not read`).toBeDefined();
      expect(t!.pullRequest, `${f} must still run on pull requests`).toBe(true);
      expect(t!.pushBranches, `${f} must still run on a push to main`).toEqual(["main"]);
    }
    expect(all.filter((t) => t.pullRequest).length).toBeGreaterThanOrEqual(6);
    expect(
      all.filter(offending).map((t) => `${t.file}: push ${JSON.stringify(t.pushBranches)} + pull_request`),
      "a workflow runs on pull_request AND on pushes to non-main branches — every PR push starts it twice",
    ).toEqual([]);
  });
});
