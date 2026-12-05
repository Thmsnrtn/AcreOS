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
 * WHAT THIS NEVER DOES (standing rules, not preferences):
 *  - It makes no determination. Whether an exclusion applies, whether the
 *    deal complies, whether the borrower can repay — those stay with the
 *    operator and counsel. Every field returned is something the operator
 *    STATED or something the gate RECORDED; the tool says so in its own
 *    words, and it never runs the Dodd-Frank checker or the gate.
 *  - It writes nothing, signs nothing and sends nothing. There is no e-sign,
 *    attestation or signature capture here, and none is implied by the name
 *    (founder ruling 2026-08-20: the e-sign ceremony is not ours to run).
 *  - It never returns a counterparty's identity (the seller key), an
 *    RMLO's name or licence identifier, the identity of whoever recorded a
 *    row, or the founder-only threshold release records.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument; the note is looked up inside that organization
 * first, so another account's note id reads as "not in this account".
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { noteOriginationRecords, notes } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import {
  activationGatePassedDetail,
  atrDeterminationWrittenDetail,
  isCompleteRmloEngagement,
  originationFactsDetail,
} from "@shared/notes/sellerFinanceGate";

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
    .where(and(eq(notes.id, id), eq(notes.organizationId, orgId)))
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

/** Plain-words converter for the executor. */
export function creativeFinanceOutcomeToResult(o: CreativeFinanceToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
