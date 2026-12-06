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
