/**
 * The lead, property, deal and serviced-note figures in Pax's system
 * context, over the whole book (DEFECT-0171).
 *
 * getSystemContext (server/services/aiContextAggregator.ts) counted and
 * summed storage.getLeads / getProperties / getDeals / getNotes — lists
 * capped at the newest 5000 rows — and handed the result to the model as
 * the org's book: "Total: 5000 leads", the acreage, the pipeline value, the
 * serviced balance. Past the cap every one of those was the newest slice,
 * stated to the customer as the whole. These answer the same questions over
 * every row, with the capped getters' own predicates:
 *
 *   leads      — the org's, not soft-deleted (getLeads);
 *   properties — the org's, status not "deleted" (getProperties);
 *   deals      — the org's, not an administrative status (getDeals);
 *   notes      — the org's, any status (getNotes).
 *
 * "This week" is created strictly after `since`, as the JS filter was. The
 * five recent items are the newest first, as the newest-first list gave them.
 *
 * `scope` narrows the LEAD figures to one team member's assigned leads.
 */
import { and, count, desc, eq, gt, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, notes, properties } from "@shared/schema";
import { ACTIVE_DEAL_STATUSES, ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { dealValueCentsSql } from "./dealValueSql";
import { liveNote } from "./liveNotes";
import { openNote } from "./openNotes";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

const RECENT = 5;

const byKey = (rows: Array<{ k: string; n: number }>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.k] = Number(r.n);
  return out;
};

export async function paxBookContext(orgId: number, since: Date, scope?: AssignedLeadScope) {
  // ── Leads ───────────────────────────────────────────────────────────────
  const leadStatusRows = await db
    .select({ k: leads.status, n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(scope)))
    .groupBy(leads.status);
  const [leadTypeRow] = await db
    .select({
      sellers: sql<number>`count(*) filter (where ${leads.type} = 'seller')`,
      buyers: sql<number>`count(*) filter (where ${leads.type} = 'buyer')`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(scope)));
  const [leadNewRow] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(scope), gt(leads.createdAt, since)));
  const recentLeads = await db
    .select({ id: leads.id, firstName: leads.firstName, lastName: leads.lastName, status: leads.status, type: leads.type })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(scope), gt(leads.createdAt, since)))
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(RECENT);

  // ── Properties ─────────────────────────────────────────────────────────
  const propertyStatusRows = await db
    .select({ k: properties.status, n: count() })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), ne(properties.status, "deleted")))
    .groupBy(properties.status);
  const [propertySumRow] = await db
    .select({
      acres: sql<string>`coalesce(sum(${properties.sizeAcres}), 0)`,
      value: sql<string>`coalesce(sum(${properties.marketValue}), 0)`,
    })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), ne(properties.status, "deleted")));
  const [propertyNewRow] = await db
    .select({ n: count() })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), ne(properties.status, "deleted"), gt(properties.createdAt, since)));
  const recentProperties = await db
    .select({
      id: properties.id,
      address: properties.address,
      county: properties.county,
      state: properties.state,
      status: properties.status,
      sizeAcres: properties.sizeAcres,
    })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), ne(properties.status, "deleted"), gt(properties.createdAt, since)))
    .orderBy(desc(properties.createdAt), desc(properties.id))
    .limit(RECENT);

  // ── Deals ──────────────────────────────────────────────────────────────
  const dealStatusRows = await db
    .select({ k: deals.status, n: count() })
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])))
    .groupBy(deals.status);
  const [dealSumRow] = await db
    .select({
      acquisitions: sql<number>`count(*) filter (where ${deals.type} = 'acquisition')`,
      dispositions: sql<number>`count(*) filter (where ${deals.type} = 'disposition')`,
      // Pax is told "Pipeline value (open deals)": the Deals page's deals, at its value.
      openCents: sql<string>`coalesce(sum(${dealValueCentsSql()}) filter (where ${inArray(deals.status, ACTIVE_DEAL_STATUSES)}), 0)`,
    })
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])));
  const [dealNewRow] = await db
    .select({ n: count() })
    .from(deals)
    .where(
      and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]), gt(deals.createdAt, since)),
    );
  const recentDeals = await db
    .select({ id: deals.id, propertyId: deals.propertyId, status: deals.status, type: deals.type, amount: deals.offerAmount })
    .from(deals)
    .where(
      and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]), gt(deals.createdAt, since)),
    )
    .orderBy(desc(deals.createdAt), desc(deals.id))
    .limit(RECENT);

  // ── Serviced notes ─────────────────────────────────────────────────────
  const [noteRow] = await db
    .select({
      n: count(),
      principal: sql<string>`coalesce(sum(${notes.originalPrincipal}), 0)`,
      active: sql<number>`count(*) filter (where ${openNote()})`,
      monthly: sql<string>`coalesce(sum(${notes.monthlyPayment}) filter (where ${openNote()}), 0)`,
      balance: sql<string>`coalesce(sum(${notes.currentBalance}) filter (where ${openNote()}), 0)`,
    })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), liveNote()));
  const recentActiveNotes = await db
    .select({ id: notes.id, balance: notes.currentBalance, payment: notes.monthlyPayment, status: notes.status })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()))
    .orderBy(desc(notes.createdAt), desc(notes.id))
    .limit(RECENT);

  const leadsByStatus = byKey(leadStatusRows);
  const propertiesByStatus = byKey(propertyStatusRows);
  const dealsByStatus = byKey(dealStatusRows);
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

  return {
    leads: {
      total: sum(leadsByStatus),
      byStatus: leadsByStatus,
      newThisWeek: Number(leadNewRow?.n ?? 0),
      sellers: Number(leadTypeRow?.sellers ?? 0),
      buyers: Number(leadTypeRow?.buyers ?? 0),
      recent: recentLeads,
    },
    properties: {
      total: sum(propertiesByStatus),
      byStatus: propertiesByStatus,
      totalAcres: Number(propertySumRow?.acres ?? 0),
      totalValue: Number(propertySumRow?.value ?? 0),
      newThisWeek: Number(propertyNewRow?.n ?? 0),
      recent: recentProperties,
    },
    deals: {
      total: sum(dealsByStatus),
      byStatus: dealsByStatus,
      closed: dealsByStatus["closed"] ?? 0,
      acquisitions: Number(dealSumRow?.acquisitions ?? 0),
      dispositions: Number(dealSumRow?.dispositions ?? 0),
      totalPipelineValue: Number(dealSumRow?.openCents ?? 0) / 100,
      newThisWeek: Number(dealNewRow?.n ?? 0),
      recent: recentDeals,
    },
    servicedNotes: {
      count: Number(noteRow?.n ?? 0),
      active: Number(noteRow?.active ?? 0),
      totalPrincipal: Number(noteRow?.principal ?? 0),
      monthlyCashflow: Number(noteRow?.monthly ?? 0),
      totalOutstanding: Number(noteRow?.balance ?? 0),
      recentActive: recentActiveNotes,
    },
  };
}
