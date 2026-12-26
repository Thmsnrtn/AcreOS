/**
 * A scheduled check that raises an alarm must raise it when it runs out of time.
 *
 * Every Customer Journey Audit from 2026-12-18 to 2026-12-23 hit its job limit.
 * GitHub calls that job CANCELLED, not failed, and skips every later step, so
 * twelve broken runs in a row opened no issue. Three more checks had the same
 * shape. A second way to the same silence: a step whose `if` has no status
 * function gets an implied success(), so the "no evidence" gate failing first
 * skipped the alarm that follows it.
 *
 * The rule: the step that does the checking has its own, shorter limit (that
 * step then FAILS and the job goes on), and each alarm runs after a failure.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

interface Step { name?: string; id?: string; if?: string | boolean; run?: string; with?: { script?: string }; "timeout-minutes"?: number }
interface Job { steps?: Step[]; "timeout-minutes"?: number }

const DIR = path.resolve(process.cwd(), ".github/workflows");
const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), "utf8");

const isAlarm = (s: Step) => /issues\.create\(|solene\/page/.test(`${s.run ?? ""}\n${s.with?.script ?? ""}`);
/** The step that drives the browser: the only one long enough to use up a job. */
const isCheck = (s: Step) => /playwright test\b|run-[a-z-]+-audit\.mjs/.test(s.run ?? "");

const members = readdirSync(DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .flatMap((file) => {
    const doc = yaml.load(readFileSync(path.join(DIR, file), "utf8")) as { on?: Record<string, unknown>; jobs?: Record<string, Job> };
    if (!doc.on || typeof doc.on !== "object" || !("schedule" in doc.on)) return [];
    return Object.entries(doc.jobs ?? {})
      .filter(([, job]) => (job.steps ?? []).some(isAlarm))
      .map(([name, job]) => ({ label: `${file} › ${name}`, file, job, steps: job.steps ?? [] }));
  });

/** What an alarm step, a cleanup or a report upload needs after the check stops. */
const MINUTES_LEFT_FOR_THE_ALARM = 8;

describe("scheduled checks that raise an alarm", () => {
  it("finds the four there are", () => {
    expect(members.map((m) => m.file)).toEqual(expect.arrayContaining([
      "borrower-cookie-e2e.yml", "customer-journey-audit.yml", "customer-surface-monitor.yml", "desktop-feel-audit.yml",
    ]));
  });

  it.each(members)("$label stops its check before the job runs out of time", ({ job, steps }) => {
    const checks = steps.filter(isCheck);
    expect(checks.length, "no step here drives a browser: teach isCheck what this job runs").toBeGreaterThan(0);
    const limits = checks.map((s) => s["timeout-minutes"]);
    expect(limits, "a check with no limit of its own cancels the job, and the alarm with it").not.toContain(undefined);
    const total = limits.reduce<number>((n, m) => n + (m ?? 0), 0);
    expect(total + MINUTES_LEFT_FOR_THE_ALARM).toBeLessThanOrEqual(job["timeout-minutes"] ?? 0);
  });

  it.each(members)("$label raises its alarm after a failure", ({ steps }) => {
    for (const alarm of steps.filter(isAlarm)) {
      const when = String(alarm.if ?? "");
      expect(when, `"${alarm.name}" has an implied success(), so any failed step before it silences it`)
        .toMatch(/failure\(\)|always\(\)|!cancelled\(\)/);
      // A step with continue-on-error leaves the job passing, so failure() alone
      // would miss it; and a gate for "nothing ran" is a failure of its own.
      const gate = steps.find((s) => s.name?.startsWith("Verdict gate"));
      if (gate && !/failure\(\)/.test(when)) expect(when).toContain(`steps.${gate.id}.outcome == 'failure'`);
    }
  });

  it.each([
    ["customer-journey-audit.yml", "playwright.customer-journey.config.ts"],
    ["desktop-feel-audit.yml", "playwright.desktop-feel.config.ts"],
  ])("%s: the browser run stops itself first, so its report is written", (file, config) => {
    const own = Number(/^\s*globalTimeout: process\.env\.CI \? (\d+) \* 60_000 : 0,/m.exec(read(config))?.[1]);
    const step = members.find((m) => m.file === file)!.steps.find(isCheck)!["timeout-minutes"]!;
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(step);
  });
});

describe.each(["run-customer-journey-audit.mjs", "run-desktop-feel-audit.mjs"])("%s", (script) => {
  /** Runs the real script in an empty folder, with a stand-in for Playwright. */
  function run(statuses: string[], playwrightExit: number) {
    const root = mkdtempSync(path.join(tmpdir(), "audit-"));
    const bin = path.join(root, "bin");
    const suite = script === "run-customer-journey-audit.mjs" ? "e2e-customer-journey" : "e2e-desktop-feel";
    const results = path.join(root, "tests", suite, "results");
    for (const dir of [bin, results, path.join(root, "scripts")]) mkdirSync(dir, { recursive: true });
    copyFileSync(path.resolve(process.cwd(), "scripts", script), path.join(root, "scripts", script));
    writeFileSync(path.join(results, "playwright-report.json"), JSON.stringify({
      suites: [{ specs: statuses.map((status, i) => ({
        title: `t${i}`, file: "x.spec.ts",
        tests: [{ projectName: `p${i}`, status: "skipped", results: status === "never-ran" ? [] : [{ status, duration: 1 }] }],
      })) }],
    }));
    writeFileSync(path.join(bin, "npx"), `#!/bin/sh\nexit ${playwrightExit}\n`);
    chmodSync(path.join(bin, "npx"), 0o755);
    const r = spawnSync(process.execPath, [path.join(root, "scripts", script), "--no-write"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TARGET_URL: "http://localhost:1" }, encoding: "utf8",
    });
    return r.status;
  }

  it("passes a run where everything passed, and fails one with a failed test", () => {
    expect(run(["passed", "passed"], 0)).toBe(0);
    expect(run(["passed", "failed"], 1)).toBe(2);
  });

  it("fails a run its own time limit stopped, even when nothing had failed yet", () => {
    expect(run(["passed", "never-ran"], 1)).toBe(2);
    expect(run(["passed", "interrupted"], 1)).toBe(2);
  });

  it("counts a test the limit stopped part-way as red when only the report is read", () => {
    expect(run(["passed", "interrupted"], 0)).toBe(2);
  });
});
