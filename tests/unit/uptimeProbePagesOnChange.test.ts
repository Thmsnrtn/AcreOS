/**
 * The outside-in uptime probe PAGES when prod's state changes — once on the way
 * down, once on the way back — and never stays quiet about a down tick it cannot
 * place.
 *
 * Before this, `uptime-probe.yml` recorded samples and nothing else: prod down
 * meant a gap in the samples and a green run, and the hourly release watchdog
 * was the only thing that could reach the founder's phone. Up to an hour of
 * silent outage on a product meant to run itself.
 *
 * These tests run the REAL `scripts/uptime-probe.sh` under bash, with stub
 * `curl` and `gh` binaries first on PATH:
 *   - `curl` answers /api/healthz from a queue of status codes, records the
 *     sample ingest and the webhook POSTs, and can be told the webhook is down;
 *   - `gh` emulates the runs API over a fixture: it applies `status=completed`
 *     from the query string the way GitHub does, then runs the script's own
 *     `--jq` filter with real jq, so the "exclude this run" filter is exercised
 *     rather than assumed.
 * The workflow pin at the bottom checks the yml actually runs this script with
 * the secrets and the `actions: read` permission the previous-run lookup needs.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import yaml from "js-yaml";

const ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/uptime-probe.sh");
const WORKFLOW = path.join(ROOT, ".github/workflows/uptime-probe.yml");

const CURL_STUB = `#!/usr/bin/env bash
# Stub curl: logs every call, answers by target URL.
log="$STUB_DIR/calls.log"
args="$*"
target=""
for a in "$@"; do case "$a" in http://*|https://*) target="$a" ;; esac; done
case "$target" in
  */api/healthz)
    code=$(head -n1 "$STUB_DIR/health" 2>/dev/null); sed -i '1d' "$STUB_DIR/health" 2>/dev/null
    echo "HEALTH $code" >> "$log"
    if [ "$code" = "ERR" ]; then exit 7; fi
    printf "%s" "$code"; exit 0 ;;
  */api/health/uptime-probe)
    echo "INGEST" >> "$log"; printf "200"; exit 0 ;;
  *)
    # Anything else is the alert webhook.
    body=""; prev=""
    for a in "$@"; do
      if [ "$prev" = "-d" ]; then body="$a"; fi
      if [ "$prev" = "-H" ]; then echo "HEADER $a" >> "$log"; fi
      prev="$a"
    done
    echo "PAGE $target :: $body" >> "$log"
    exit "\${STUB_WEBHOOK_RC:-0}" ;;
esac
`;

const GH_STUB = `#!/usr/bin/env bash
# Stub gh: emulates "gh api <path> --jq <filter>" over a runs fixture.
[ -n "\${STUB_GH_FAIL:-}" ] && { echo "gh: HTTP 500" >&2; exit 1; }
path="$2"; filter=""; prev=""
for a in "$@"; do [ "$prev" = "--jq" ] && filter="$a"; prev="$a"; done
echo "GH $path" >> "$STUB_DIR/calls.log"
data=$(cat "$STUB_DIR/runs.json")
case "$path" in
  *status=completed*) data=$(jq '.workflow_runs |= map(select(.status == "completed"))' <<<"$data") ;;
esac
jq -r "$filter" <<<"$data"
`;

let dir: string;

interface Run {
  /** healthz answers, in order; "ERR" makes curl itself fail. */
  health: string[];
  /** workflow_runs fixture for the previous-run lookup. */
  runs?: Array<{ id: number; status: string; conclusion: string | null }>;
  env?: Record<string, string | undefined>;
}

function runProbe({ health, runs = [], env = {} }: Run) {
  writeFileSync(path.join(dir, "health"), health.join("\n") + "\n");
  writeFileSync(path.join(dir, "runs.json"), JSON.stringify({ workflow_runs: runs }));
  writeFileSync(path.join(dir, "calls.log"), "");
  const fullEnv: Record<string, string> = {
    PATH: `${dir}/bin:${process.env.PATH}`,
    STUB_DIR: dir,
    URL: "https://prod.example.test",
    TOKEN: "probe-token",
    DEPLOY_ALERT_WEBHOOK: "https://ntfy.sh/example-topic",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_RUN_ID: "1000",
    GH_TOKEN: "dummy",
    UPTIME_RETRY_SECONDS: "0",
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete fullEnv[k];
    else fullEnv[k] = v;
  }
  const r = spawnSync("bash", [SCRIPT], { env: fullEnv, encoding: "utf8" });
  const calls = readFileSync(path.join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);
  return {
    status: r.status,
    out: (r.stdout ?? "") + (r.stderr ?? ""),
    calls,
    pages: calls.filter((c) => c.startsWith("PAGE ")),
    ingests: calls.filter((c) => c === "INGEST").length,
    healthChecks: calls.filter((c) => c.startsWith("HEALTH ")).length,
  };
}

// The current run (id 1000) is in progress and must never be read as "previous".
const prevSuccess = [
  { id: 1000, status: "in_progress", conclusion: null },
  { id: 999, status: "completed", conclusion: "success" },
  { id: 998, status: "completed", conclusion: "failure" },
];
const prevFailure = [
  { id: 1000, status: "in_progress", conclusion: null },
  { id: 999, status: "completed", conclusion: "failure" },
  { id: 998, status: "completed", conclusion: "success" },
];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "uptime-probe-"));
  spawnSync("mkdir", ["-p", path.join(dir, "bin")]);
  writeFileSync(path.join(dir, "bin/curl"), CURL_STUB);
  writeFileSync(path.join(dir, "bin/gh"), GH_STUB);
  chmodSync(path.join(dir, "bin/curl"), 0o755);
  chmodSync(path.join(dir, "bin/gh"), 0o755);
});
afterEach(() => {
  if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/uptime-probe.sh — page on a change of state, and only then", () => {
  it("is dormant without URL and TOKEN: exits 0 and touches nothing", () => {
    const r = runProbe({ health: ["500"], runs: prevSuccess, env: { URL: undefined } });
    expect(r.status).toBe(0);
    expect(r.out).toContain("probe dormant");
    expect(r.calls).toEqual([]);
  });

  it("up, previously up: records a sample, pages no one, exits 0", () => {
    const r = runProbe({ health: ["200"], runs: prevSuccess });
    expect(r.status).toBe(0);
    expect(r.ingests).toBe(1);
    expect(r.pages).toEqual([]);
  });

  it("down twice, previously up: pages DOWN once, records nothing, exits 1", () => {
    const r = runProbe({ health: ["503", "503"], runs: prevSuccess });
    expect(r.status).toBe(1);
    expect(r.healthChecks).toBe(2);
    expect(r.ingests).toBe(0);
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toContain("RangeMeridian is DOWN");
    expect(r.pages[0]).toContain("503");
    expect(r.calls).toContain("HEADER Priority: urgent");
  });

  it("down twice, previously down: still exits 1, but does not page again", () => {
    const r = runProbe({ health: ["503", "503"], runs: prevFailure });
    expect(r.status).toBe(1);
    expect(r.pages).toEqual([]);
    expect(r.out).toContain("already paged");
  });

  it("one dropped request is not an outage: down then up on the retry → no page, sample recorded", () => {
    const r = runProbe({ health: ["502", "200"], runs: prevSuccess });
    expect(r.status).toBe(0);
    expect(r.healthChecks).toBe(2);
    expect(r.ingests).toBe(1);
    expect(r.pages).toEqual([]);
  });

  it("curl itself failing (no connection) counts as down", () => {
    const r = runProbe({ health: ["ERR", "ERR"], runs: prevSuccess });
    expect(r.status).toBe(1);
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toContain("returned 000");
  });

  it("up, previously down: pages 'back up' once and exits 0", () => {
    const r = runProbe({ health: ["200"], runs: prevFailure });
    expect(r.status).toBe(0);
    expect(r.ingests).toBe(1);
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toContain("back up");
  });

  it("the run in progress is never mistaken for the previous run", () => {
    // GitHub lists this run first. Reading it ("success") would page as if
    // prod had just gone down; the previous run (a failure) says it was
    // already down and already paged.
    const r = runProbe({
      health: ["503", "503"],
      runs: [
        { id: 1000, status: "completed", conclusion: "success" }, // even if GitHub listed it
        { id: 999, status: "completed", conclusion: "failure" },
      ],
    });
    expect(r.out).toContain("previous run conclusion: failure");
    expect(r.pages).toEqual([]);
  });

  it("an unreadable previous run never silences a down tick: it pages", () => {
    const r = runProbe({ health: ["503", "503"], runs: prevFailure, env: { STUB_GH_FAIL: "1" } });
    expect(r.status).toBe(1);
    expect(r.out).toContain("previous run conclusion: unknown");
    expect(r.pages).toHaveLength(1);
  });

  it("the first ever run (no previous run) pages on down", () => {
    const r = runProbe({ health: ["503", "503"], runs: [{ id: 1000, status: "in_progress", conclusion: null }] });
    expect(r.out).toContain("previous run conclusion: none");
    expect(r.pages).toHaveLength(1);
  });

  it("no webhook: down still fails the run red and names the missing secret", () => {
    const r = runProbe({ health: ["503", "503"], runs: prevSuccess, env: { DEPLOY_ALERT_WEBHOOK: undefined } });
    expect(r.status).toBe(1);
    expect(r.pages).toEqual([]);
    expect(r.out).toMatch(/::error title=DEPLOY_ALERT_WEBHOOK secret is NOT set::/);
  });

  it("a webhook that refuses the POST is reported, not swallowed", () => {
    const r = runProbe({ health: ["503", "503"], runs: prevSuccess, env: { STUB_WEBHOOK_RC: "22" } });
    expect(r.status).toBe(1);
    expect(r.pages).toHaveLength(1);
    expect(r.out).toMatch(/::error title=Uptime page NOT delivered::/);
  });

  it("Slack/Discord webhooks get a JSON body carrying the message", () => {
    const r = runProbe({
      health: ["503", "503"],
      runs: prevSuccess,
      env: { DEPLOY_ALERT_WEBHOOK: "https://hooks.example.test/services/x" },
    });
    expect(r.pages).toHaveLength(1);
    const body = r.pages[0].split(" :: ")[1];
    const parsed = JSON.parse(body);
    expect(parsed.text).toContain("RangeMeridian is DOWN");
    expect(parsed.content).toBe(parsed.text);
  });
});

describe(".github/workflows/uptime-probe.yml runs the paging script", () => {
  const wf = yaml.load(readFileSync(WORKFLOW, "utf8")) as Record<string, any>;
  const steps: Array<Record<string, any>> = wf.jobs.probe.steps;

  it("can read its own previous runs", () => {
    expect(wf.permissions.actions).toBe("read");
  });

  it("checks the script out and runs it with the probe secrets, the alert webhook and a token", () => {
    const checkout = steps.find((s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"));
    expect(checkout, "no checkout step: the script would not exist on the runner").toBeTruthy();
    const probe = steps.find((s) => typeof s.run === "string" && /\bbash scripts\/uptime-probe\.sh\b/.test(s.run));
    expect(probe, "no step runs scripts/uptime-probe.sh").toBeTruthy();
    expect(probe!.env.URL).toMatch(/secrets\.UPTIME_PROBE_URL/);
    expect(probe!.env.TOKEN).toMatch(/secrets\.UPTIME_PROBE_TOKEN/);
    expect(probe!.env.DEPLOY_ALERT_WEBHOOK).toMatch(/secrets\.DEPLOY_ALERT_WEBHOOK/);
    expect(probe!.env.GH_TOKEN).toMatch(/github\.token|secrets\.GITHUB_TOKEN/);
    // The checkout and the probe are gated on the same armed output, so a
    // dormant probe stays a clean no-op and an armed one always has its script.
    expect(checkout!.if).toBe(probe!.if);
  });
});
