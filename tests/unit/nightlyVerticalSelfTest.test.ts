/**
 * The nightly vertical self-test workflow walks EVERY launch vertical, and
 * can do nothing but walk them on staging.
 *
 * `.github/workflows/nightly-vertical-self-test.yml` is the "product proves
 * itself every night" loop. Its value is entirely in two properties, and both
 * are easy to lose silently:
 *
 *  1. COVERAGE. The matrix must name exactly the launch verticals that have a
 *     journey walk spec. The population is DERIVED — the spec registry
 *     (tests/journey/specs/index.ts) crossed with the business-type maturity
 *     (shared/business-types.ts: core | beta) — never typed out here. A
 *     vertical that gains a spec and is promoted, but is left out of the
 *     matrix, is the thing that goes red: a nightly that quietly stopped
 *     walking one vertical reads exactly like that vertical passing.
 *  2. CONTAINMENT. The workflow runs on a schedule with a token that can act
 *     on staging. It must not deploy, must not name a production host, must
 *     not hold write permissions beyond the one standing-issue grant, and must
 *     not spend model credit on its automatic trigger.
 *
 * The workflow is PARSED (js-yaml), so comments — which name `fly deploy` and
 * production on purpose, to say they are absent — are never read as the
 * defect. Falsified 2026-12-18: dropping `tax` from the matrix, and adding a
 * `fly deploy` step, each turned this red; both restored.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { walkSpecs } from "../journey/specs/index";
import { BUSINESS_TYPES, BUSINESS_TYPE_IDS, type BusinessTypeId } from "../../shared/business-types";
import { NIGHTLY_SELF_TEST_WORKFLOW_FILE, NIGHTLY_WALK_JOB_PREFIX } from "../../shared/evidence/nightlySelfTest";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = process.cwd();
const DIR = path.join(ROOT, ".github/workflows");
const FILE = path.join(DIR, NIGHTLY_SELF_TEST_WORKFLOW_FILE);
/** The only hosts the workflow may name: staging and the GitHub run link. Exact match. */
const ALLOWED_WORKFLOW_HOSTS = new Set(["acreos-staging.fly.dev", "github.com"]);

/**
 * Normalise a host the way DNS does before comparing it: case-insensitive, and
 * a fully-qualified name may end in a root dot (`acreos.io.` resolves exactly
 * as `acreos.io`). Without the strip, a trailing-dot production host passes
 * both an exact-set check and a suffix check.
 */
const normaliseHost = (h: string) => h.toLowerCase().replace(/\.+$/, "");

/** Every host-like token in `text` that names AcreOS production. */
function productionHostTokens(text: string): string[] {
  const tokens = text.toLowerCase().match(/[a-z0-9.-]+/g) ?? [];
  return tokens.map(normaliseHost).filter((h) => h === "acreos.io" || h.endsWith(".acreos.io"));
}

type Obj = Record<string, unknown>;
const wf = yaml.load(fs.readFileSync(FILE, "utf8")) as Obj;
const jobs = wf.jobs as Record<string, Obj>;

/** Every string (keys and values) in a parsed node. */
function strings(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) strings(n, out);
  else if (node && typeof node === "object") for (const [k, val] of Object.entries(node)) { out.push(k); strings(val, out); }
  return out;
}

function triggers(w: Obj): Obj {
  return ((w.on ?? (w as Obj)["true"]) ?? {}) as Obj;
}

const isLaunch = (bt: string) => {
  const meta = BUSINESS_TYPES[bt as BusinessTypeId];
  return meta !== undefined && (meta.maturity === "core" || meta.maturity === "beta");
};

/** THE POPULATION: launch verticals with a (non-onboarding) walk spec, from the real registry. */
const expectedSpecs = Object.values(walkSpecs)
  .filter((s) => !s.id.startsWith("onboarding-") && isLaunch(s.vertical))
  .map((s) => s.id)
  .sort();

const walkJob = jobs.walk;
const matrixSpecs = ((((walkJob?.strategy as Obj)?.matrix as Obj)?.spec ?? []) as string[]).map(String);

describe("coverage: the matrix is exactly the launch verticals with a walk spec", () => {
  it("the derived population is not vacuous (floor 5, one per launch vertical)", () => {
    expect(expectedSpecs.length).toBeGreaterThanOrEqual(5);
    const launchTypes = BUSINESS_TYPE_IDS.filter(isLaunch);
    expect(launchTypes.length).toBeGreaterThanOrEqual(5);
    // Each launch business type has its own walk — a launch vertical with no
    // spec is a vertical the nightly cannot prove at all.
    for (const bt of launchTypes) {
      const withSpec = expectedSpecs.filter((id) => walkSpecs[id].vertical === bt);
      expect(withSpec.length, `launch vertical ${bt} has no journey walk spec`).toBeGreaterThanOrEqual(1);
    }
  });

  it("every launch spec is in the matrix, and the matrix holds nothing else", () => {
    expect(matrixSpecs.length, "the walk job's matrix could not be read").toBeGreaterThan(0);
    for (const id of expectedSpecs) {
      expect(matrixSpecs, `launch spec "${id}" (${walkSpecs[id].vertical}) is missing from the nightly matrix`).toContain(id);
    }
    expect([...matrixSpecs].sort()).toEqual(expectedSpecs);
  });

  it("every matrix entry is a registered spec (the CLI would refuse an unknown id)", () => {
    for (const id of matrixSpecs) expect(Object.keys(walkSpecs)).toContain(id);
  });

  it("one vertical's failure cannot cancel the others", () => {
    expect((walkJob.strategy as Obj)["fail-fast"]).toBe(false);
  });

  it("the matrix job name is the prefix the founder-side reader keys on", () => {
    expect(String(walkJob.name)).toBe(`${NIGHTLY_WALK_JOB_PREFIX}\${{ matrix.spec }}`);
  });
});

describe("it runs by itself, on a schedule, off the stampede", () => {
  const on = triggers(wf);
  const crons = ((on.schedule ?? []) as Array<{ cron: string }>).map((s) => s.cron);

  it("is scheduled (and dispatchable by hand)", () => {
    expect(crons.length).toBe(1);
    expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  });

  it("the cron minute is not :00/:30 and no other scheduled workflow uses it", () => {
    const minute = crons[0].trim().split(/\s+/)[0];
    expect(minute).toMatch(/^\d+$/);
    expect(["0", "00", "30"]).not.toContain(minute);
    const others = fs
      .readdirSync(DIR)
      .filter((f) => /\.ya?ml$/.test(f) && f !== NIGHTLY_SELF_TEST_WORKFLOW_FILE)
      .flatMap((f) => {
        const o = triggers(yaml.load(fs.readFileSync(path.join(DIR, f), "utf8")) as Obj);
        return ((o.schedule ?? []) as Array<{ cron: string }>).map((s) => ({ f, minute: s.cron.trim().split(/\s+/)[0] }));
      });
    expect(others.length, "no other scheduled workflow was read — the collision check is vacuous").toBeGreaterThan(3);
    expect(others.filter((o) => o.minute === minute)).toEqual([]);
  });

  it("is concurrency-guarded and every job has a timeout", () => {
    expect((wf.concurrency as Obj)?.group).toBeTruthy();
    for (const [name, job] of Object.entries(jobs)) {
      expect(typeof job["timeout-minutes"], `job ${name} has no timeout`).toBe("number");
    }
  });
});

describe("containment: staging only, no deploy, no writes, no automatic model spend", () => {
  const all = strings(wf);
  const steps = Object.entries(jobs).flatMap(([job, j]) => ((j.steps ?? []) as Obj[]).map((s) => ({ job, s })));

  it("reads the steps it governs (vacuity)", () => {
    expect(steps.length).toBeGreaterThanOrEqual(10);
    expect(steps.filter(({ s }) => typeof s.run === "string").length).toBeGreaterThanOrEqual(4);
  });

  it("no step deploys, releases, or pushes", () => {
    const DEPLOY = [
      /\bfly(ctl)?\s+(deploy|secrets|scale|machines?|apps|releases?|image|volumes?|postgres)\b/i,
      /\bnpm\s+run\s+(deploy|release)\b/i,
      /\bgit\s+push\b/i,
      /\bvercel\b[^\n]*\b(deploy|--prod)\b/i,
      /\bgh\s+(workflow\s+run|release\s+create|pr\s+merge)\b/i,
    ];
    for (const { job, s } of steps) {
      const uses = String(s.uses ?? "");
      expect(uses, `${job}: a deploy action`).not.toMatch(/deploy|superfly|flyctl|vercel/i);
      const run = String(s.run ?? "");
      for (const re of DEPLOY) expect(run, `${job}: step "${String(s.name ?? s.uses)}" matches ${re}`).not.toMatch(re);
    }
    expect(all.join("\n")).not.toMatch(/\bFLY_API_TOKEN\b/);
  });

  it("every URL it names is staging (or the GitHub run link); never production", () => {
    const urls = all.flatMap((s) => s.match(/https?:\/\/[^\s"'`)]+/g) ?? []);
    expect(urls.length, "no URL was found — the host check is vacuous").toBeGreaterThan(0);
    for (const u of urls) {
      const host = normaliseHost(u.replace(/^https?:\/\//, "").split(/[/:$]/)[0]);
      // Exact hosts only: a substring test would pass `staging.evil.example`
      // or `acreos.io.staging-proxy.example`.
      expect(ALLOWED_WORKFLOW_HOSTS.has(host), `host ${host} is not staging or the GitHub run link`).toBe(true);
    }
    // Any production hostname at all, URL or not: compare whole host-like
    // tokens exactly (or by a leading-dot suffix), never an unanchored regex.
    expect(productionHostTokens(all.join("\n"))).toEqual([]);
  });

  it("the production-host predicate catches every spelling DNS treats as production (canary)", () => {
    // Each of these resolves to production; each must be caught.
    for (const spelling of [
      "acreos.io",
      "acreos.io.",
      "ACREOS.IO.",
      "api.acreos.io",
      "api.acreos.io.",
      "curl https://app.acreos.io./health",
    ]) {
      expect(productionHostTokens(spelling), spelling).not.toEqual([]);
    }
    // Different registrable domains are not production, and must not be flagged.
    for (const other of ["acreos-staging.fly.dev", "acreos.io.staging-proxy.example", "notacreos.io", "github.com"]) {
      expect(productionHostTokens(other), other).toEqual([]);
    }
    expect(ALLOWED_WORKFLOW_HOSTS.has(normaliseHost("acreos-staging.fly.dev."))).toBe(true);
    expect(ALLOWED_WORKFLOW_HOSTS.has(normaliseHost("acreos.io."))).toBe(false);
  });

  it("permissions: read-only, except the one standing-issue grant on preflight", () => {
    const top = wf.permissions as Obj;
    expect(top).toEqual({ contents: "read" });
    const writes: string[] = [];
    for (const [name, job] of Object.entries(jobs)) {
      const p = job.permissions;
      expect(p, `job ${name} must declare its permissions`).toBeTruthy();
      expect(typeof p, `job ${name} uses a permission shorthand`).toBe("object");
      for (const [scope, level] of Object.entries(p as Obj)) if (level !== "read" && level !== "none") writes.push(`${name}.${scope}=${String(level)}`);
    }
    expect(writes).toEqual(["preflight.issues=write"]);
  });

  it("secrets: only the reused staging token, the run's own token and the existing alert spine", () => {
    const refs = new Set(all.flatMap((s) => [...s.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1])));
    expect([...refs].sort()).toEqual(["DEPLOY_ALERT_WEBHOOK", "E2E_TEST_AUTH_TOKEN", "GITHUB_TOKEN"]);
    // Reused, not invented: the staging token secret is one another workflow already reads.
    const reusedBy = fs
      .readdirSync(DIR)
      .filter((f) => /\.ya?ml$/.test(f) && f !== NIGHTLY_SELF_TEST_WORKFLOW_FILE)
      .filter((f) => strings(yaml.load(fs.readFileSync(path.join(DIR, f), "utf8"))).some((s) => s.includes("secrets.E2E_TEST_AUTH_TOKEN")));
    expect(reusedBy.length).toBeGreaterThan(0);
    // And it is what the walk CLI reads.
    expect((walkJob.env as Obj).ACREOS_STAGING_E2E_TOKEN).toBe("${{ secrets.E2E_TEST_AUTH_TOKEN }}");
  });

  it("the walk runs the journey CLI with --no-model unless a person dispatched exercise_pax", () => {
    const walkStep = ((walkJob.steps ?? []) as Obj[]).find((s) => String(s.run ?? "").includes("scripts/run-journey-walk.ts"));
    expect(walkStep, "the walk job no longer runs scripts/run-journey-walk.ts").toBeDefined();
    const run = String(walkStep!.run);
    expect(run).toMatch(/MODEL_FLAG="--no-model"/);
    expect(run).toMatch(/run-journey-walk\.ts --spec "\$SPEC" \$MODEL_FLAG/);
    expect(run, "the walk must not be able to prompt on a TTY").toMatch(/<\s*\/dev\/null/);
    const exercise = String((walkJob.env as Obj).EXERCISE_PAX);
    expect(exercise).toContain("github.event_name == 'workflow_dispatch'");
    expect(exercise).not.toMatch(/schedule|vars\./);
    // The flag the workflow passes is one the CLI understands.
    expect(fs.readFileSync(path.join(ROOT, "scripts/run-journey-walk.ts"), "utf8")).toContain('arg === "--no-model"');
  });

  it("each walk is classified and reported, and the report reads verdicts back", () => {
    const runs = ((walkJob.steps ?? []) as Obj[]).map((s) => String(s.run ?? ""));
    expect(runs.some((r) => r.includes("scripts/nightly-self-test-verdict.ts"))).toBe(true);
    const reportRuns = ((jobs.report?.steps ?? []) as Obj[]).map((s) => String(s.run ?? ""));
    expect(reportRuns.some((r) => r.includes("scripts/nightly-self-test-report.ts"))).toBe(true);
    for (const f of ["scripts/nightly-self-test-verdict.ts", "scripts/nightly-self-test-report.ts", "scripts/run-journey-walk.ts"]) {
      expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true);
    }
  });
});

describe("the run report writes only registry values and literals to its files", () => {
  // The verdicts are read back from the GitHub API, so their text is untrusted.
  // Nothing derived from a verdict's free text or the reader's error text may
  // reach $GITHUB_STEP_SUMMARY (say) or $GITHUB_OUTPUT (appendFileSync).
  const REPORT = "scripts/nightly-self-test-report.ts";
  const UNTRUSTED_FIELDS = new Set(["reason", "specId", "failingStep", "vertical", "notRun", "needsOperatorInput", "recordPath"]);
  const src = ts.createSourceFile(REPORT, fs.readFileSync(path.join(ROOT, REPORT), "utf8"), ts.ScriptTarget.Latest, true);
  const writes: { callee: string; leaks: string[] }[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(src);
      if (callee === "say" || callee === "appendFileSync") {
        const leaks: string[] = [];
        const scan = (a: ts.Node): void => {
          // A property read of an untrusted field on anything but a registry spec (r.spec.id / f.spec.vertical).
          if (ts.isPropertyAccessExpression(a) && UNTRUSTED_FIELDS.has(a.name.text)) {
            const base = a.expression.getText(src);
            if (!/(^|\.)spec$/.test(base)) leaks.push(a.getText(src));
          }
          ts.forEachChild(a, scan);
        };
        n.arguments.forEach(scan);
        writes.push({ callee, leaks });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(src);

  it("finds the file writes it governs (not vacuous)", () => {
    expect(writes.filter((w) => w.callee === "say").length).toBeGreaterThanOrEqual(5);
    expect(writes.filter((w) => w.callee === "appendFileSync").length).toBeGreaterThanOrEqual(3);
  });

  it("no write carries a verdict's untrusted field", () => {
    expect(writes.flatMap((w) => w.leaks)).toEqual([]);
  });
});
