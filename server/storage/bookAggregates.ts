/**
 * Book-wide counts and sums in SQL (DEFECT-0171).
 *
 * Pax's cash-flow and pipeline tools summed getNotes() / getLeads() — the
 * 5000-row capped lists — and stated the result to the customer as their
 * whole book. These answer the same questions over every row.
 */
import { and, asc, count, eq, gte, inArray, isNull, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, notes, properties, type Lead, type Note } from "@shared/schema";
import {
  ADMINISTRATIVE_DEAL_STATUSES,
  RESOLVED_DEAL_STATUSES,
  TERMINAL_LEAD_STATUSES,
} from "@shared/lifecycle/pipeline-status";
import { liveNote } from "./liveNotes";
import { openNote } from "./openNotes";
import { lateNotes, noteRiskFromBook } from "@shared/notes/noteBookReports";
import { leadNotOptedOutSql } from "../services/leadContactability";
import { clock } from "../utils/clock";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

/**
 * Count, outstanding balance and scheduled monthly payment over the OPEN
 * notes (founder ruling 2026-12-20, item 5: stored "active" or "delinquent").
 * The response keeps its `activeNotesCount` name; a stored-"delinquent" note
 * is still owed and is counted in it.
 */
export async function activeNoteTotals(orgId: number): Promise<{
  activeNotesCount: number;
  totalOutstandingBalance: number;
  monthlyCashflow: number;
}> {
  const [row] = await db
    .select({
      n: count(),
      balance: sql<string>`coalesce(sum(${notes.currentBalance}), 0)`,
      monthly: sql<string>`coalesce(sum(${notes.monthlyPayment}), 0)`,
    })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
  return {
    activeNotesCount: Number(row?.n ?? 0),
    totalOutstandingBalance: Number(row?.balance ?? 0),
    monthlyCashflow: Number(row?.monthly ?? 0),
  };
}

export async function leadCountsByStatusAndType(orgId: number, scope?: AssignedLeadScope): Promise<{
  totalLeads: number;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
}> {
  const rows = await db
    .select({ status: leads.status, type: leads.type, n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`, inLeadScope(scope)))
    .groupBy(leads.status, leads.type);
  const byStatus: Record<string, number> = {};
  const byType: Record<string, number> = {};
  let totalLeads = 0;
  for (const r of rows) {
    const n = Number(r.n);
    totalLeads += n;
    byStatus[String(r.status)] = (byStatus[String(r.status)] ?? 0) + n;
    byType[String(r.type)] = (byType[String(r.type)] ?? 0) + n;
  }
  return { totalLeads, byStatus, byType };
}

// ── The org alert rules and the agent sweep (DEFECT-0171) ──────────────────
// These read getNotes() / getLeads() / getDeals() / getProperties() — the
// 5000-row capped lists, NEWEST first — and alerted on, or reported, what
// they found there. Past 5000 rows the OLDEST notes and leads were never
// looked at, and the oldest are exactly the ones that age and go delinquent.
// Each function below answers its caller's question over every row, with the
// same row predicate as the capped getter it replaces.

const DAY_MS = 24 * 60 * 60 * 1000;
const num = (v: unknown) => Number(v ?? 0);

/** Notes that went paid_off or defaulted since `since` (a null updatedAt counts, as before). */
export async function notesInactiveSince(orgId: number, since: Date): Promise<{ count: number; monthlyPayment: number }> {
  const [row] = await db
    .select({ n: count(), monthly: sql<string>`coalesce(sum(${notes.monthlyPayment}), 0)` })
    .from(notes)
    .where(
      and(
        eq(notes.organizationId, orgId),
        inArray(notes.status, ["paid_off", "defaulted"]),
        or(isNull(notes.updatedAt), gte(notes.updatedAt, since)),
        liveNote(),
      ) as SQL,
    );
  return { count: num(row?.n), monthlyPayment: num(row?.monthly) };
}

/** Ids of the notes one day (or less, but not zero) delinquent. */
export async function noteIdsNewlyDelinquent(orgId: number): Promise<number[]> {
  const rows = await db
    .select({ id: notes.id })
    .from(notes)
    .where(
      and(
        eq(notes.organizationId, orgId),
        sql`${notes.daysDelinquent} IS NOT NULL`,
        ne(notes.daysDelinquent, 0),
        lte(notes.daysDelinquent, 1),
        liveNote(),
      ) as SQL,
    )
    .orderBy(asc(notes.id));
  return rows.map((r) => r.id);
}

/**
 * The high-churn-risk alert's figures: the open notes, and the late ones at
 * least SERIOUS_RISK_DAYS_PAST_DUE days past due with their balance.
 *
 * Founder ruling 2026-12-20, item 5: classified by `classifyNote`, not by the
 * stored `delinquency_status` ladder column. That column is written only by
 * the dunning tick, only for the notes it walks, so it went stale (a paid-off
 * note kept its last label and was counted at risk; a note 40 days past due
 * read "current" until the tick reached it). SQL narrows to the open statuses
 * — the same list `classifyNote` reads, `OPEN_NOTE_STATUSES` — and each row is
 * classified in TS from its due date.
 */
export async function noteRiskFigures(orgId: number, asOf: Date = clock.now()): Promise<{ activeCount: number; atRiskCount: number; atRiskBalance: number }> {
  const rows = await db
    .select({ status: notes.status, nextPaymentDate: notes.nextPaymentDate, currentBalance: notes.currentBalance })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
  return noteRiskFromBook(rows, asOf);
}

/** Every live lead, and how many of them are nurtured cold or dead. */
export async function leadStageFigures(orgId: number): Promise<{ total: number; coldOrDead: number }> {
  const [row] = await db
    .select({
      n: count(),
      coldOrDead: sql<string>`count(*) filter (where ${leads.nurturingStage} IN ('cold', 'dead'))`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`) as SQL);
  return { total: num(row?.n), coldOrDead: num(row?.coldOrDead) };
}

/**
 * Every LATE note in the book, by `classifyNote` (founder ruling 2026-12-20,
 * item 5): an open note stored "delinquent", or one or more calendar days past
 * due. SQL narrows to the open statuses; each row is classified in TS, so a
 * note late by its stored status alone (no due date, or a future one) is in,
 * and a note due today is out. Oldest due date first.
 */
export async function lateOpenNotes(orgId: number, asOf: Date): Promise<Note[]> {
  const open = await db
    .select()
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()) as SQL)
    .orderBy(asc(notes.id));
  return lateNotes(open, asOf);
}

/**
 * Every live, non-terminal lead untouched for at least three days — the
 * least any aging rule asks for (hot ≥3, warm ≥7, any ≥14). The caller
 * grades each one; this only decides who is a candidate, over the whole book.
 */
export async function agingLeadCandidates(orgId: number, now: Date, scope?: AssignedLeadScope): Promise<Lead[]> {
  const cutoff = new Date(now.getTime() - 3 * DAY_MS);
  return db
    .select()
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, orgId),
        sql`${leads.deletedAt} IS NULL`,
        notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
        // An aging lead is one to contact; someone who said stop is not.
        leadNotOptedOutSql(),
        sql`(coalesce(${leads.lastContactedAt}, ${leads.createdAt}) IS NULL OR coalesce(${leads.lastContactedAt}, ${leads.createdAt}) <= ${cutoff})`,
        inLeadScope(scope),
      ) as SQL,
    )
    .orderBy(asc(leads.id));
}

/**
 * The digest's four counts. "Active" deals are the ones not yet resolved —
 * closed, the legacy closing status, or cancelled. The old filter named
 * `closed_won` / `closed_lost`, which are not deal statuses, so every
 * closed and cancelled deal was reported as active.
 */
export async function digestCounts(orgId: number): Promise<{
  totalLeads: number;
  activeLeads: number;
  totalProperties: number;
  activeDeals: number;
}> {
  const [[l], [p], [d]] = await Promise.all([
    db
      .select({ n: count(), active: sql<string>`count(*) filter (where ${leads.status} IN ('active', 'new'))` })
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`) as SQL),
    db
      .select({ n: count() })
      .from(properties)
      .where(and(eq(properties.organizationId, orgId), sql`${properties.status} != 'deleted'`) as SQL),
    db
      .select({ n: count() })
      .from(deals)
      .where(
        and(
          eq(deals.organizationId, orgId),
          notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES, ...RESOLVED_DEAL_STATUSES]),
        ) as SQL,
      ),
  ]);
  return {
    totalLeads: num(l?.n),
    activeLeads: num(l?.active),
    totalProperties: num(p?.n),
    activeDeals: num(d?.n),
  };
}

/**
 * The lead-insights panel's figures over every live lead (DEFECT-0171). It
 * tallied the capped getLeads list, so past 5000 leads `totalLeads` read
 * 5000 and every stage count, the average score and "needing attention"
 * described only the newest leads. Same rules, counted in SQL: a lead with
 * no stage is `new`; the average is over scored leads only; "needing
 * attention" is a follow-up due at or before `now`.
 */
export async function leadInsightFigures(orgId: number, now: Date, scope?: AssignedLeadScope): Promise<{
  total: number;
  byStage: Array<{ stage: string; n: number }>;
  scoreSum: number;
  scoredCount: number;
  needingAttention: number;
}> {
  const rows = await db
    .select({
      stage: sql<string>`coalesce(${leads.nurturingStage}, 'new')`,
      n: count(),
      scoreSum: sql<string>`coalesce(sum(${leads.score}), 0)`,
      scoredCount: sql<string>`count(${leads.score})`,
      needingAttention: sql<string>`count(*) filter (where ${leads.nextFollowUpAt} <= ${now})`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(scope)) as SQL)
    .groupBy(sql`coalesce(${leads.nurturingStage}, 'new')`);
  let total = 0;
  let scoreSum = 0;
  let scoredCount = 0;
  let needingAttention = 0;
  for (const r of rows) {
    total += num(r.n);
    scoreSum += num(r.scoreSum);
    scoredCount += num(r.scoredCount);
    needingAttention += num(r.needingAttention);
  }
  return {
    total,
    byStage: rows.map((r) => ({ stage: r.stage, n: num(r.n) })),
    scoreSum,
    scoredCount,
    needingAttention,
  };
}
