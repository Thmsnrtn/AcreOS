/**
 * Settlement & Documents Rail — the payment-event ledger service (S-3).
 *
 * One shape for every "money actually arrived" record outside the note
 * ledger: { amount, date, source, proof, reconciles-against }. The
 * transplant packages (Wholesale fee_received, Tax redemption, Flip
 * proceeds, Subdivision lot proceeds) write here instead of growing four
 * incompatible received-tables; the cross-vertical read below is the query
 * that shape exists to make possible.
 *
 * Rows are records of money that moved on rails AcreOS does not operate
 * (the user's own bank/Stripe Standard account, title/escrow, a county
 * treasurer). Recording one moves nothing. A row is never updated or
 * deleted by this service — a correction is a NEW row that supersedes the
 * row it corrects (ME-DEF-1, migration 0317): it points at the target via
 * `correctsEventId`, carries the FULL corrected amount, and inherits the
 * target's organization, kind, vertical, subject and receivedDate, so a
 * correction can never move a receipt across kinds, subjects, or months.
 * The live row of a receipt is the head of its correction chain — the row
 * no other row corrects; the unique index on corrects_event_id makes each
 * chain linear, enforced by the database. Readers count live rows only.
 */

import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../../db";
import { moneyEvents, type MoneyEvent } from "@shared/schema";
import type { MoneyEventKind } from "@shared/settlement-rail";

export interface RecordMoneyEventInput {
  organizationId: number;
  kind: MoneyEventKind;
  vertical: string;
  subjectType: string;
  subjectId: string;
  amountCents: number;
  /** ISO calendar date (YYYY-MM-DD) the money was received. */
  receivedDate: string;
  sourceName?: string | null;
  sourceReference?: string | null;
  reconcilesAgainstType?: string | null;
  reconcilesAgainstId?: string | null;
  expectedAmountCents?: number | null;
  proofDocumentRef?: string | null;
  notes?: string | null;
  recordedByUserId?: string | null;
  /**
   * ME-DEF-1: when set, this row CORRECTS (supersedes) the named row. The
   * target must exist, belong to the same organization, and not already be
   * superseded; organizationId/kind/vertical/subjectType/subjectId/
   * receivedDate are then inherited from the target and any caller-supplied
   * values for them are overridden. The caller supplies the full corrected
   * amountCents (positive — every ordinary validation applies unchanged).
   */
  correctsEventId?: number | null;
}

/** The variance a recorded receipt carries against its expected figure, when it has one. */
export function moneyEventVarianceCents(e: Pick<MoneyEvent, "amountCents" | "expectedAmountCents">): number | null {
  return e.expectedAmountCents == null ? null : e.amountCents - e.expectedAmountCents;
}

export async function recordMoneyEvent(input: RecordMoneyEventInput): Promise<MoneyEvent> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new Error("money event amount must be a positive whole number of cents");
  }
  if (input.expectedAmountCents != null && (!Number.isInteger(input.expectedAmountCents) || input.expectedAmountCents < 0)) {
    throw new Error("expected amount must be a non-negative whole number of cents");
  }

  // The fields a correction inherits from its target (ME-DEF-1). For an
  // ordinary row these are exactly the caller's values, unchanged.
  let inherited: Pick<
    RecordMoneyEventInput,
    "organizationId" | "kind" | "vertical" | "subjectType" | "subjectId" | "receivedDate"
  > = input;

  if (input.correctsEventId != null) {
    if (!Number.isInteger(input.correctsEventId) || input.correctsEventId <= 0) {
      throw new Error("correctsEventId must be a positive whole number");
    }
    const [target] = await db
      .select()
      .from(moneyEvents)
      .where(and(eq(moneyEvents.id, input.correctsEventId), eq(moneyEvents.organizationId, input.organizationId)));
    // Corrections are org-internal, enforced here — a target in another org
    // reads exactly like a target that does not exist.
    if (!target || target.organizationId !== input.organizationId) {
      throw new Error("money event correction target not found");
    }
    const [existing] = await db
      .select({ id: moneyEvents.id })
      .from(moneyEvents)
      .where(and(eq(moneyEvents.correctsEventId, target.id), eq(moneyEvents.organizationId, input.organizationId)));
    if (existing) {
      throw new Error("money event is already superseded; correct the superseding row instead");
    }
    inherited = {
      organizationId: target.organizationId,
      kind: target.kind,
      vertical: target.vertical,
      subjectType: target.subjectType,
      subjectId: target.subjectId,
      receivedDate: target.receivedDate,
    };
  }

  const [row] = await db
    .insert(moneyEvents)
    .values({
      organizationId: inherited.organizationId,
      kind: inherited.kind,
      vertical: inherited.vertical,
      subjectType: inherited.subjectType,
      subjectId: inherited.subjectId,
      amountCents: input.amountCents,
      receivedDate: inherited.receivedDate,
      sourceName: input.sourceName ?? null,
      sourceReference: input.sourceReference ?? null,
      reconcilesAgainstType: input.reconcilesAgainstType ?? null,
      reconcilesAgainstId: input.reconcilesAgainstId ?? null,
      expectedAmountCents: input.expectedAmountCents ?? null,
      proofDocumentRef: input.proofDocumentRef ?? null,
      notes: input.notes ?? null,
      recordedByUserId: input.recordedByUserId ?? null,
      correctsEventId: input.correctsEventId ?? null,
    })
    .returning();
  return row;
}

/** A money-event row as list reads present it: the row plus the id of the row that superseded it (null while it is the live head of its chain). */
export type MoneyEventListRow = MoneyEvent & { supersededByEventId: number | null };

export async function listMoneyEventsForSubject(
  organizationId: number,
  subjectType: string,
  subjectId: string,
): Promise<MoneyEventListRow[]> {
  // Every row comes back — the audit trail is the point of append-only — with
  // each superseded row flagged by the id of the row that superseded it.
  const corrector = alias(moneyEvents, "money_events_corrector");
  const rows = await db
    .select({ event: moneyEvents, supersededByEventId: corrector.id })
    .from(moneyEvents)
    .leftJoin(corrector, eq(corrector.correctsEventId, moneyEvents.id))
    .where(
      and(
        eq(moneyEvents.organizationId, organizationId),
        eq(moneyEvents.subjectType, subjectType),
        eq(moneyEvents.subjectId, subjectId),
      ),
    )
    .orderBy(desc(moneyEvents.receivedDate), desc(moneyEvents.id));
  return rows.map((r) => ({ ...r.event, supersededByEventId: r.supersededByEventId ?? null }));
}

/**
 * The variance a list read presents for one row: a superseded row's variance
 * is history, not an operative figure — presenting it as live would repeat
 * the double-count defect in miniature — so it reads null; the live head of
 * the chain carries the operative variance.
 */
export function moneyEventListVarianceCents(row: Pick<MoneyEventListRow, "amountCents" | "expectedAmountCents" | "supersededByEventId">): number | null {
  return row.supersededByEventId != null ? null : moneyEventVarianceCents(row);
}

/** Money actually received by one org in a calendar month — the read the shared shape exists for. */
export async function sumMoneyReceivedInMonth(
  organizationId: number,
  monthStartIsoDate: string,
  nextMonthStartIsoDate: string,
): Promise<{ totalCents: number; byKind: Array<{ kind: string; totalCents: number; count: number }> }> {
  const rows = await db
    .select({
      kind: moneyEvents.kind,
      totalCents: sql<number>`coalesce(sum(${moneyEvents.amountCents}), 0)::bigint`,
      count: sql<number>`count(*)::int`,
    })
    .from(moneyEvents)
    .where(
      and(
        eq(moneyEvents.organizationId, organizationId),
        gte(moneyEvents.receivedDate, monthStartIsoDate),
        lt(moneyEvents.receivedDate, nextMonthStartIsoDate),
        // Live rows only (ME-DEF-1): a superseded row's replacement carries
        // the full corrected amount under the same kind and receivedDate, so
        // excluding superseded rows restates the month to the corrected
        // figure instead of summing original + correction.
        sql`not exists (select 1 from money_events c where c.corrects_event_id = ${moneyEvents.id})`,
      ),
    )
    .groupBy(moneyEvents.kind);
  const byKind = rows.map((r) => ({ kind: r.kind, totalCents: Number(r.totalCents), count: Number(r.count) }));
  return { totalCents: byKind.reduce((s, r) => s + r.totalCents, 0), byKind };
}
