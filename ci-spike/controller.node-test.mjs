// acreos-ci-controller — behavior tests (node:test, zero-dependency).
//
// Run:  node --test ci-spike/controller.node-test.mjs
//
// The filename deliberately stays OUTSIDE the repo vitest include
// ("**/*.test.mjs"): this file imports the controller module, and the
// repo suite must never sweep it. The controller only boots (port +
// reaper timer) when it is the main program, so importing it here is
// side-effect free apart from its decision log lines on stdout.
//
// Covered:
//  - the Guard 3 workflow allowlist: parsing, SPIKE_WORKFLOWS superseding
//    SPIKE_WORKFLOW, legacy single-name behavior preserved, and the
//    queued-job handler accepting allowlisted workflows (incl. "CI")
//    while still rejecting everything else;
//  - the boot pending-list rebuild: selection under the same guards
//    (label, allowlist, head-repo/fork, still-queued), dedupe against
//    jobs already pending, and failure tolerance (a GitHub list error
//    never throws out of the rebuild).
//  - runner lifetime (2026-12-17): the 240-minute cap default and its
//    parse; workflow_job state tracking (in_progress marks busy,
//    completed clears, queued skipped, late in_progress after completed
//    ignored); the reaper never destroys a busy machine past the cap
//    ("reap_deferred"), reaps a jobless one, releases a busy mark only on
//    GitHub reporting the job completed (a failed read keeps the
//    machine); and the boot rebuild re-seeds busy marks.

import { test } from "node:test";
import assert from "node:assert/strict";

let importCounter = 0;
// Import a fresh module instance with the given env applied first — the
// controller reads its env at module load, exactly as at boot.
async function freshController(env) {
  for (const k of [
    "SPIKE_WORKFLOWS",
    "SPIKE_WORKFLOW",
    "SPIKE_LABEL",
    "GH_JIT_TOKEN",
    "FLY_API_TOKEN",
    "GH_REPO",
    "MAX_MACHINE_AGE_MIN",
  ])
    delete process.env[k];
  Object.assign(process.env, env);
  const url = new URL("./controller.mjs", import.meta.url);
  url.search = `fresh=${++importCounter}`;
  return import(url.href);
}

const NO_CREDS = { GH_JIT_TOKEN: "", FLY_API_TOKEN: "" };

function queuedPayload({ workflow, labels, repo = "Thmsnrtn/AcreOS" }) {
  return {
    action: "queued",
    workflow_job: {
      id: 4242,
      run_id: 9797,
      workflow_name: workflow,
      labels,
    },
    repository: { full_name: repo },
  };
}

test("parseWorkflowAllowlist: list parsing, trimming, fallback", async () => {
  const { parseWorkflowAllowlist } = await freshController(NO_CREDS);
  assert.deepEqual(parseWorkflowAllowlist("Test,CI", "Test"), ["Test", "CI"]);
  assert.deepEqual(parseWorkflowAllowlist(" Test ,  CI ", "Test"), [
    "Test",
    "CI",
  ]);
  assert.deepEqual(parseWorkflowAllowlist("CI", "Test"), ["CI"]); // list supersedes single
  assert.deepEqual(parseWorkflowAllowlist(undefined, "Test"), ["Test"]);
  assert.deepEqual(parseWorkflowAllowlist("", "Test"), ["Test"]);
  assert.deepEqual(parseWorkflowAllowlist("  ", "Test"), ["Test"]);
  assert.deepEqual(parseWorkflowAllowlist(undefined, undefined), []);
});

test("isWorkflowAllowed: membership only", async () => {
  const { isWorkflowAllowed } = await freshController(NO_CREDS);
  assert.equal(isWorkflowAllowed("CI", ["Test", "CI"]), true);
  assert.equal(isWorkflowAllowed("Test", ["Test", "CI"]), true);
  assert.equal(isWorkflowAllowed("Deploy", ["Test", "CI"]), false);
  assert.equal(isWorkflowAllowed("ci", ["Test", "CI"]), false); // exact match
});

test("Guard 3 with SPIKE_WORKFLOWS=Test,CI: CI and Test pass, others rejected", async () => {
  const ctl = await freshController({
    ...NO_CREDS,
    SPIKE_WORKFLOWS: "Test,CI",
    SPIKE_LABEL: "fly-ci",
  });
  // No credentials provisioned: a job that passes every guard records
  // would_spawn; a rejected job records guard_reject before that point.
  const ci = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "CI", labels: ["self-hosted", "fly-ci"] }),
  );
  assert.equal(ci.kind, "would_spawn");

  const tst = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "Test", labels: ["self-hosted", "fly-ci"] }),
  );
  assert.equal(tst.kind, "would_spawn");

  const other = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "Deploy", labels: ["self-hosted", "fly-ci"] }),
  );
  assert.equal(other.kind, "guard_reject");
  assert.equal(other.reason, "workflow mismatch");

  // Guard 2 still applies inside an allowlisted workflow.
  const noLabel = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "CI", labels: ["self-hosted"] }),
  );
  assert.equal(noLabel.kind, "ignore");

  // Guard 1 still applies.
  const wrongRepo = await ctl.handleWorkflowJob(
    queuedPayload({
      workflow: "CI",
      labels: ["self-hosted", "fly-ci"],
      repo: "someone/else",
    }),
  );
  assert.equal(wrongRepo.kind, "guard_reject");
  assert.equal(wrongRepo.reason, "repo mismatch");
});

test("Guard 3 legacy behavior: only SPIKE_WORKFLOW set -> CI still rejected", async () => {
  const ctl = await freshController({
    ...NO_CREDS,
    SPIKE_WORKFLOW: "Test",
    SPIKE_LABEL: "fly-ci",
  });
  const ci = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "CI", labels: ["self-hosted", "fly-ci"] }),
  );
  assert.equal(ci.kind, "guard_reject");
  assert.equal(ci.reason, "workflow mismatch");
  const tst = await ctl.handleWorkflowJob(
    queuedPayload({ workflow: "Test", labels: ["self-hosted", "fly-ci"] }),
  );
  assert.equal(tst.kind, "would_spawn");
});

const HEAD_OK = { full_name: "Thmsnrtn/AcreOS", fork: false };
function runFixture({ id, name, head = HEAD_OK }) {
  return { id, name, head_repository: head };
}
function jobFixture({ id, run_id, status = "queued", labels = ["self-hosted", "fly-ci"] }) {
  return { id, run_id, status, labels };
}

test("selectPendingRebuild: same guards as the webhook path", async () => {
  const { selectPendingRebuild } = await freshController({
    ...NO_CREDS,
    SPIKE_LABEL: "fly-ci",
  });
  const allow = ["Test", "CI"];
  const entries = selectPendingRebuild(
    [
      {
        run: runFixture({ id: 100, name: "Test" }),
        jobs: [
          jobFixture({ id: 1, run_id: 100 }), // queued + label -> in
          jobFixture({ id: 2, run_id: 100, status: "in_progress" }), // not queued -> out
          jobFixture({ id: 3, run_id: 100, labels: ["self-hosted"] }), // no spike label -> out
        ],
      },
      {
        run: runFixture({ id: 200, name: "CI" }),
        jobs: [jobFixture({ id: 4, run_id: 200 })], // allowlisted -> in
      },
      {
        run: runFixture({ id: 300, name: "Deploy" }),
        jobs: [jobFixture({ id: 5, run_id: 300 })], // not allowlisted -> out
      },
      {
        run: runFixture({
          id: 400,
          name: "Test",
          head: { full_name: "Thmsnrtn/AcreOS", fork: true },
        }),
        jobs: [jobFixture({ id: 6, run_id: 400 })], // fork -> out
      },
      {
        run: runFixture({
          id: 500,
          name: "Test",
          head: { full_name: "fork-owner/AcreOS", fork: true },
        }),
        jobs: [jobFixture({ id: 7, run_id: 500 })], // head repo mismatch -> out
      },
      {
        run: { id: 600, name: "Test", head_repository: null },
        jobs: [jobFixture({ id: 8, run_id: 600 })], // no head repo -> fail closed, out
      },
    ],
    allow,
  );
  assert.deepEqual(
    entries.map((e) => e.job_id),
    [1, 4],
  );
  assert.deepEqual(
    entries.map((e) => e.base.workflow),
    ["Test", "CI"],
  );
  assert.equal(entries[0].run_id, 100);
  assert.equal(entries[0].base.repo, "Thmsnrtn/AcreOS");
  assert.equal(entries[0].base.action, "queued");
});

test("rebuildPendingFromGitHub: enqueues guarded queued jobs, dedupes, drains", async () => {
  const ctl = await freshController({
    ...NO_CREDS,
    SPIKE_WORKFLOWS: "Test,CI",
    SPIKE_LABEL: "fly-ci",
  });
  const runsByStatus = {
    queued: [runFixture({ id: 100, name: "Test" }), runFixture({ id: 200, name: "CI" })],
    in_progress: [runFixture({ id: 300, name: "Test" })],
  };
  const jobsByRun = {
    100: [jobFixture({ id: 1, run_id: 100 })],
    200: [jobFixture({ id: 2, run_id: 200 })],
    300: [jobFixture({ id: 3, run_id: 300, status: "in_progress" })], // not queued -> out
  };
  let drains = 0;
  const deps = {
    listRuns: async (status, page) => (page === 1 ? runsByStatus[status] || [] : []),
    listJobs: async (runId) => jobsByRun[runId] || [],
    drain: async () => {
      drains++;
    },
  };
  const first = await ctl.rebuildPendingFromGitHub(deps);
  assert.equal(first.found, 2);
  assert.deepEqual(
    ctl.snapshotPending().map((p) => p.job_id),
    [1, 2],
  );
  assert.equal(drains, 1);

  // A second rebuild over the same GitHub state adds nothing.
  const second = await ctl.rebuildPendingFromGitHub(deps);
  assert.equal(second.found, 2);
  assert.equal(ctl.snapshotPending().length, 2);
  assert.equal(drains, 2);
});

test("rebuildPendingFromGitHub: a GitHub list failure is swallowed, drain still runs", async () => {
  const ctl = await freshController({
    ...NO_CREDS,
    SPIKE_WORKFLOWS: "Test,CI",
    SPIKE_LABEL: "fly-ci",
  });
  let drains = 0;
  const result = await ctl.rebuildPendingFromGitHub({
    listRuns: async () => {
      throw new Error("GitHub -> 503");
    },
    listJobs: async () => [],
    drain: async () => {
      drains++;
    },
  });
  assert.equal(result.found, 0);
  assert.equal(ctl.snapshotPending().length, 0);
  assert.equal(drains, 1);
});

// ---------------------------------------------------------------------------
// Runner lifetime: cap default + state-aware reaper (2026-12-17)

const MIN = 60000;
const T0 = Date.parse("2026-12-17T12:00:00Z");
function spikeMachine(name, ageMin, id = `m-${name}`) {
  return {
    id,
    name,
    created_at: new Date(T0 - ageMin * MIN).toISOString(),
    config: { metadata: { spike: "fly-ci", role: "runner" } },
  };
}
function jobEvent(action, runner, { id = 501, run_id = 77, repo = "Thmsnrtn/AcreOS" } = {}) {
  return {
    action,
    workflow_job: { id, run_id, workflow_name: "Test", labels: ["fly-ci-spike"], runner_name: runner },
    repository: { full_name: repo },
  };
}
// A fake Fly API over a fixed machine list, recording DELETEs.
function fakeFly(machines) {
  const deleted = [];
  const fly = async (method, path) => {
    if (method === "GET" && path === "/machines") return machines;
    if (method === "DELETE") {
      deleted.push(path.split("/")[2].split("?")[0]);
      return null;
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { fly, deleted };
}

test("parseAgeCapMinutes: default 240, honours a valid env, refuses junk", async () => {
  const { parseAgeCapMinutes } = await freshController(NO_CREDS);
  assert.equal(parseAgeCapMinutes(undefined), 240);
  assert.equal(parseAgeCapMinutes(""), 240);
  assert.equal(parseAgeCapMinutes("90"), 90);
  assert.equal(parseAgeCapMinutes("abc"), 240);
  assert.equal(parseAgeCapMinutes("0"), 240);
  assert.equal(parseAgeCapMinutes("-5"), 240);
});

test("reaper default cap is 240: a jobless 200-minute machine is kept, 250 reaped", async () => {
  const c = await freshController(NO_CREDS);
  const { fly, deleted } = fakeFly([
    spikeMachine("fly-spike-1-200", 200),
    spikeMachine("fly-spike-1-250", 250),
  ]);
  await c.reaper({ flyMachines: fly, nowMs: T0 });
  assert.deepEqual(deleted, ["m-fly-spike-1-250"]);
});

test("runnerStateTransition: in_progress busy, completed clear, queued and foreign runners skip", async () => {
  const { runnerStateTransition } = await freshController(NO_CREDS);
  assert.equal(runnerStateTransition(jobEvent("in_progress", "fly-spike-9-1")).op, "busy");
  assert.equal(runnerStateTransition(jobEvent("completed", "fly-spike-9-1")).op, "clear");
  assert.equal(runnerStateTransition(jobEvent("queued", "fly-spike-9-1")).op, "skip");
  assert.equal(runnerStateTransition(jobEvent("in_progress", "GitHub Actions 12")).op, "skip");
  assert.equal(runnerStateTransition(jobEvent("in_progress", undefined)).op, "skip");
});

test("reaperDecision: skip non-spike, keep under cap, defer busy over cap, reap jobless over cap", async () => {
  const { reaperDecision } = await freshController(NO_CREDS);
  const busy = new Map([["fly-spike-b", { job_id: 1, run_id: 2 }]]);
  const opts = { nowMs: T0, maxAgeMin: 240, busy };
  assert.equal(reaperDecision({ config: { metadata: {} } }, opts).action, "skip");
  assert.equal(reaperDecision(spikeMachine("fly-spike-b", 100), opts).action, "keep");
  assert.equal(reaperDecision(spikeMachine("fly-spike-b", 300), opts).action, "defer");
  assert.equal(reaperDecision(spikeMachine("fly-spike-j", 300), opts).action, "reap");
  assert.equal(reaperDecision({ ...spikeMachine("fly-spike-j", 300), created_at: "nope" }, opts).action, "keep");
});

test("reaper never destroys a busy machine past the cap; reaps it once completed", async () => {
  const c = await freshController(NO_CREDS);
  const m = spikeMachine("fly-spike-77-501", 400);
  await c.handleWorkflowJob(jobEvent("in_progress", m.name));
  let f = fakeFly([m]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(f.deleted, [], "busy machine past the cap must survive");
  await c.handleWorkflowJob(jobEvent("completed", m.name));
  f = fakeFly([m]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(f.deleted, [m.id], "jobless after completion: reaped");
});

test("a late in_progress after completed does not re-mark the runner busy", async () => {
  const c = await freshController(NO_CREDS);
  const m = spikeMachine("fly-spike-77-502", 400);
  await c.handleWorkflowJob(jobEvent("completed", m.name, { id: 502 }));
  await c.handleWorkflowJob(jobEvent("in_progress", m.name, { id: 502 }));
  assert.equal(c.snapshotRunnerState().busy.length, 0);
  const f = fakeFly([m]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(f.deleted, [m.id]);
});

test("another repo's events cannot mark a runner busy", async () => {
  const c = await freshController(NO_CREDS);
  const m = spikeMachine("fly-spike-77-503", 400);
  await c.handleWorkflowJob(jobEvent("in_progress", m.name, { id: 503, repo: "evil/fork" }));
  const f = fakeFly([m]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(f.deleted, [m.id]);
});

test("deferred machine: GitHub 'completed' releases it; in_progress or a failed read keeps it", async () => {
  const c = await freshController(NO_CREDS);
  const a = spikeMachine("fly-spike-77-601", 400);
  const b = spikeMachine("fly-spike-77-602", 400);
  const d = spikeMachine("fly-spike-77-603", 400);
  await c.handleWorkflowJob(jobEvent("in_progress", a.name, { id: 601 }));
  await c.handleWorkflowJob(jobEvent("in_progress", b.name, { id: 602 }));
  await c.handleWorkflowJob(jobEvent("in_progress", d.name, { id: 603 }));
  const readJob = async (id) => {
    if (id === 601) return { id, status: "completed" };
    if (id === 602) return { id, status: "in_progress" };
    throw new Error("GitHub 502");
  };
  const f = fakeFly([a, b, d]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0, readJob });
  assert.deepEqual(f.deleted, [a.id]);
  assert.deepEqual(c.snapshotRunnerState().busy.map((x) => x.runner).sort(), [b.name, d.name]);
});

test("busyStillHolds: only an explicit completed releases", async () => {
  const { busyStillHolds } = await freshController(NO_CREDS);
  assert.equal(busyStillHolds({ status: "completed" }), false);
  assert.equal(busyStillHolds({ status: "in_progress" }), true);
  assert.equal(busyStillHolds({ status: "queued" }), true);
  assert.equal(busyStillHolds(null), true);
  assert.equal(busyStillHolds(undefined), true);
});

test("boot rebuild re-seeds busy marks from GitHub in_progress jobs", async () => {
  const c = await freshController({ ...NO_CREDS, SPIKE_WORKFLOWS: "Test,CI" });
  const run = { id: 77, name: "Test", head_repository: { full_name: "Thmsnrtn/AcreOS", fork: false } };
  const jobs = [
    { id: 701, run_id: 77, status: "in_progress", runner_name: "fly-spike-77-701", labels: ["fly-ci-spike"] },
    { id: 702, run_id: 77, status: "in_progress", runner_name: "GitHub Actions 3", labels: ["ubuntu-latest"] },
    { id: 703, run_id: 77, status: "completed", runner_name: "fly-spike-77-703", labels: ["fly-ci-spike"] },
  ];
  assert.deepEqual(c.selectBusyRebuild([{ run, jobs }]).map((b) => b.runner), ["fly-spike-77-701"]);
  await c.rebuildPendingFromGitHub({
    listRuns: async (status, page) => (status === "in_progress" && page === 1 ? [run] : []),
    listJobs: async () => jobs,
    drain: async () => {},
  });
  const m = spikeMachine("fly-spike-77-701", 400);
  const f = fakeFly([m]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(f.deleted, [], "a machine busy before the restart survives the first sweep after it");
});

test("runner state is dropped once its machine is gone", async () => {
  const c = await freshController(NO_CREDS);
  await c.handleWorkflowJob(jobEvent("in_progress", "fly-spike-77-801", { id: 801 }));
  await c.handleWorkflowJob(jobEvent("completed", "fly-spike-77-802", { id: 802 }));
  const f = fakeFly([]);
  await c.reaper({ flyMachines: f.fly, nowMs: T0 });
  assert.deepEqual(c.snapshotRunnerState(), { busy: [], done: [] });
});
