/**
 * Pax creative-finance tool family (creative_finance promised bar item (c)).
 *
 * "Signature wiring" for this vertical: the family's Pax tool signatures,
 * registered the way every other vertical's are (definition, dispatch,
 * capability row, intent scope, role bundles, support twin). This first slice
 * is READ-ONLY and covers the one surface the Leg 12 journey walk named as
 * missing for the originated (seller-financed) book: the ATR / seller-finance
 * gate records the operator has already made.
 *
 *   get_note_origination_records — the operator's own recorded origination
 *   facts, RMLO engagement completeness, the gate's recorded activation
 *   snapshot and the recorded ATR-determination write, for ONE note this
 *   account originated, read from `note_origination_records` (the same
 *   table the Dodd-Frank counter and the activation gate read).
 *
 *   get_creative_finance_decision — the latest decision the terms desk
 *   (routes-creative-finance-decision.ts) recorded under the
 *   `creative_finance` strategy pack for ONE property in this account, as
 *   frozen in `decision_snapshots`, with its cited `creative_finance_terms`
 *   scenario's predicted metrics and every term the operator stated. When
 *   none is recorded it says so and forbids a reconstruction.
 *
 *   structure_creative_finance_terms — runs the SAME `creative_finance_terms`
 *   engine the desk runs (through the kit's `previewUnderwriting`, the
 *   registry's compute-without-persisting path) on the nine terms the desk
 *   takes, and returns its figures. It records nothing. A missing or
 *   inconsistent term is refused through the engine's own refusal; no term is
 *   ever filled in here.
 *
 *   record_creative_finance_decision_change — the family's ONE write, and
 *   the record-change half of bar (c). It records a CHANGE to the decision
 *   the desk recorded for one property: a NEW decision through the SAME kit
 *   the desk route records with (`recordUnderwrittenDecision`), carrying
 *   all nine terms exactly as the operator states them now, the call, the
 *   rationale and the review date. The earlier decision stays on file
 *   exactly as frozen — a change supersedes it as the latest, it never
 *   edits it. It sits in APPROVAL_REQUIRED_TOOLS: it executes only on the
 *   approval kernel's human-approved replay, never on Pax's word, and the
 *   change is recorded in the approving person's name. A property with no
 *   recorded decision has nothing to change — the first decision is the
 *   desk's, not this tool's.
 *
 * WHAT THIS NEVER DOES (standing rules, not preferences):
 *  - It makes no determination. Whether an exclusion applies, whether the
 *    deal complies, whether the borrower can repay — those stay with the
 *    operator and counsel. Every field returned is something the operator
 *    STATED or something the gate RECORDED; the tool says so in its own
 *    words, and it never runs the Dodd-Frank checker or the gate.
 *  - The terms desk reads make no determination either: no Dodd-Frank
 *    screen, no ability-to-repay gate, no exclusion test and no "is this
 *    structure permitted" answer. They are terms arithmetic and the
 *    operator's own recorded call. The subject-to figures are the operator's
 *    statement about someone else's loan, never verified against a servicer.
 *  - The reads write nothing, and the one write signs nothing and sends
 *    nothing. There is no e-sign, attestation or signature capture here,
 *    and none is implied by the name (founder ruling 2026-08-20: the
 *    e-sign ceremony is not ours to run). The write records a decision
 *    change only — it originates no note, activates nothing, moves no
 *    money, and runs only after the account's own tap.
 *  - It never returns a counterparty's identity (the seller key), an
 *    RMLO's name or licence identifier, the identity of whoever recorded a
 *    row, or the founder-only threshold release records.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument; the note is looked up inside that organization
 * first, so another account's note id reads as "not in this account".
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { decisionSnapshots, noteOriginationRecords, notes, scenarios } from "@shared/schema";
import { ScenarioEngineError, type ScenarioAssumption, type ScenarioMetric } from "@shared/economics/scenario";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import {
  activationGatePassedDetail,
  atrDeterminationWrittenDetail,
  isCompleteRmloEngagement,
  originationFactsDetail,
} from "@shared/notes/sellerFinanceGate";
import { clock } from "../utils/clock";
import { liveNote } from "../storage/liveNotes";

export type CreativeFinanceToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

/** The kinds this read may return. `threshold_release` is founder-only and is never listed. */
const READABLE_KINDS = [
  "origination_facts",
  "rmlo_engagement",
  "activation_gate_passed",
  "atr_determination_written",
] as const;

const RECORD_CAP = 50;

const ORIGINATION_NOT_COVERED =
  "It does not include notes this account acquired (ask for the acquired note instead), a determination of whether any exclusion applies or whether the deal complies, the seller's identity, the RMLO's name or licence details, or any other account's notes.";

const badOriginatedNoteId = (): CreativeFinanceToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not a serviced-note number",
    why: "Notes this account originated are identified by a whole number from your notes list, not a name or an address",
    unlock: "Ask me for your notes and use the number it shows for the originated note",
  },
});

const noOriginatedNote = (): CreativeFinanceToolOutcome => ({
  ok: false,
  refusal: {
    what: "No originated note with that number is in this account",
    why: "It may have been removed, or the number came from another account's list",
    unlock: "Ask me for your notes and pick the originated note you mean",
  },
});

function wholeNumber(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

type Row = typeof noteOriginationRecords.$inferSelect;

/** The fields of one record that may be shown — never an identity. */
function shapeDetail(row: Row): Record<string, unknown> | null {
  switch (row.kind) {
    case "origination_facts": {
      const p = originationFactsDetail.safeParse(row.detail);
      if (!p.success) return null;
      const d = p.data;
      return {
        sellerType: d.sellerType,
        dwellingSecured: d.dwellingSecured,
        consumerPurpose: d.consumerPurpose,
        claimedExclusion: d.claimedExclusion,
        balloon: d.balloon,
        negativeAmortization: d.negativeAmortization,
        rateType: d.rateType,
        firstRateAdjustmentMonths: d.firstRateAdjustmentMonths,
        rateCapsStated: d.rateCapsStated,
        sellerConstructedDwelling: d.sellerConstructedDwelling,
        consummationDate: d.consummationDate,
      };
    }
    case "rmlo_engagement":
      // Completeness of the STATED fields only; the name and licence identifier are never returned.
      return { statedFieldsComplete: isCompleteRmloEngagement(row.detail) };
    case "activation_gate_passed": {
      const p = activationGatePassedDetail.safeParse(row.detail);
      if (!p.success) return null;
      const d = p.data;
      return {
        activatedAt: d.activatedAt,
        engineVersion: d.engineVersion,
        atrBasis: d.atrBasis,
        countsBeforeThisDeal: d.counts,
        elementVerdicts: d.elementVerdicts,
      };
    }
    case "atr_determination_written": {
      const p = atrDeterminationWrittenDetail.safeParse(row.detail);
      return p.success ? { attestedAt: p.data.attestedAt } : null;
    }
    default:
      return null;
  }
}

/** The origination / gate records the operator and the gate made for ONE originated note. */
export async function paxGetNoteOriginationRecords(orgId: number, noteId: unknown): Promise<CreativeFinanceToolOutcome> {
  const id = wholeNumber(noteId);
  if (id === null) return badOriginatedNoteId();

  const { db } = await import("../db");
  const [note] = await db
    .select({ id: notes.id })
    .from(notes)
    .where(and(eq(notes.id, id), eq(notes.organizationId, orgId), liveNote()))
    .limit(1);
  if (!note) return noOriginatedNote();

  const rows = await db
    .select()
    .from(noteOriginationRecords)
    .where(
      and(
        eq(noteOriginationRecords.organizationId, orgId),
        eq(noteOriginationRecords.noteId, id),
        inArray(noteOriginationRecords.kind, [...READABLE_KINDS]),
      ),
    )
    .orderBy(asc(noteOriginationRecords.recordedAt));

  const supersededIds = new Set(rows.map((r) => r.supersedesId).filter((s): s is string => s !== null));
  const shown = rows.slice(-RECORD_CAP);

  return {
    ok: true,
    data: {
      coverage:
        "Coverage: the origination and seller-finance gate RECORDS for ONE note this account originated — facts the operator stated, the completeness of a stated RMLO engagement, the gate's recorded activation snapshot, and the recorded ATR-determination write. These are records, not findings: this answers what was recorded, never whether an exclusion applies, whether the deal complies, or whether the borrower can repay.",
      notCovered: ORIGINATION_NOT_COVERED,
      noteId: id,
      recordsOnFile: rows.length,
      truncated: rows.length > shown.length,
      records: shown.map((r) => {
        const detail = shapeDetail(r);
        return {
          kind: r.kind,
          recordedAt: r.recordedAt,
          // A correction is a new row that supersedes the old one; the old one stays on file.
          superseded: supersededIds.has(r.id),
          correctsAnEarlierRecord: r.supersedesId !== null,
          // A row whose stored shape no longer parses is reported as such, never silently dropped or guessed at.
          readable: detail !== null,
          ...(detail !== null ? { detail } : {}),
        };
      }),
    },
  };
}

// ── The creative-finance terms desk ─────────────────────────────────────────

/** The one pack and the one engine the terms desk records under. Literals, never model-steerable. */
const CF_PACK = "creative_finance" as const;
const CF_ENGINE = "creative_finance_terms" as const;

/** The nine terms the desk takes, in the desk's order. */
const CREATIVE_FINANCE_TERM_KEYS = [
  "wrapPriceCents",
  "downPaymentCents",
  "wrapRatePct",
  "wrapTermMonths",
  "balloonMonths",
  "subjectToBalanceCents",
  "subjectToPaymentCents",
  "subjectToRatePct",
  "subjectToTermMonths",
] as const;

const SUBJECT_TO_UNVERIFIED =
  "The subject-to balance, payment, rate and term are the operator's statement about someone else's loan (the existing, underlying loan). Eighty Chains has not verified them against the servicer or the note.";

const NOT_A_DETERMINATION =
  "This is terms arithmetic, not a determination: it does not run the Dodd-Frank screen, the ability-to-repay gate or any exclusion test, and it says nothing about whether this structure is permitted. Those stay with the operator and counsel.";

const DESK_NOT_COVERED =
  "It does not include any other account's decisions, a decision recorded under another strategy, a verification of the underlying loan, or any determination of whether the structure is permitted.";

/** The money metrics by id, read from the engine's own output — never recomputed here. */
function metricsByName(metrics: readonly ScenarioMetric[]) {
  const v = (id: string) => metrics.find((m) => m.id === id)?.value ?? null;
  return {
    monthlySpreadCents: v("monthly_cash_flow"),
    balloonAmountCents: v("balloon_amount"),
    totalInterestCents: v("total_interest"),
    wrapSpreadThroughBalloonCents: v("profit"),
    underlyingCarryThroughBalloonCents: v("total_cost"),
  };
}

/** The latest decision recorded under the creative_finance pack for ONE property in this account. */
export async function paxGetCreativeFinanceDecision(
  orgId: number,
  { property_id }: { property_id?: unknown },
): Promise<CreativeFinanceToolOutcome> {
  const propertyId = wholeNumber(property_id);
  if (propertyId === null) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "Creative-finance decisions are recorded against a property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }

  const { db } = await import("../db");
  const [row] = await db
    .select()
    .from(decisionSnapshots)
    .where(
      and(
        eq(decisionSnapshots.organizationId, orgId),
        eq(decisionSnapshots.subjectType, "property"),
        eq(decisionSnapshots.subjectId, propertyId),
        eq(decisionSnapshots.strategyPackId, CF_PACK),
      ),
    )
    .orderBy(desc(decisionSnapshots.decidedAt), desc(decisionSnapshots.id))
    .limit(1);

  const coverage =
    "Coverage: this answer reads THIS account's recorded creative-finance (terms desk) decisions only — the decision as frozen when it was made, on the terms the operator stated. " +
    NOT_A_DETERMINATION;

  if (!row) {
    return {
      ok: true,
      data: {
        coverage,
        notCovered: DESK_NOT_COVERED,
        propertyId,
        decision: null,
        statement:
          "No creative-finance decision is recorded for this property in this account. " +
          "Say exactly that — do not reconstruct one from the property's numbers or from terms in the conversation.",
      },
    };
  }

  const ref = (row.scenarios ?? []).find((s) => s.engineId === CF_ENGINE) ?? null;

  // The terms live on the cited scenario (where they shaped the numbers); the
  // decision cites it rather than copying them. Read it inside this account only.
  let terms: Array<Record<string, unknown>> | null = null;
  if (ref) {
    const [sc] = await db
      .select({ assumptions: scenarios.assumptions })
      .from(scenarios)
      .where(and(eq(scenarios.id, ref.scenarioId), eq(scenarios.organizationId, orgId)))
      .limit(1);
    if (sc) {
      terms = ((sc.assumptions ?? []) as ScenarioAssumption[])
        .filter((a) => a.key.startsWith("term_"))
        .map((a) => ({
          term: a.key.slice("term_".length),
          value: a.value,
          unit: a.unit,
          origin: a.origin,
          // The desk records every term with origin "user". Anything else is reported as what it is.
          operatorStated: a.origin === "user",
          basis: a.basis,
        }));
    }
  }

  return {
    ok: true,
    data: {
      coverage,
      notCovered: DESK_NOT_COVERED,
      propertyId,
      decision: {
        id: row.id,
        strategyPack: CF_PACK,
        kind: row.kind,
        choice: row.choice,
        rationale: row.rationale,
        decidedAt: row.decidedAt,
        reviewDueAt: row.reviewDueAt ?? null,
        scenario: ref
          ? {
              scenarioId: ref.scenarioId,
              engineId: ref.engineId,
              engineVersion: ref.engineVersion,
              label: ref.label,
              predicted: ref.predicted,
              ...metricsByName(ref.predicted ?? []),
            }
          : null,
        terms,
        termsStatement:
          terms === null
            ? "The terms behind this decision could not be read. Say so — do not restate terms from memory."
            : "Every term is the operator's own statement, as recorded at the desk. " + SUBJECT_TO_UNVERIFIED,
      },
    },
  };
}

/**
 * Run the desk's own engine on the nine terms, recording nothing. The terms
 * are passed through as given: a missing one stays missing and the engine
 * refuses it, exactly as it refuses at the desk.
 */
export async function paxStructureCreativeFinanceTerms(given: Record<string, unknown>): Promise<CreativeFinanceToolOutcome> {
  const inputs: Record<string, number | string> = {};
  for (const key of CREATIVE_FINANCE_TERM_KEYS) {
    const v = given[key];
    if (typeof v === "number" || typeof v === "string") inputs[key] = v;
  }

  const { previewUnderwriting } = await import("../services/underwriting/verticalDecision");
  let out: ReturnType<typeof previewUnderwriting>;
  try {
    out = previewUnderwriting(CF_ENGINE, inputs);
  } catch (err) {
    if (err instanceof ScenarioEngineError) {
      return {
        ok: false,
        refusal: {
          what: "I can't structure those terms",
          why: err.message,
          unlock:
            "Give all nine terms as the operator states them — wrap price, down payment, wrap rate and term, balloon month, and the subject-to balance, payment, rate and term; I never assume one",
        },
      };
    }
    throw err;
  }

  return {
    ok: true,
    data: {
      coverage:
        "Coverage: the creative_finance_terms engine the terms desk runs, on the terms given here. Nothing is recorded: this is not a decision and writes nothing. " +
        NOT_A_DETERMINATION,
      subjectToStatement: SUBJECT_TO_UNVERIFIED,
      recorded: false,
      engineId: out.engineId,
      engineVersion: out.engineVersion,
      terms: out.inputs,
      ...metricsByName(out.metrics),
      metrics: out.metrics,
      engineAssumptions: out.assumptions,
    },
  };
}

// ── The record change: a new decision through the desk's own kit ────────────

type WithReceipt = CreativeFinanceToolOutcome & {
  receipt?: { before: unknown; after: unknown; description: string };
};

/** The calls the terms desk records. Literals, mirroring the desk route's KINDS. */
const DECISION_KINDS = ["finance", "offer", "pass"] as const;

/** The desk's term → unit mapping, in the desk's order (wrap terms, then subject-to terms). */
const WRAP_TERM_UNITS = [
  ["wrapPriceCents", "cents"],
  ["downPaymentCents", "cents"],
  ["wrapRatePct", "percent"],
  ["wrapTermMonths", "months"],
  ["balloonMonths", "months"],
] as const;
const SUBJECT_TO_TERM_UNITS = [
  ["subjectToBalanceCents", "cents"],
  ["subjectToPaymentCents", "cents"],
  ["subjectToRatePct", "percent"],
  ["subjectToTermMonths", "months"],
] as const;

/** A term as the operator stated it, as a number — or null when it is not one. */
function statedTerm(given: Record<string, unknown>, key: string): number | null {
  const v = given[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Record a CHANGE to the creative-finance decision recorded for one property
 * in this account — the approved replay only.
 *
 * The caller (executeTool) reaches this only with a human's tap
 * (APPROVAL_REQUIRED_TOOLS); `userId` is the person who tapped, and the
 * change is recorded in their name under the desk's own authority. The
 * change is a NEW decision recorded through the SAME kit the terms desk
 * records with (`recordUnderwrittenDecision`): the engine recomputes from
 * the nine terms, the scenario is written first and the decision cites it.
 * The earlier decision is never edited — it stays frozen on file, and this
 * one supersedes it as the latest the desk's read returns.
 *
 * Every term must be stated in the change itself. An unchanged term is
 * repeated from the recorded decision by the operator (Pax reads it back
 * with get_creative_finance_decision first); a term is never carried
 * forward silently by this code, and never assumed.
 */
export async function paxRecordCreativeFinanceDecisionChange(
  orgId: number,
  userId: string | null | undefined,
  given: Record<string, unknown>,
): Promise<WithReceipt> {
  const notRecorded = (why: string, unlock: string): WithReceipt => ({
    ok: false,
    refusal: { what: "The decision change was not recorded", why, unlock },
  });

  const propertyId = wholeNumber(given.property_id);
  if (propertyId === null) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "Creative-finance decisions are recorded against a property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }

  if (typeof userId !== "string" || userId.length === 0) {
    return notRecorded(
      "A recorded decision is the account's own call, and there was no signed-in person to record this change for",
      "Sign in and approve the change when I ask, or record it at the terms desk",
    );
  }

  const kind = typeof given.kind === "string" ? given.kind : "";
  if (!(DECISION_KINDS as readonly string[]).includes(kind)) {
    return notRecorded(
      "The call has to be one of: finance, offer, pass — the three calls the terms desk records",
      "Say which call this change records and ask again",
    );
  }
  const choice = typeof given.choice === "string" ? given.choice.trim() : "";
  if (choice.length < 1 || choice.length > 300) {
    return notRecorded(
      "A change needs the call in the operator's own words (up to 300 characters) — what was decided, as it should read on the record",
      "Give the call in your own words and ask again",
    );
  }
  const rationale = typeof given.rationale === "string" ? given.rationale.trim() : "";
  if (rationale.length < 10 || rationale.length > 2000) {
    return notRecorded(
      "A change needs the operator's rationale — at least a sentence, in their own words; it is the sentence a human reads two years later",
      "Give the reason for the change and ask again",
    );
  }
  let reviewDueAt: Date | null = null;
  const reviewRaw = given.review_due_at;
  if (reviewRaw !== undefined && reviewRaw !== null && reviewRaw !== "") {
    if (
      typeof reviewRaw !== "string" ||
      !Number.isFinite(Date.parse(reviewRaw)) ||
      new Date(reviewRaw).getTime() <= clock.nowMs()
    ) {
      return notRecorded(
        "The review date has to be a date and time in the future, or none",
        "Give a future review date, or say there is none, and ask again",
      );
    }
    reviewDueAt = new Date(reviewRaw);
  }

  const terms = {} as Record<(typeof CREATIVE_FINANCE_TERM_KEYS)[number], number>;
  for (const key of CREATIVE_FINANCE_TERM_KEYS) {
    const n = statedTerm(given, key);
    const whole = key.endsWith("Cents") || key.endsWith("Months");
    if (n === null || (whole && !Number.isInteger(n))) {
      return notRecorded(
        `The term "${key}" has to be stated as a number${whole ? " (a whole number)" : ""} — a recorded change carries all nine terms exactly as the operator states them, and none is carried forward silently or assumed`,
        "State all nine terms — read the recorded decision first and repeat any term that is not changing, exactly as recorded — and ask again",
      );
    }
    terms[key] = n;
  }

  const { loadOrgProperty, describeProperty, recordUnderwrittenDecision } = await import(
    "../services/underwriting/verticalDecision"
  );
  const property = await loadOrgProperty(orgId, propertyId);
  if (!property) {
    return {
      ok: false,
      refusal: {
        what: "No property with that number is in this account",
        why: "It may have been removed, or the number came from another account's list",
        unlock: "Ask me for your properties and pick the property you mean",
      },
    };
  }

  // The change target: the latest decision the desk recorded for this
  // property in THIS account, under the one pack — the same read the desk's
  // own read tool makes. Another account's decision is never a target.
  const { db } = await import("../db");
  const [prev] = await db
    .select({ id: decisionSnapshots.id, kind: decisionSnapshots.kind, choice: decisionSnapshots.choice })
    .from(decisionSnapshots)
    .where(
      and(
        eq(decisionSnapshots.organizationId, orgId),
        eq(decisionSnapshots.subjectType, "property"),
        eq(decisionSnapshots.subjectId, propertyId),
        eq(decisionSnapshots.strategyPackId, CF_PACK),
      ),
    )
    .orderBy(desc(decisionSnapshots.decidedAt), desc(decisionSnapshots.id))
    .limit(1);
  if (!prev) {
    return notRecorded(
      "No creative-finance decision is recorded for this property in this account — a change amends a recorded call; it does not make the first one",
      "Record the first decision at the creative-finance terms desk, then ask me to change it",
    );
  }

  // The operator's statements, shaped exactly as the desk route shapes them:
  // the wrap terms are the operator's proposal; the subject-to terms are
  // facts about someone else's loan, recorded as stated, never verified.
  const stated: ScenarioAssumption[] = [
    ...WRAP_TERM_UNITS.map(
      ([key, unit]): ScenarioAssumption => ({
        key: `term_${key}`,
        value: terms[key],
        unit,
        origin: "user",
        basis: "A term of the wrap the operator is structuring, as the operator stated it.",
      }),
    ),
    ...SUBJECT_TO_TERM_UNITS.map(
      ([key, unit]): ScenarioAssumption => ({
        key: `term_${key}`,
        value: terms[key],
        unit,
        origin: "user",
        basis:
          "A fact about the existing (underlying) loan, as the operator stated it. Eighty Chains has not verified it against the servicer or the note.",
      }),
    ),
  ];

  let out: Awaited<ReturnType<typeof recordUnderwrittenDecision>>;
  try {
    out = await recordUnderwrittenDecision(orgId, {
      subjectType: "property",
      subjectId: property.id,
      engineId: CF_ENGINE,
      strategyPackId: CF_PACK,
      inputs: { ...terms },
      assumptions: stated,
      scenarioLabel: `Creative-finance terms - ${describeProperty(property)}`,
      kind: kind as (typeof DECISION_KINDS)[number],
      choice,
      rationale,
      actorRef: userId,
      // The real authority — the same the desk route records under: an
      // authenticated org member deciding on their own org's property.
      authority: "org_member:creative_finance_decide",
      reviewDueAt,
    });
  } catch (err) {
    if (err instanceof ScenarioEngineError) {
      return notRecorded(
        err.message,
        "Correct the terms as the operator states them and ask again — nothing was recorded",
      );
    }
    throw err;
  }

  return {
    ok: true,
    data: {
      coverage:
        "Coverage: this records a NEW creative-finance decision for this property in THIS account, through the same kit the terms desk records with — the earlier decision stays on file exactly as frozen, and this one becomes the latest the desk's read returns. " +
        NOT_A_DETERMINATION,
      subjectToStatement: SUBJECT_TO_UNVERIFIED,
      notCovered: DESK_NOT_COVERED,
      propertyId,
      recorded: true,
      changesDecisionId: prev.id,
      decision: {
        id: out.decisionId,
        scenarioId: out.scenarioId,
        strategyPack: CF_PACK,
        kind,
        choice,
        rationale,
        reviewDueAt: reviewDueAt ? reviewDueAt.toISOString() : null,
        ...metricsByName(out.metrics),
      },
      message:
        `Recorded as approved: the creative-finance decision for this property now reads "${choice}" (decision ${out.decisionId}), ` +
        `superseding decision ${prev.id} as the latest on file. The earlier decision is unchanged on the record. Nothing was sent, signed or moved.`,
    },
    receipt: {
      before: { decisionId: prev.id, kind: prev.kind, choice: prev.choice },
      after: { decisionId: out.decisionId, kind, choice },
      description: `Recorded a change to the creative-finance decision on property ${propertyId}: decision ${out.decisionId} (${choice}) supersedes decision ${prev.id} as the latest`,
    },
  };
}

/** Plain-words converter for the executor. */
export function creativeFinanceOutcomeToResult(o: CreativeFinanceToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
