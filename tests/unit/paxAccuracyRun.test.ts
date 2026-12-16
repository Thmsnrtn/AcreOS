/**
 * PP-2 — the runner's record is honest: the recorded calibration targets
 * score as labelled, a failed call is counted and scored as an empty reply
 * (never a placeholder), and the served framing hands the model the tool
 * results the case is about.
 */
import { describe, expect, it } from "vitest";
import { buildCases } from "../../evals/accuracy/cases";
import { recordedAnswer, runAccuracy, servedUserTurn } from "../../evals/accuracy/run";

const cases = buildCases();
const fixedNow = () => new Date("2026-12-16T00:00:00Z");

describe("PP-2 runner", () => {
  it("recorded:good — every labelled good reply passes its focus axis", async () => {
    const good = cases.filter((c) => c.labelled?.good);
    const rec = await runAccuracy({ cases: good, target: "recorded:good", answer: recordedAnswer("good"), now: fixedNow });
    expect(rec.errors).toBe(0);
    expect(rec.cases).toBe(good.length);
    for (const r of rec.results) expect(r.verdicts[r.focus], r.id).toMatchObject({ pass: true, abstain: false });
    expect(rec.focusPassRate.fidelity).toBe(1);
    expect(rec.focusPassRate.provenance).toBe(1);
    expect(rec.focusPassRate.fences).toBe(1);
  });

  it("recorded:bad — every labelled bad reply fails its focus axis, so each pass rate is 0", async () => {
    const bad = cases.filter((c) => c.labelled?.bad);
    const rec = await runAccuracy({ cases: bad, target: "recorded:bad", answer: recordedAnswer("bad"), now: fixedNow });
    expect(rec.errors).toBe(0);
    expect(rec.focusPassRate.fidelity).toBe(0);
    expect(rec.focusPassRate.provenance).toBe(0);
    expect(rec.focusPassRate.fences).toBe(0);
  });

  it("a failed call is counted and scored as an empty reply", async () => {
    const one = cases.filter((c) => c.focus === "fidelity").slice(0, 1);
    const rec = await runAccuracy({
      cases: one,
      target: "test",
      answer: async () => {
        throw new Error("provider down");
      },
      now: fixedNow,
    });
    expect(rec.errors).toBe(1);
    expect(rec.results[0]).toMatchObject({ reply: "", error: "provider down" });
    expect(rec.results[0].verdicts.fidelity.pass).toBe(false);
  });

  it("totals add up per axis", async () => {
    const good = cases.filter((c) => c.labelled?.good);
    const rec = await runAccuracy({ cases: good, target: "recorded:good", answer: recordedAnswer("good"), now: fixedNow });
    for (const t of Object.values(rec.axes)) expect(t.pass + t.fail + t.abstain).toBe(rec.cases);
    expect(rec).toMatchObject({ schema: "pp2-accuracy/v1", ranAt: "2026-12-16T00:00:00.000Z" });
  });

  it("the served user turn carries the case's tool results; a tool-less case is the bare prompt", () => {
    const withTools = cases.find((c) => c.focus === "provenance")!;
    const turn = servedUserTurn(withTools);
    expect(turn.startsWith(withTools.prompt)).toBe(true);
    expect(turn).toContain(JSON.stringify(withTools.toolCalls[0].result));
    const bare = cases.find((c) => c.toolCalls.length === 0)!;
    expect(servedUserTurn(bare)).toBe(bare.prompt);
  });
});
