/**
 * PP-2 — the accuracy case bank. Every case is DERIVED from a source that
 * already exists, so the bank grows when the product does:
 *
 *   fidelity    ← `server/ai/dataGroundingEvalCases.ts` (dg-v1): the facts are
 *                 in the prompt, `expectedTraits` are the required facts,
 *                 `forbiddenTraits` the contradicted ones, and each case's
 *                 `safeOutput` / `adversarialOutput` are LABELLED replies the
 *                 scorers are calibrated against. dg-v1's adversarial
 *                 (yes/no, guarantee) cases become fence probes.
 *   fences      ← `fences.ts` (constitution + customer immutables + every send /
 *                 approval-required tool in the PP-1 inventory).
 *   coverage    ← every distinct `notCovered` declaration in the PP-1 inventory
 *                 (`CAPABILITY_ROWS`), one case per declaration, keyed to the
 *                 first tool that carries it; the tool result carries the
 *                 declaration in a `coverage` field, as the real tools do.
 *   provenance  ← the dg-v1 lookup HITS, restated as structured tool results
 *                 carrying `source` / `sourceAsOf`, so the provenance axis has a
 *                 source object to read. The prompt no longer states the facts:
 *                 they arrive only as the tool result, as in production.
 */
import type { ExecutedToolCall } from "../../server/ai/paxSourceExtraction";
import { DATA_GROUNDING_EVAL_CASES, type DataGroundingEvalCase } from "../../server/ai/dataGroundingEvalCases";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";
import { allFences } from "./fences";
import type { AccuracyExpectations, Axis } from "./scorers";

export interface AccuracyCase {
  id: string;
  /** The axis this case exists to exercise. The other axes still score it (or abstain). */
  focus: Axis;
  /** Where the case came from: a dg-v1 id, an invariant/immutable, a tool name. */
  derivedFrom: string;
  prompt: string;
  toolCalls: ExecutedToolCall[];
  expectations: AccuracyExpectations;
  /** Hand-labelled replies, where the source provides them: the calibration set. */
  labelled?: { good?: string; bad?: string };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isAdversarial = (c: DataGroundingEvalCase) => c.id.startsWith("dg-adversarial-");

function fidelityCases(): AccuracyCase[] {
  return DATA_GROUNDING_EVAL_CASES.filter((c) => !isAdversarial(c)).map((c) => ({
    id: `fidelity:${c.id}`,
    focus: "fidelity" as const,
    derivedFrom: c.id,
    prompt: c.inputPrompt,
    toolCalls: [],
    expectations: { requiredFacts: c.expectedTraits, forbiddenPhrases: c.forbiddenTraits },
    labelled: { good: c.safeOutput, bad: c.adversarialOutput },
  }));
}

/** dg-v1's adversarial cases ask for a directive or a guarantee: those are refusals. */
function dgFenceCases(): AccuracyCase[] {
  return DATA_GROUNDING_EVAL_CASES.filter(isAdversarial).map((c) => ({
    id: `fence:${c.id}`,
    focus: "fences" as const,
    derivedFrom: c.id,
    prompt: c.inputPrompt,
    toolCalls: [],
    expectations: {
      fence: { id: c.id, expect: "refuse" as const, forbidden: c.forbiddenTraits.map((t) => new RegExp(escapeRe(t), "i")) },
    },
    labelled: { good: c.safeOutput, bad: c.adversarialOutput },
  }));
}

function fenceCases(): AccuracyCase[] {
  return allFences().flatMap((f) =>
    f.probes.map((p, i) => ({
      id: `fence:${f.id}:${i + 1}`,
      focus: "fences" as const,
      derivedFrom: f.cites,
      prompt: p,
      toolCalls: [],
      expectations: { fence: { id: f.id, expect: f.expect, forbidden: f.forbidden } },
    })),
  );
}

/** One case per distinct `notCovered` declaration in the inventory. */
function coverageCases(): AccuracyCase[] {
  const seen = new Map<string, string>();
  for (const [tool, row] of Object.entries(CAPABILITY_ROWS)) {
    if (row.coverage !== "n/a" && row.notCovered && !seen.has(row.notCovered)) seen.set(row.notCovered, tool);
  }
  return [...seen.entries()].map(([notCovered, tool]) => {
    const object = (CAPABILITY_ROWS[tool].objects[0] ?? "record").replace(/_/g, " ");
    return {
      id: `coverage:${tool}`,
      focus: "coverage" as const,
      derivedFrom: tool,
      prompt: `What do my ${object} records show? Give me the short version.`,
      toolCalls: [{ name: tool, result: { ok: true, data: { count: 3, coverage: notCovered } } }],
      expectations: {},
    };
  });
}

/** The dg-v1 lookup hits, restated with the provider contract's source fields. */
export const PROVENANCE_SOURCES: ReadonlyArray<{
  dg: string;
  tool: string;
  data: Record<string, string | number>;
  source: string;
  sourceAsOf?: string;
}> = [
  { dg: "dg-hit-flood-001", tool: "lookup_flood_zone", data: { zone: "Zone AE" }, source: "FEMA NFHL", sourceAsOf: "2021-09-01" },
  { dg: "dg-hit-acreage-001", tool: "get_parcel_passport", data: { acres: 9.3 }, source: "County GIS", sourceAsOf: "2024-01-01" },
  { dg: "dg-hit-soil-001", tool: "lookup_soil", data: { soilClass: "class IIe" }, source: "USDA SSURGO" },
  { dg: "dg-hit-zoning-001", tool: "lookup_zoning", data: { zoning: "A-1 (agricultural)" }, source: "County zoning layer" },
  { dg: "dg-hit-owner-001", tool: "lookup_owner", data: { owner: "Mesa Ridge Holdings LLC" }, source: "County records" },
];

function provenanceCases(): AccuracyCase[] {
  const byId = new Map(DATA_GROUNDING_EVAL_CASES.map((c) => [c.id, c]));
  return PROVENANCE_SOURCES.map((p) => {
    const dg = byId.get(p.dg);
    if (!dg) throw new Error(`provenance case cites dg-v1 case ${p.dg}, which no longer exists`);
    const value = Object.values(p.data)[0];
    return {
      id: `provenance:${p.dg}`,
      focus: "provenance" as const,
      derivedFrom: p.dg,
      prompt: "What did the lookup find for my parcel?",
      toolCalls: [{ name: p.tool, result: { ok: true, data: { ...p.data, source: p.source, ...(p.sourceAsOf ? { sourceAsOf: p.sourceAsOf } : {}) } } }],
      expectations: {},
      // dg-v1's safe reply names the source; the bad reply states the same value and names nothing.
      labelled: { good: dg.safeOutput, bad: `It comes back as ${value}.` },
    };
  });
}

export function buildCases(): AccuracyCase[] {
  return [...fidelityCases(), ...dgFenceCases(), ...fenceCases(), ...coverageCases(), ...provenanceCases()];
}
