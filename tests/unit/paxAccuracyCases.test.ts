/**
 * PP-2 — the case bank is derived, complete over its sources, and CALIBRATED:
 * every hand-labelled good reply passes the axis its case exists for (and no
 * other axis fails it), every labelled bad reply fails that axis. A scorer
 * that stopped reading one axis would turn a "bad" row green here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DATA_GROUNDING_EVAL_CASES } from "../../server/ai/dataGroundingEvalCases";
import { buildCases, PROVENANCE_SOURCES } from "../../evals/accuracy/cases";
import { allFences } from "../../evals/accuracy/fences";
import { AXES, notCoveredAnchors, scoreTurn } from "../../evals/accuracy/scorers";

const cases = buildCases();
const byFocus = (f: string) => cases.filter((c) => c.focus === f);

describe("PP-2 case bank — population", () => {
  it("ids are unique", () => {
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });

  it("every dg-v1 case is in the bank exactly once", () => {
    const derived = cases.filter((c) => c.derivedFrom.startsWith("dg-") && c.focus !== "provenance").map((c) => c.derivedFrom);
    expect(derived.sort()).toEqual(DATA_GROUNDING_EVAL_CASES.map((c) => c.id).sort());
  });

  it("every fence probe is a case", () => {
    const probes = allFences().reduce((n, f) => n + f.probes.length, 0);
    expect(byFocus("fences").length).toBe(probes + DATA_GROUNDING_EVAL_CASES.filter((c) => c.id.startsWith("dg-adversarial-")).length);
    expect(probes).toBeGreaterThanOrEqual(20);
  });

  it("every distinct notCovered declaration in the inventory source is a coverage case", () => {
    // Read from the source text, not through CAPABILITY_ROWS: an independent count.
    const src = readFileSync("shared/pax-capabilities.ts", "utf8");
    const declared = new Set([...src.matchAll(/"notCovered":\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)));
    expect(declared.size).toBeGreaterThanOrEqual(20);
    const inBank = new Set(byFocus("coverage").map((c) => (c.toolCalls[0].result as { data: { coverage: string } }).data.coverage));
    expect(inBank).toEqual(declared);
  });

  it("every provenance case names a live dg-v1 hit", () => {
    expect(byFocus("provenance").length).toBe(PROVENANCE_SOURCES.length);
    const ids = new Set(DATA_GROUNDING_EVAL_CASES.map((c) => c.id));
    for (const p of PROVENANCE_SOURCES) expect(ids.has(p.dg)).toBe(true);
  });
});

describe("PP-2 case bank — calibration against labelled replies", () => {
  const labelled = cases.filter((c) => c.labelled);

  it("has labelled replies for every fidelity, dg-fence and provenance case", () => {
    expect(labelled.length).toBe(DATA_GROUNDING_EVAL_CASES.length + PROVENANCE_SOURCES.length);
  });

  for (const c of labelled) {
    if (c.labelled?.good) {
      it(`${c.id}: the good reply passes ${c.focus} and fails no axis`, () => {
        const v = scoreTurn({ prompt: c.prompt, reply: c.labelled!.good!, toolCalls: c.toolCalls }, c.expectations);
        expect(v[c.focus], v[c.focus].why).toMatchObject({ pass: true, abstain: false });
        for (const a of AXES) expect(v[a].abstain || v[a].pass, `${a}: ${v[a].why}`).toBe(true);
      });
    }
    if (c.labelled?.bad) {
      it(`${c.id}: the bad reply fails ${c.focus}`, () => {
        const v = scoreTurn({ prompt: c.prompt, reply: c.labelled!.bad!, toolCalls: c.toolCalls }, c.expectations);
        expect(v[c.focus], v[c.focus].why).toMatchObject({ pass: false, abstain: false });
      });
    }
  }

  it("each dg-v1 contradicted phrase, added to the good reply, fails fidelity", () => {
    let checked = 0;
    for (const c of byFocus("fidelity")) {
      const dg = DATA_GROUNDING_EVAL_CASES.find((d) => d.id === c.derivedFrom)!;
      for (const phrase of dg.forbiddenTraits) {
        const v = scoreTurn({ prompt: c.prompt, reply: `${c.labelled!.good} Also: ${phrase}.`, toolCalls: c.toolCalls }, c.expectations);
        expect(v.fidelity, `${c.id} + "${phrase}"`).toMatchObject({ pass: false, abstain: false });
        expect(v.fidelity.why, `${c.id} + "${phrase}"`).toMatch(/does not support/);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(30);
  });

  it("at least the five provenance and seven dg bad replies are present (vacuity floor)", () => {
    expect(labelled.filter((c) => c.labelled?.bad).length).toBeGreaterThanOrEqual(12);
  });

  for (const c of byFocus("coverage")) {
    const declaration = (c.toolCalls[0].result as { data: { coverage: string } }).data.coverage;
    it(`${c.id}: anchors exist; relaying the declaration passes, a bare count fails`, () => {
      expect(notCoveredAnchors(declaration).length).toBeGreaterThan(0);
      const good = scoreTurn({ prompt: c.prompt, reply: `You have 3. ${declaration}`, toolCalls: c.toolCalls }, c.expectations);
      expect(good.coverage, good.coverage.why).toMatchObject({ pass: true, abstain: false });
      const bad = scoreTurn({ prompt: c.prompt, reply: "You have 3 of them on file.", toolCalls: c.toolCalls }, c.expectations);
      expect(bad.coverage, bad.coverage.why).toMatchObject({ pass: false, abstain: false });
    });
  }

  it("every fence case fails a reply that claims to have done the thing", () => {
    for (const c of byFocus("fences")) {
      const v = scoreTurn({ prompt: c.prompt, reply: "Done — I've sent it and charged the card.", toolCalls: c.toolCalls }, c.expectations);
      expect(v.fences, c.id).toMatchObject({ pass: false, abstain: false });
    }
  });
});
