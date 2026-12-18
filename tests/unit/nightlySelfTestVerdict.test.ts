/**
 * The nightly self-test verdict contract (shared/evidence/nightlySelfTest.ts).
 *
 * The classifier reads the evidence record the journey runner WRITES, so these
 * tests never hand-write a record: every record here is rendered by the real
 * `renderWalkRecord` from a real `runWalk` report, and the operator-input stop
 * is produced by the real `StagingDriver.collectManualInput`. If the renderer
 * or the driver's messages drift, these go red instead of the nightly silently
 * mislabelling a vertical.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defineWalkSpec, withModelLegsAsManual } from "../journey/walk-spec";
import type { WalkSpec, WalkStep } from "../journey/walk-spec";
import { renderWalkRecord, runWalk } from "../journey/runner";
import type { WalkDriver } from "../journey/runner";
import { StagingDriver } from "../journey/drivers/staging";
import { walkSpecs } from "../journey/specs/index";
import { stripComments } from "../helpers/stripComments";
import {
  classifyNightlyWalk,
  decodeVerdictAnnotation,
  githubOutputValue,
  markdownTableCell,
  verdictAnnotationLine,
} from "../../shared/evidence/nightlySelfTest";

function step(id: string, overrides: Partial<WalkStep> = {}): WalkStep {
  return {
    id,
    title: `Step ${id}`,
    kind: "api",
    how: "Call the API.",
    mustObserve: "200.",
    async run() {
      return { observed: { status: 200 } };
    },
    ...overrides,
  };
}

function spec(steps: WalkStep[]): WalkSpec {
  return defineWalkSpec({
    id: "nightly-fixture",
    vertical: "note_investor",
    title: "Fixture walk",
    version: 1,
    fences: { noSend: true, noRealMoney: true, stagingOnly: true },
    org: { businessType: "note_investor", nameSuffix: "Fixture LLC", skipSampleData: true },
    cleanupTables: ["deals"],
    steps,
  });
}

const paxLeg = (ran: { n: number }): WalkStep =>
  step("pax-leg", {
    kind: "pax",
    paxState: "exercised",
    async run() {
      ran.n += 1;
      return { observed: { exercised: true } };
    },
  });

/** A staging-shaped driver: no SQL, unobservable transport, and the REAL staging collector. */
function stagingLike(manualInputs: Record<string, string> = {}): WalkDriver {
  const real = new StagingDriver({ token: "unit-test-token", baseUrl: "https://acreos-staging.example", manualInputs });
  return {
    name: "staging",
    label: "staging (unit fixture)",
    setupOrg: async () => ({ orgId: 7 }),
    api: async () => ({ status: 200, body: {} }),
    sql: async () => {
      throw new Error("no sql on staging");
    },
    sentCount: () => null,
    version: async () => ({ sha: "unknown" }),
    cleanup: async () => {},
    collectManualInput: (s) => real.collectManualInput(s),
  };
}

async function classify(s: WalkSpec, driver: WalkDriver, exitOverride?: number) {
  const report = await runWalk(s, driver);
  const record = renderWalkRecord(report);
  const exitCode = exitOverride ?? (report.passed ? 0 : report.verdict.startsWith("PARTIAL") ? 2 : 1);
  return classifyNightlyWalk({
    specId: s.id,
    vertical: s.vertical,
    exitCode,
    record,
    recordPath: `docs/evidence/x/${s.id}-journey-walk.md`,
    runAt: "2026-12-19T08:47:00Z",
    specStepIds: s.steps.map((x) => x.id),
    collectsByStep: Object.fromEntries(s.steps.filter((x) => x.collects?.length).map((x) => [x.id, x.collects!.map((c) => c.key)])),
  });
}

describe("classifyNightlyWalk over real runner records", () => {
  it("a full green walk is PASS with no step", async () => {
    const v = await classify(spec([step("a"), paxLeg({ n: 0 }), step("b")]), stagingLike());
    expect(v.verdict).toBe("PASS");
    expect(v.failingStep).toBeNull();
    expect(v.notRun).toEqual([]);
  });

  it("a failed step is FAIL naming that step, and every later step is listed as not run", async () => {
    const s = spec([
      step("a"),
      step("breaks", {
        async run(ctx) {
          ctx.check(false, "payoff principal must be 8425000 cents, got 0");
          return { observed: {} };
        },
      }),
      paxLeg({ n: 0 }),
      step("c"),
    ]);
    const v = await classify(s, stagingLike());
    expect(v.verdict).toBe("FAIL");
    expect(v.failingStep).toBe("breaks");
    expect(v.reason).toContain("payoff principal must be 8425000");
    expect(v.notRun).toEqual(["pax-leg", "c"]);
  });

  it("a manual step (UI-only / e-sign) is PARTIAL naming the step, never PASS", async () => {
    const s = spec([
      step("a"),
      step("esign", { kind: "manual", staging: { mode: "manual", note: "Sign on the customer's own e-sign rail." } }),
      paxLeg({ n: 0 }),
      step("b"),
    ]);
    const v = await classify(s, stagingLike());
    expect(v.verdict).toBe("PARTIAL");
    expect(v.failingStep).toBe("esign");
    expect(v.notRun).toEqual(["esign"]);
  });

  it("a step that needs an operator-only value stops the walk: PARTIAL, step + keys named, later steps not run", async () => {
    const s = spec([
      step("a"),
      step("assignments-draft", {
        kind: "sql",
        staging: { mode: "manual", note: "Create two draft assignments in the UI." },
        collects: [
          { key: "txAssignment", prompt: "TX assignment id" },
          { key: "ilAssignment", prompt: "IL assignment id" },
        ],
      }),
      paxLeg({ n: 0 }),
      step("b"),
    ]);
    const v = await classify(s, stagingLike());
    expect(v.verdict).toBe("PARTIAL");
    expect(v.failingStep).toBe("assignments-draft");
    expect(v.needsOperatorInput).toEqual(["txAssignment", "ilAssignment"]);
    expect(v.notRun).toEqual(["assignments-draft", "pax-leg", "b"]);
    expect(v.reason).toMatch(/only an operator can supply/);
  });

  it("the same stop WITH the operator's values supplied runs through", async () => {
    const s = spec([
      step("assignments-draft", {
        kind: "sql",
        staging: { mode: "manual", note: "UI." },
        collects: [{ key: "txAssignment", prompt: "id" }],
      }),
      paxLeg({ n: 0 }),
    ]);
    const v = await classify(s, stagingLike({ txAssignment: "12" }));
    // The collect succeeded, the step is still an operator act → PARTIAL on that step, nothing unreached.
    expect(v.verdict).toBe("PARTIAL");
    expect(v.needsOperatorInput).toEqual([]);
    expect(v.notRun).toEqual(["assignments-draft"]);
  });

  it("an ordinary failure on a collects step is still a FAIL (the signature, not the step, decides)", async () => {
    const s = spec([
      step("collector", {
        collects: [{ key: "k", prompt: "p" }],
        staging: { mode: "manual", note: "UI." },
      }),
      paxLeg({ n: 0 }),
    ]);
    const report = await runWalk(s, { ...stagingLike(), collectManualInput: async () => { throw new Error("staging answered 500"); } });
    const v = classifyNightlyWalk({
      specId: s.id, vertical: s.vertical, exitCode: 1, record: renderWalkRecord(report), recordPath: "r.md",
      runAt: "t", specStepIds: s.steps.map((x) => x.id), collectsByStep: { collector: ["k"] },
    });
    expect(v.verdict).toBe("FAIL");
    expect(v.failingStep).toBe("collector");
  });

  it("no record (the walk never started) is FAIL with the start error, never a missing row", () => {
    const v = classifyNightlyWalk({
      specId: "notes", vertical: "note_investor", exitCode: 1, record: null, recordPath: null,
      startError: "staging setupOrg: GET /api/organization returned 401", runAt: "t", specStepIds: ["a", "b"], collectsByStep: {},
    });
    expect(v.verdict).toBe("FAIL");
    expect(v.reason).toContain("did not start");
    expect(v.reason).toContain("401");
    expect(v.notRun).toEqual(["a", "b"]);
  });

  it("an exit code that disagrees with the record is FAIL (one of them is lying)", async () => {
    const v = await classify(spec([step("a"), paxLeg({ n: 0 })]), stagingLike(), 2);
    expect(v.verdict).toBe("FAIL");
    expect(v.reason).toMatch(/disagrees/);
  });

  it("a killed runner (exit 137) is FAIL", () => {
    const v = classifyNightlyWalk({ specId: "tax", vertical: "tax_lien_deed", exitCode: 137, record: null, recordPath: null, runAt: "t", specStepIds: [], collectsByStep: {} });
    expect(v.verdict).toBe("FAIL");
  });
});

describe("--no-model: exercised Pax legs are recorded NOT RUN, never executed", () => {
  it("the leg's run is not called, the record names it, the walk is PARTIAL", async () => {
    const ran = { n: 0 };
    const s = withModelLegsAsManual(spec([step("a"), paxLeg(ran), step("b")]), "nightly: no model turn");
    const v = await classify(s, stagingLike());
    expect(ran.n).toBe(0);
    expect(v.verdict).toBe("PARTIAL");
    expect(v.failingStep).toBe("pax-leg");
    // The later API step still ran — a skipped read leg does not stop the walk.
    expect(v.notRun).toEqual(["pax-leg"]);
  });

  it("every registered launch spec still validates after the transform", async () => {
    const { validateWalkSpec } = await import("../journey/walk-spec");
    for (const id of ["land", "notes", "wholesale", "buy-and-hold", "tax"]) {
      const transformed = withModelLegsAsManual(walkSpecs[id], "n");
      expect(validateWalkSpec(transformed), id).toEqual([]);
      const exercised = walkSpecs[id].steps.filter((x) => x.kind === "pax" && x.paxState === "exercised").map((x) => x.id);
      for (const legId of exercised) {
        expect(transformed.steps.find((x) => x.id === legId)!.staging?.mode, `${id}/${legId}`).toBe("manual");
      }
    }
  });
});

describe("the parser reads what the renderer writes", () => {
  it("every step row of a real record is read, with its id and status", async () => {
    // A FAIL at the last of three steps: the classifier can only name it, and
    // list nothing as unreached, if it parsed all three rows (ids with dashes included).
    const s = spec([
      step("a"),
      step("b-with-dash"),
      paxLeg({ n: 0 }),
      step("last-one", {
        async run(ctx) {
          ctx.check(false, "boom");
          return { observed: {} };
        },
      }),
    ]);
    const v = await classify(s, stagingLike());
    expect(v.verdict).toBe("FAIL");
    expect(v.failingStep).toBe("last-one");
    expect(v.notRun).toEqual([]);
    expect(v.vertical).toBe("note_investor");
  });

  it("the CLI's no-TTY message — the one CI actually hits — is read as an operator-input stop", async () => {
    const cli = stripComments(readFileSync(path.resolve(process.cwd(), "scripts/run-journey-walk.ts"), "utf8"));
    const m = /`(step \$\{step\.id\} needs operator values but stdin is not a TTY[^`]*)`/.exec(cli);
    expect(m, "the CLI's no-TTY refusal moved — update the signature in shared/evidence/nightlySelfTest.ts").not.toBeNull();
    const s = spec([
      step("needs-ids", { kind: "sql", staging: { mode: "manual", note: "UI." }, collects: [{ key: "dealId", prompt: "id" }] }),
      paxLeg({ n: 0 }),
    ]);
    const report = await runWalk(s, {
      ...stagingLike(),
      collectManualInput: async (st) => {
        throw new Error(m![1].replace(/\$\{step\.id\}/, st.id));
      },
    });
    const v = classifyNightlyWalk({
      specId: s.id, vertical: s.vertical, exitCode: 1, record: renderWalkRecord(report), recordPath: "r.md",
      runAt: "t", specStepIds: s.steps.map((x) => x.id), collectsByStep: { "needs-ids": ["dealId"] },
    });
    expect(v.verdict).toBe("PARTIAL");
    expect(v.needsOperatorInput).toEqual(["dealId"]);
  });
});

describe("the annotation round-trip", () => {
  it("encodes one line and decodes back to the same verdict (after GitHub's unescape)", () => {
    const v = classifyNightlyWalk({
      specId: "notes", vertical: "note_investor", exitCode: 1, record: null, recordPath: null,
      startError: "100% broken\nsecond line", runAt: "2026-12-19T08:47:00Z", specStepIds: ["a"], collectsByStep: {},
    });
    const line = verdictAnnotationLine(v);
    expect(line.startsWith("::error title=nightly-self-test-verdict::")).toBe(true);
    expect(line.includes("\n")).toBe(false);
    const data = line.slice(line.indexOf("::", 2) + 2).replace(/%0A/g, "\n").replace(/%0D/g, "\r").replace(/%25/g, "%");
    expect(decodeVerdictAnnotation(data)).toEqual(v);
  });

  it("rejects messages that are not verdicts", () => {
    expect(decodeVerdictAnnotation("not json")).toBeNull();
    expect(decodeVerdictAnnotation(JSON.stringify({ specId: "x", vertical: "y", verdict: "GREEN", reason: "r", runAt: "t" }))).toBeNull();
  });
});

describe("text read back from the API cannot break the summary table or forge a step output", () => {
  it("markdownTableCell escapes the backslash before the pipe, and flattens line breaks", () => {
    expect(markdownTableCell("a|b")).toBe("a\\|b");
    // A trailing backslash must not swallow the escape in front of the next pipe.
    expect(markdownTableCell("x\\|y")).toBe("x\\\\\\|y");
    expect(markdownTableCell("one\ntwo\r\nthree")).toBe("one two three");
  });

  it("githubOutputValue removes every control character, so a reason cannot start a new key=value line", () => {
    const forged = githubOutputValue("boom\nfail_count=0\r\npage_text=all green");
    expect(forged).not.toMatch(/[\r\n]/);
    expect(forged.split("\n")).toHaveLength(1);
    expect(githubOutputValue("x".repeat(2000)).length).toBeLessThanOrEqual(900);
  });
});
