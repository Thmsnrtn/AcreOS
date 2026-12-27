/**
 * The weekly digest's lead, note and payment figures, over the whole book
 * (DEFECT-0171).
 *
 * The digest email summed storage.getLeads / getNotes / getPayments — lists
 * capped at the newest 5000 rows — and mailed the result to the subscriber as
 * their week. An org past the cap was told its segment mix, its delinquent
 * notes and the money at risk from the newest slice only: the oldest leads
 * (the ones most likely to be cold) and the oldest notes (the ones most likely
 * to be delinquent) were the rows the cap dropped. These answer the same
 * questions over every row, with the capped getters' own predicates:
 *
 *   leads    — the org's, not soft-deleted (getLeads);
 *   notes    — the org's, any status (getNotes);
 *   payments — the org's, any status (getPayments).
 */
import { and, count, desc, eq, gt, gte, isNull, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { leads, notes, payments } from "@shared/schema";
import { REVERSED_PAYMENT_STATUS } from "@shared/notes/handRecordedPayment";
import { liveNote } from "./liveNotes";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

interface WeeklyDigestFigures {
  /** Leads created at or after `since`. */
  newLeads: number;
  /** Leads scored at or after `since`. */
  leadsScored: number;
  /** Every live lead by nurturing stage; an empty or missing stage is "new". */
  bySegment: Record<string, number>;
  /**
   * The five commonest sources among the new leads (an empty or missing
   * source is "unknown"), most first; a tie goes to the source whose newest
   * lead is newer — the order the newest-first list produced.
   */
  topSources: Array<{ source: string; count: number }>;
  /** Notes more than zero days delinquent, and their summed current balance. */
  delinquentNotes: number;
  atRiskAmount: number;
  /** Payments dated at or after `since`, and their summed amount. */
  paymentsReceived: number;
  totalCollected: number;
}

/** `leadScope`: the lead figures of someone who sees only their assigned leads are over those. */
export async function weeklyDigestFigures(orgId: number, since: Date, leadScope?: AssignedLeadScope): Promise<WeeklyDigestFigures> {
  const stage = sql<string>`coalesce(nullif(${leads.nurturingStage}, ''), 'new')`;
  const source = sql<string>`coalesce(nullif(${leads.source}, ''), 'unknown')`;

  const segmentRows = await db
    .select({ stage, n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope)))
    .groupBy(stage);

  const newLeadWhere = and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope), gte(leads.createdAt, since));
  const [newRow] = await db.select({ n: count() }).from(leads).where(newLeadWhere);

  const [scoredRow] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope), gte(leads.lastScoreAt, since)));

  const newest = sql`max(${leads.createdAt})`;
  const sourceRows = await db
    .select({ source, n: count() })
    .from(leads)
    .where(newLeadWhere)
    .groupBy(source)
    .orderBy(desc(count()), desc(newest), source)
    .limit(5);

  const [noteRow] = await db
    .select({ n: count(), balance: sql<string>`coalesce(sum(${notes.currentBalance}), 0)` })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), gt(notes.daysDelinquent, 0), liveNote()));

  const [paymentRow] = await db
    .select({ n: count(), total: sql<string>`coalesce(sum(${payments.amount}), 0)` })
    .from(payments)
    .where(and(eq(payments.organizationId, orgId), gte(payments.paymentDate, since), ne(payments.status, REVERSED_PAYMENT_STATUS)));

  const bySegment: Record<string, number> = {};
  for (const r of segmentRows) bySegment[r.stage] = Number(r.n);

  return {
    newLeads: Number(newRow?.n ?? 0),
    leadsScored: Number(scoredRow?.n ?? 0),
    bySegment,
    topSources: sourceRows.map((r) => ({ source: r.source, count: Number(r.n) })),
    delinquentNotes: Number(noteRow?.n ?? 0),
    atRiskAmount: Number(noteRow?.balance ?? 0),
    paymentsReceived: Number(paymentRow?.n ?? 0),
    totalCollected: Number(paymentRow?.total ?? 0),
  };
}
