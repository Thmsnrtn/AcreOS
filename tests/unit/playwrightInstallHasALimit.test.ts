/**
 * Every workflow installs Playwright through scripts/ci/install-playwright.sh,
 * and that script gives each try a time limit.
 *
 * On 2026-12-22 `playwright install --with-deps` spent 44 minutes downloading
 * Ubuntu packages from a slow mirror, until the job's own limit cancelled it.
 * The pull request showed a cancelled check although none of its code had run.
 *
 * The script is RUN here, with stand-ins for npx, sudo and pkill, so what is
 * checked is what it does when an install stalls, not what it says.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import yaml from "js-yaml";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks every workflow file; repo sweeps declare their budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/ci/install-playwright.sh");
const DIRECT = /playwright\s+install(?:-deps)?\b/;
const BY_SCRIPT = /\bscripts\/ci\/install-playwright\.sh\s+(?:chromium|webkit|firefox)\b/;

type Doc = { jobs?: Record<string, { steps?: Array<{ run?: unknown }> }> } | null;
const runsOf = (doc: Doc): string[] =>
  Object.values(doc?.jobs ?? {}).flatMap((j) => (j.steps ?? []).map((s) => (typeof s?.run === "string" ? s.run : "")));

/** Workflow files, plus the composite actions a workflow could move the step into. */
function yamlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? yamlFiles(p) : /\.ya?ml$/.test(e.name) ? [p] : [];
  });
}

describe("no workflow installs Playwright without a limit", () => {
  const files = [...yamlFiles(path.join(ROOT, ".github/workflows")), ...yamlFiles(path.join(ROOT, ".github/actions"))];
  const runs = files.flatMap((f) => {
    const doc = yaml.load(fs.readFileSync(f, "utf8")) as (Doc & { runs?: { steps?: Array<{ run?: unknown }> } }) | null;
    const own = (doc?.runs?.steps ?? []).map((s) => (typeof s?.run === "string" ? s.run : ""));
    return [...runsOf(doc), ...own].map((run) => ({ file: path.relative(ROOT, f), run }));
  });

  it("reads the real workflows", () => {
    // 12 measured 2026-12-22. A parse that stops matching reads as clean.
    expect(runs.filter((r) => BY_SCRIPT.test(r.run)).length).toBeGreaterThanOrEqual(12);
  });

  it("none of them calls playwright install directly", () => {
    expect(runs.filter((r) => DIRECT.test(r.run)).map((r) => r.file)).toEqual([]);
  });

  it("canary: a direct call is seen, a comment is not", () => {
    const direct = yaml.load("jobs:\n  a:\n    steps:\n      - run: npx playwright install --with-deps chromium\n") as Doc;
    const comment = yaml.load("jobs:\n  a:\n    # npx playwright install chromium\n    steps:\n      - run: npm test\n") as Doc;
    expect(runsOf(direct).some((r) => DIRECT.test(r))).toBe(true);
    expect(runsOf(comment).some((r) => DIRECT.test(r))).toBe(false);
  });
});

describe("the install script", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** Runs the script; `npx` is a stand-in that gets the try number as $TRY. */
  function run(npxBody: string, limits = "1 1 1", args = ["chromium", "webkit"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-install-"));
    dirs.push(dir);
    const bin = path.join(dir, "bin");
    const apt = path.join(dir, "apt");
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(apt, "sources.list.d"), { recursive: true });
    const mirrors = path.join(apt, "apt-mirrors.txt");
    fs.writeFileSync(mirrors, "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\n");
    const log = path.join(dir, "calls");
    const exe = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    exe("npx", `echo "npx $* | $(cat ${mirrors})" >> ${log}\nTRY=$(grep -c ^npx ${log})\n${npxBody}`);
    exe("sudo", `case "$1" in sed) exec "$@";; *) echo "sudo $*" >> ${log};; esac`);
    const out = spawnSync("bash", [SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APT_DIR: apt, PLAYWRIGHT_INSTALL_LIMITS: limits },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
    return { code: out.status, text: out.stdout + out.stderr, npx: calls.filter((c) => c.startsWith("npx")), calls };
  }

  it("installs once, with the browsers asked for, when nothing goes wrong", () => {
    const r = run("exit 0", "30");
    expect(r.code).toBe(0);
    expect(r.npx).toHaveLength(1);
    expect(r.npx[0]).toContain("npx playwright install --with-deps chromium webkit |");
    expect(r.calls.some((c) => c.startsWith("sudo"))).toBe(false);
  });

  it("stops a stalled try and finishes from Ubuntu's own mirror", () => {
    const r = run('[ "$TRY" -gt 1 ] && exit 0; exec sleep 60', "1 30");
    expect(r.code).toBe(0);
    expect(r.npx).toHaveLength(2);
    expect(r.npx[0]).toContain("azure.archive.ubuntu.com");
    expect(r.npx[1]).toContain("http://archive.ubuntu.com");
    expect(r.calls).toContain("sudo pkill -x apt-get");
    expect(r.text).toMatch(/try 1 of 2 did not finish in 1s/);
  });

  it("fails, and says no test ran, when every try stalls or errors", () => {
    const stalled = run("exec sleep 60");
    expect(stalled.code).toBe(1);
    expect(stalled.npx).toHaveLength(3);
    expect(stalled.text).toMatch(/No test has run/);
    const broken = run("exit 100", "30 30");
    expect(broken.code).toBe(1);
    expect(broken.text).toMatch(/try 1 of 2 failed \(exit 100\)/);
  });

  it("refuses to run without a browser name", () => {
    expect(run("exit 0", "30", []).code).toBe(2);
  });

  it("its own limits end before the shortest job that uses it does", () => {
    const limits = /PLAYWRIGHT_INSTALL_LIMITS:-([\d ]+)\}/.exec(fs.readFileSync(SCRIPT, "utf8"));
    const total = (limits?.[1] ?? "").split(" ").reduce((a, n) => a + Number(n), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(15 * 60);
  });
});
