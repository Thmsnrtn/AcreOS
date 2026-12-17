/**
 * The figures in the VA daily briefing, over the whole book (DEFECT-0171).
 *
 * vaAgentService.generateBriefing (server/ai/vaService.ts) counted and summed
 * storage.getLeads / getProperties / getNotes — lists capped at the newest
 * 5000 rows — and handed the result to the model as the org's book: "TOTAL
 * ACTIVE LEADS", the leads-by-status breakdown, the owned and listed parcels,
 * the active notes, the monthly cashflow and the overdue payments. Past the
 * cap every one of those was the newest slice, stated as the whole, and the
 * rows it dropped were the OLDEST — exactly the notes most likely to be
 * overdue. These answer the same questions over every row, with the capped
 * getters' own predicates:
 *
 *   leads      — the org's, not soft-deleted (getLeads);
 *   properties — the org's, counted by named statuses, which already
 *                exclude getProperties' "deleted";
 *   notes      — the org's, any status (getNotes), then the briefing's own
 *                "active" filter.
 *
 * The briefing also stored `paymentsReceived: 0` and `campaignsActive: 0` in
 * its metrics snapshot — constants recorded as measurements. They are
 * measured here: completed payments dated in the last day, and campaigns
 * whose status is "active".
 */
import { and, count, eq, gt, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { db } from "../db";
import { campaigns, leads, notes, payments, properties } from "@shared/schema";
import { liveNote } from "./liveNotes";

/** Property statuses the briefing counts as an active deal. */
const ACTIVE_DEAL_PROPERTY_STATUSES = ["under_contract", "due_diligence", "offer_sent"];
/** Lead statuses the briefing does not count as active. */
const INACTIVE_LEAD_STATUSES = ["closed", "dead"];

export async function vaBriefingFigures(orgId: number, now: Date) {
  const dayAgo = new Date(now);
  dayAgo.setDate(dayAgo.getDate() - 1);

  // ── Leads ───────────────────────────────────────────────────────────────
  const leadStatusRows = await db
    .select({ status: leads.status, n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
    .groupBy(leads.status);
  const [newLeadRow] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), gt(leads.createdAt, dayAgo)));
  const [activeLeadRow] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), notInArray(leads.status, INACTIVE_LEAD_STATUSES)));

  // ── Properties ─────────────────────────────────────────────────────────
  const [propertyRow] = await db
    .select({
      activeDeals: sql<number>`count(*) filter (where ${inArray(properties.status, ACTIVE_DEAL_PROPERTY_STATUSES)})`,
      owned: sql<number>`count(*) filter (where ${properties.status} = 'owned')`,
      listed: sql<number>`count(*) filter (where ${properties.status} = 'listed')`,
    })
    .from(properties)
    // No `status <> 'deleted'` (getProperties' predicate): every count here
    // names its statuses, none of which is "deleted", so it was a no-op.
    .where(eq(properties.organizationId, orgId));

  // ── Notes ──────────────────────────────────────────────────────────────
  const [noteRow] = await db
    .select({
      active: count(),
      monthlyCashflow: sql<string>`coalesce(sum(${notes.monthlyPayment}), 0)`,
      overdue: sql<number>`count(*) filter (where ${lt(notes.nextPaymentDate, now)})`,
    })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), eq(notes.status, "active"), liveNote()));

  // ── The two metrics the briefing used to store as constants ─────────────
  const [paymentRow] = await db
    .select({ n: count() })
    .from(payments)
    .where(and(eq(payments.organizationId, orgId), eq(payments.status, "completed"), gt(payments.paymentDate, dayAgo)));
  const [campaignRow] = await db
    .select({ n: count() })
    .from(campaigns)
    .where(and(eq(campaigns.organizationId, orgId), eq(campaigns.status, "active")));

  const leadsByStatus: Record<string, number> = {};
  for (const r of leadStatusRows) leadsByStatus[String(r.status)] = Number(r.n);

  return {
    newLeads: Number(newLeadRow?.n ?? 0),
    activeLeads: Number(activeLeadRow?.n ?? 0),
    leadsByStatus,
    activeDeals: Number(propertyRow?.activeDeals ?? 0),
    propertiesOwned: Number(propertyRow?.owned ?? 0),
    propertiesListed: Number(propertyRow?.listed ?? 0),
    activeNoteCount: Number(noteRow?.active ?? 0),
    monthlyCashflow: Number(noteRow?.monthlyCashflow ?? 0),
    overduePayments: Number(noteRow?.overdue ?? 0),
    paymentsReceived: Number(paymentRow?.n ?? 0),
    campaignsActive: Number(campaignRow?.n ?? 0),
  };
}
