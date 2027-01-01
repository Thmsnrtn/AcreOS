/**
 * Note-tape commit — V-Notes-1 N1. Writes a validated tape: one acquired_notes
 * row per NEW loan number, and one note_field_observations row per stated
 * field (with its provenance) — in ONE transaction.
 *
 *   - Refuses unless every row is valid or EXPLICITLY excluded: no partial
 *     import the operator did not choose, and every excluded row is reported.
 *   - A loan number the org already holds is NEVER updated. Its stated values
 *     are appended as new observations beside the earlier ones, and the fields
 *     whose value differs are reported — N4 surfaces the disagreement; nothing
 *     here resolves, averages or overwrites it.
 *   - Collateral is resolved to a public-record parcel RangeMeridian holds (and an
 *     APID where the county has a FIPS reference and an applied release).
 *     A searched-but-unmatched reference is recorded as a verified absence
 *     (kind 'searched_none'), never linked; a note with no usable reference
 *     records nothing (never searched = unknown). properties is never touched.
 *   - An optional field the tape has a column for but leaves blank is
 *     recorded as a verified absence ('searched_none'): the tape was asked
 *     and says nothing — distinct from a field it has no column for.
 *   - Each row also records its outcome event (the performance the tape
 *     reports) and registers the dated terms it STATES on the forward calendar
 *     (note_events, N3 — hooks only: nothing alerts or sends from them).
 *   - Org-private: every read and write carries the organization id.
 */

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { acquiredNotes, noteEvents, noteFieldObservations, type InsertNoteFieldObservation } from "@shared/schema";
import { NOTE_TAPE_FIELD, TAPE_CONFIDENCE, TAPE_CONFIDENCE_BASIS, type NoteTapeFieldKey } from "@shared/notes/noteTapeFields";
import { isServicingArrangement, type ServicingArrangement } from "@shared/notes/servicingArrangement";
import { isNoteScopeDeclaration } from "@shared/notes/noteScope";
import type { NoteScopeDeclaration } from "@shared/notes/noteScope";
import type { NoteTapeValidation, PreparedNote } from "./noteTapeImport";
import { planNoteEvents } from "./noteEventsPlan";
import { orgTodayIso } from "../../utils/orgToday";
import { resolveOwnedParcelRef, type ParcelRefResolution } from "../landData/resolveOwnedParcelRef";

export type CollateralResolution = ParcelRefResolution;

/** null = not searchable (the tape gave no APN + state + county): unknown, never "not found". */
function resolveCollateral(c: PreparedNote["collateral"]): Promise<CollateralResolution | null> {
  return resolveOwnedParcelRef(c);
}

export interface CommitNoteTapeArgs {
  organizationId: number;
  actorUserId: string;
  fileName: string;
  fileSha256: string;
  /** The tape's own "as of" date, when the operator states it. */
  asOf: string | null;
  validation: NoteTapeValidation;
  /** Rows the operator chose to leave out. Every rejected row must be fixed or listed here. */
  excludeRows: number[];
  /**
   * The operator's declaration of who services these notes. Written to every
   * NEW note; a note the org already holds keeps the arrangement it has (a
   * re-import never flips it) and the result reports that.
   */
  servicingArrangement: ServicingArrangement;
  /**
   * The operator's declarations of the two Reg Z scope facts (NFSTMT-DEF-1:
   * these columns previously had NO production writer, so every product-
   * created note failed the statement predicate at Gates 1–2 on unwritten
   * defaults). Same discipline as the arrangement: written to every NEW
   * note and recorded as the operator's declaration; a note the org already
   * holds keeps the scope it has and the result reports that.
   */
  scope: NoteScopeDeclaration;
  /** One note typed in by the signed-in user. It is recorded as theirs, never as read from a file. */
  typed?: boolean;
}

export type CommitNoteTapeResult =
  | { status: "refused"; reason: string; unmappedRequired?: NoteTapeValidation["unmappedRequired"]; unresolvedRows?: number[] }
  | {
      status: "committed";
      importId: string;
      created: number;
      appendedToExisting: number;
      excludedRows: number[];
      notes: Array<{ fileRow: number; noteId: string; noteNumber: string; created: boolean; servicingArrangement: ServicingArrangement | string; servicingArrangementKept: boolean; isConsumerPurpose: boolean; collateralIsDwelling: boolean; scopeKept: boolean; collateral: "matched" | "unmatched" | "not_searched"; documentsIncomplete: boolean; differingFields: string[]; calendarRegistered: string[] }>;
    };

export async function commitNoteTape(a: CommitNoteTapeArgs): Promise<CommitNoteTapeResult> {
  const v = a.validation;
  // Belt and braces: the route's schema already requires it, but a direct caller must not be able to
  // import notes whose servicer nobody declared (it would fall to the column default, silently).
  if (!isServicingArrangement(a.servicingArrangement)) return { status: "refused", reason: "Say who services these notes before importing." };
  // Same belt and braces for the scope facts: a direct caller must not be able to
  // import notes whose Reg Z scope nobody declared (they would fall to the column
  // defaults, silently — NFSTMT-DEF-1).
  if (!isNoteScopeDeclaration(a.scope)) return { status: "refused", reason: "Say whether these loans are consumer-purpose and whether their collateral is a dwelling before importing." };
  if (v.unmappedRequired.length > 0) return { status: "refused", reason: "Map every required column before importing.", unmappedRequired: v.unmappedRequired };
  const excluded = new Set(a.excludeRows);
  const unresolved = v.rejected.map((r) => r.fileRow).filter((r) => !excluded.has(r));
  if (unresolved.length > 0) return { status: "refused", reason: "Fix or exclude every row with an error before importing — nothing is imported partially.", unresolvedRows: unresolved };
  const notes = v.valid.filter((n) => !excluded.has(n.fileRow));
  if (notes.length === 0) return { status: "refused", reason: "No row is left to import." };

  // Reads first (no tenant data): collateral resolution against public-record parcels.
  const collateral = new Map<number, CollateralResolution | null>();
  for (const n of notes) collateral.set(n.fileRow, await resolveCollateral(n.collateral));

  const importId = randomUUID();
  const importDate = await orgTodayIso(a.organizationId);
  const { withTransaction } = await import("../../db");
  // Where a value came from: a cell of a file, or the person who typed it.
  const fileRef = (n: PreparedNote, more: Record<string, unknown> = {}) =>
    a.typed ? { via: "typed in", ...more } : { fileName: a.fileName, fileSha256: a.fileSha256, fileRow: n.fileRow, ...more };
  const parcelIdFrom = a.typed ? "the county parcel id typed in" : "the tape's county parcel id";
  return withTransaction(async (tx) => {
    const out: Extract<CommitNoteTapeResult, { status: "committed" }>["notes"] = [];
    for (const n of notes) {
      const [existing] = await tx
        .select({ id: acquiredNotes.id, servicingArrangement: acquiredNotes.servicingArrangement, isConsumerPurpose: acquiredNotes.isConsumerPurpose, collateralIsDwelling: acquiredNotes.collateralIsDwelling })
        .from(acquiredNotes)
        .where(and(eq(acquiredNotes.organizationId, a.organizationId), eq(acquiredNotes.noteNumber, n.noteNumber)))
        .limit(1);
      // A file lists a whole book, so a note already held is compared. One typed
      // note is meant as a new one: nothing is written over or beside the old.
      if (existing && a.typed) return { status: "refused" as const, reason: `You already have a note numbered ${n.noteNumber}. Open it to change it, or give this one its own number.` };
      let noteId: string;
      if (existing) noteId = existing.id;
      else {
        const [row] = await tx
          .insert(acquiredNotes)
          .values({
            organizationId: a.organizationId,
            noteNumber: n.noteNumber,
            payerName: n.payerName,
            originalPrincipalCents: n.originalPrincipalCents,
            currentBalanceCents: n.currentBalanceCents,
            interestRateBps: n.interestRateBps,
            termMonths: n.termMonths,
            paymentAmountCents: n.paymentAmountCents,
            paymentEscrowCents: n.paymentEscrowCents,
            paymentDueDay: n.paymentDueDay,
            originationDate: n.originationDate,
            maturityDate: n.maturityDate,
            acquisitionDate: n.acquisitionDate,
            acquisitionPriceCents: n.acquisitionPriceCents,
            status: n.status,
            remainingTermMonths: n.remainingTermMonths,
            balloonAmountCents: n.balloonAmountCents,
            balloonDate: n.balloonDate,
            paidThroughDate: n.paidThroughDate,
            nextPaymentDate: n.nextPaymentDate,
            servicingArrangement: a.servicingArrangement,
            isConsumerPurpose: a.scope.isConsumerPurpose,
            collateralIsDwelling: a.scope.collateralIsDwelling,
          })
          .returning({ id: acquiredNotes.id });
        noteId = row.id;
      }

      // Disagreement report for an existing note: the latest recorded value per field vs this tape's.
      const differing: string[] = [];
      if (existing) {
        const prior = await tx
          .select({ field: noteFieldObservations.field, value: noteFieldObservations.value })
          .from(noteFieldObservations)
          .where(and(eq(noteFieldObservations.organizationId, a.organizationId), eq(noteFieldObservations.noteId, noteId), eq(noteFieldObservations.kind, "value")))
          .orderBy(desc(noteFieldObservations.observedAt));
        const latest = new Map<string, unknown>();
        for (const p of prior) if (!latest.has(p.field)) latest.set(p.field, p.value);
        for (const [k, s] of Object.entries(n.stated)) {
          if (latest.has(k) && JSON.stringify(latest.get(k)) !== JSON.stringify(s!.value)) differing.push(k);
        }
      }

      const rows: InsertNoteFieldObservation[] = [];
      // The declaration is recorded beside the note's other provenance — only for a
      // note this import created. An existing note's arrangement is left as it is.
      if (!existing) {
        rows.push({
          organizationId: a.organizationId,
          noteId,
          field: "servicingArrangement",
          kind: "value",
          value: a.servicingArrangement,
          source: "edit",
          sourceRef: fileRef(n, a.typed ? {} : { via: "note-tape commit" }),
          asOf: a.asOf,
          confidence: "high",
          confidenceBasis: a.typed ? "declared by the signed-in operator when the note was added" : "declared by the signed-in operator at import; not stated by the tape",
          decayClass: "years",
          importId,
          recordedBy: a.actorUserId,
        });
        // The two scope declarations ride beside the arrangement's — same
        // provenance shape, so the predicate's Gates 1–2 rest on a recorded
        // operator declaration, never on an unwritten default (NFSTMT-DEF-1).
        for (const field of ["isConsumerPurpose", "collateralIsDwelling"] as const) {
          rows.push({
            organizationId: a.organizationId,
            noteId,
            field,
            kind: "value",
            value: a.scope[field],
            source: "edit",
            sourceRef: fileRef(n, a.typed ? {} : { via: "note-tape commit" }),
            asOf: a.asOf,
            confidence: "high",
            confidenceBasis: a.typed ? "declared by the signed-in operator when the note was added" : "declared by the signed-in operator at import; not stated by the tape",
            decayClass: "years",
            importId,
            recordedBy: a.actorUserId,
          });
        }
      }
      for (const [k, s] of Object.entries(n.stated) as Array<[NoteTapeFieldKey, NonNullable<PreparedNote["stated"][NoteTapeFieldKey]>]>) {
        const corrected = s.source.origin === "operator_correction";
        rows.push({
          organizationId: a.organizationId,
          noteId,
          field: k,
          kind: "value",
          value: s.value,
          source: a.typed || corrected ? "operator_correction" : "note_tape",
          sourceRef: fileRef(n, a.typed ? { raw: s.source.raw } : { column: s.source.column, raw: s.source.raw }),
          asOf: a.asOf,
          confidence: TAPE_CONFIDENCE,
          confidenceBasis: a.typed ? "typed in when the note was added; not checked against the signed note" : corrected ? "corrected by the operator during import; the tape's own cell was not used" : TAPE_CONFIDENCE_BASIS,
          decayClass: NOTE_TAPE_FIELD[k].decay,
          importId,
          recordedBy: a.actorUserId,
        });
      }
      // Negative knowledge: the tape has a column for the field and it is blank here.
      for (const b of n.blankMapped) {
        rows.push({
          organizationId: a.organizationId,
          noteId,
          field: b.field,
          kind: "searched_none",
          value: null,
          source: "note_tape",
          sourceRef: { fileName: a.fileName, fileSha256: a.fileSha256, fileRow: n.fileRow, column: b.column, raw: "" },
          asOf: a.asOf,
          confidence: TAPE_CONFIDENCE,
          confidenceBasis: "the tape has a column for this field and it is blank for this note",
          decayClass: NOTE_TAPE_FIELD[b.field].decay,
          importId,
          recordedBy: a.actorUserId,
        });
      }
      const res = collateral.get(n.fileRow) ?? null;
      if (res) {
        const base = { organizationId: a.organizationId, noteId, field: "collateral.parcel", source: "warehouse" as const, asOf: null, decayClass: "years", importId, recordedBy: a.actorUserId };
        if (res.parcelKey) {
          rows.push({ ...base, kind: "value", value: { parcelKey: res.parcelKey, apid: res.apid, ...res.searchedFor, apidReason: res.reason }, sourceRef: { searchedFor: res.searchedFor }, confidence: "high", confidenceBasis: `${parcelIdFrom} matched a public-record parcel RangeMeridian holds exactly` });
        } else {
          rows.push({ ...base, kind: "searched_none", value: null, sourceRef: { searchedFor: res.searchedFor, reason: res.reason }, confidence: "high", confidenceBasis: "searched the public-record parcels RangeMeridian holds for this county parcel id; none found" });
        }
      }
      if (rows.length > 0) await tx.insert(noteFieldObservations).values(rows);
      const events = planNoteEvents(n, { fileName: a.fileName, fileSha256: a.fileSha256, asOf: a.asOf, importDate, typed: a.typed });
      await tx.insert(noteEvents).values(events.map((e) => ({ ...e, organizationId: a.organizationId, noteId, importId, recordedBy: a.actorUserId })));
      const calendarRegistered = events.filter((e) => e.category === "calendar").map((e) => e.eventType);
      out.push({ fileRow: n.fileRow, noteId, noteNumber: n.noteNumber, created: !existing, servicingArrangement: existing ? existing.servicingArrangement : a.servicingArrangement, servicingArrangementKept: !!existing, isConsumerPurpose: existing ? existing.isConsumerPurpose : a.scope.isConsumerPurpose, collateralIsDwelling: existing ? existing.collateralIsDwelling : a.scope.collateralIsDwelling, scopeKept: !!existing, collateral: res === null ? "not_searched" : res.parcelKey ? "matched" : "unmatched", documentsIncomplete: n.documentsIncomplete, differingFields: differing, calendarRegistered });
    }
    return {
      status: "committed" as const,
      importId,
      created: out.filter((x) => x.created).length,
      appendedToExisting: out.filter((x) => !x.created).length,
      excludedRows: [...excluded].sort((x, y) => x - y),
      notes: out,
    };
  });
}
