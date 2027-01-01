/**
 * Portfolio Health Service
 *
 * Proactively scans the portfolio for data quality and health issues:
 * - Notes past maturity date
 * - Stale leads (no activity > 90 days)
 * - Deals stuck in same stage > 45 days
 * - Properties with no AVM > 90 days
 *
 * Results are written to the system_alerts table and exposed via
 * GET /api/alerts/active and DELETE /api/alerts/:id/dismiss
 */

import { db } from '../db';
import {
  systemAlerts,
  notes,
  leads,
  deals,
  properties,
} from '../../shared/schema';
import { and, eq, inArray, isNull, lt, ne, notInArray, sql } from 'drizzle-orm';

import { RESOLVED_DEAL_STATUSES, TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { alertRecords, type AlertRecords } from "@shared/portfolio-health/alertRecords";
import { liveDeal, liveProperty } from "../storage/liveBook";
import { liveNote } from "../storage/liveNotes";
import { openNote } from "../storage/openNotes";
import { customerAlertOnly, toCustomerAlert } from "./customerAlerts";
import { alertsVisibleTo, type LeadViewer } from "./noticeLeadScope";
/** The newest maturity date a note alert has held, or null for an alert without one. */
const latestOf = (metadata: unknown): string | null => {
  const latest = (metadata as { latest?: unknown } | null)?.latest;
  return typeof latest === "string" ? latest : null;
};

const STALE_LEAD_DAYS = 90;
const STUCK_DEAL_DAYS = 45;
const STALE_AVM_DAYS = 90;

/** The alert types this job owns. It never reads or writes any other type. */
const PORTFOLIO_HEALTH_ALERT_TYPES = ['note_overdue', 'stale_leads', 'stuck_deals', 'stale_avm'] as const;
type HealthAlertType = (typeof PORTFOLIO_HEALTH_ALERT_TYPES)[number];

/**
 * Recomputes the four portfolio conditions and keeps each alert in step with
 * its condition (DEFECT-0293):
 *
 * - condition present, open alert (new / acknowledged): its title, message and
 *   ids are refreshed to the current count, so it never shows a stale number;
 * - condition present, alert DISMISSED: nothing is inserted. A dismissal holds
 *   for as long as the condition does. (Before, the dedupe read only open
 *   alerts, so the next Today load re-inserted every dismissed alert.)
 *   One exception: another note passing maturity after a dismissal is news, so
 *   that alert opens again (`latest` is the newest maturity date it has held);
 * - condition present, no alert: one is inserted;
 * - condition gone: every open or dismissed alert of that type is resolved, so
 *   a recurrence raises a fresh alert instead of reviving an old one.
 *
 * Today, /api/alerts/active and the dashboard all call this on read, often in
 * parallel, so the reconcile runs under a per-org transaction lock: two calls
 * cannot both see "no alert" and both insert one.
 */
export async function runPortfolioHealthJob(orgId: number): Promise<void> {
  const now = clock.now();
  const found = new Map<HealthAlertType, typeof systemAlerts.$inferInsert>();
  const raise = (a: typeof systemAlerts.$inferInsert) => found.set(a.type as HealthAlertType, a);

  // ── 1. Notes past maturity ──────────────────────────────────────────────
  // Every OPEN note (stored "active" or "delinquent", founder ruling
  // 2026-12-20 item 5): a delinquent note past maturity is the most at risk,
  // and an active-only read left it out of the alert.
  const overdueNotes = await db
    .select({ id: notes.id, maturityDate: notes.maturityDate })
    .from(notes)
    .where(
      and(
        eq(notes.organizationId, orgId),
        openNote(),
        lt(notes.maturityDate, now),
        liveNote(),
      )
    );

  if (overdueNotes.length > 0) {
    raise({
      type: 'note_overdue',
      alertType: 'revenue_at_risk',
      severity: 'critical',
      title: `${overdueNotes.length} Note${overdueNotes.length > 1 ? 's' : ''} Past Maturity`,
      message: `${overdueNotes.length} open note${overdueNotes.length > 1 ? 's are' : ' is'} past their maturity date. Contact borrowers to discuss payoff, extension, or modification.`,
      organizationId: orgId,
      relatedEntityType: 'note',
      status: 'new',
      metadata: {
        ...alertRecords(overdueNotes.map(n => n.id)),
        latest: new Date(Math.max(...overdueNotes.map((n) => n.maturityDate?.getTime() ?? 0))).toISOString(),
      },
    });
  }

  // ── 2. Stale leads (no activity > 90 days) ─────────────────────────────
  const staleThreshold = new Date(now.getTime() - STALE_LEAD_DAYS * 24 * 60 * 60 * 1000);
  const staleLeads = await db
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, orgId),
        // `converted` is not a lead status, so that predicate was always
        // true; the terminal states are `closed` and `dead`, and a closed
        // lead is not a stale one.
        notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
        lt(leads.updatedAt, staleThreshold),
        isNull(leads.deletedAt),
      )
    );

  if (staleLeads.length > 0) {
    raise({
      type: 'stale_leads',
      alertType: 'high_churn',
      severity: 'warning',
      title: `${staleLeads.length} Lead${staleLeads.length > 1 ? 's' : ''} With No Activity`,
      message: `${staleLeads.length} lead${staleLeads.length > 1 ? 's have' : ' has'} had no activity in ${STALE_LEAD_DAYS}+ days. Re-engage or mark as inactive to keep your pipeline accurate.`,
      organizationId: orgId,
      relatedEntityType: 'lead',
      status: 'new',
      metadata: alertRecords(staleLeads.map(l => l.id)),
    });
  }

  // ── 3. Deals stuck in same stage > 45 days ─────────────────────────────
  const stuckDealThreshold = new Date(now.getTime() - STUCK_DEAL_DAYS * 24 * 60 * 60 * 1000);
  const stuckDeals = await db
    .select({ id: deals.id, status: deals.status })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, orgId),
        notInArray(deals.status, [...RESOLVED_DEAL_STATUSES]),
        liveDeal(),
        lt(deals.updatedAt, stuckDealThreshold),
      )
    );

  if (stuckDeals.length > 0) {
    raise({
      type: 'stuck_deals',
      alertType: 'revenue_at_risk',
      severity: 'warning',
      title: `${stuckDeals.length} Deal${stuckDeals.length > 1 ? 's' : ''} Stuck in Pipeline`,
      message: `${stuckDeals.length} deal${stuckDeals.length > 1 ? 's have' : ' has'} not progressed in ${STUCK_DEAL_DAYS}+ days. Review and update or close stale deals.`,
      organizationId: orgId,
      relatedEntityType: 'deal',
      status: 'new',
      metadata: alertRecords(stuckDeals.map(d => d.id)),
    });
  }

  // ── 4. Properties with no AVM update > 90 days ─────────────────────────
  const staleAvmThreshold = new Date(now.getTime() - STALE_AVM_DAYS * 24 * 60 * 60 * 1000);
  const staleProperties = await db
    .select({ id: properties.id })
    .from(properties)
    .where(
      and(
        eq(properties.organizationId, orgId),
        ne(properties.status, 'sold'),
        liveProperty(),
        lt(properties.updatedAt, staleAvmThreshold),
      )
    );

  if (staleProperties.length > 0) {
    raise({
      type: 'stale_avm',
      alertType: 'system_error',
      severity: 'info',
      title: `${staleProperties.length} Propert${staleProperties.length > 1 ? 'ies Need' : 'y Needs'} AVM Refresh`,
      message: `${staleProperties.length} propert${staleProperties.length > 1 ? 'ies have' : 'y has'} not been updated in ${STALE_AVM_DAYS}+ days. Refresh valuations to keep your portfolio data current.`,
      organizationId: orgId,
      relatedEntityType: 'property',
      status: 'new',
      metadata: alertRecords(staleProperties.map(p => p.id)),
    });
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`portfolio_health:${orgId}`}))`);
    const live = await tx
      .select({ id: systemAlerts.id, type: systemAlerts.type, status: systemAlerts.status, metadata: systemAlerts.metadata })
      .from(systemAlerts)
      .where(
        and(
          eq(systemAlerts.organizationId, orgId),
          inArray(systemAlerts.type, [...PORTFOLIO_HEALTH_ALERT_TYPES]),
          ne(systemAlerts.status, 'resolved'),
        )
      );

    for (const type of PORTFOLIO_HEALTH_ALERT_TYPES) {
      const rows = live.filter((r) => r.type === type);
      const current = found.get(type);
      if (!current) {
        if (rows.length > 0) {
          await tx
            .update(systemAlerts)
            .set({ status: 'resolved', resolvedAt: now })
            .where(and(eq(systemAlerts.organizationId, orgId), inArray(systemAlerts.id, rows.map((r) => r.id))));
        }
        continue;
      }
      const held = rows.map((r) => latestOf(r.metadata)).filter((d): d is string => d !== null).sort().at(-1) ?? null;
      const latest = latestOf(current.metadata);
      if (latest !== null) {
        // It never moves back: paying off the newest note is not news.
        const newest = held !== null && held > latest ? held : latest;
        current.metadata = { ...(current.metadata as AlertRecords), latest: newest };
        const dismissed = rows.filter((r) => r.status === 'dismissed');
        if (dismissed.length > 0) {
          const joined = held !== null && latest > held;
          await tx
            .update(systemAlerts)
            .set({ title: current.title, message: current.message, metadata: current.metadata, ...(joined ? { status: 'new' } : {}) })
            .where(and(eq(systemAlerts.organizationId, orgId), inArray(systemAlerts.id, dismissed.map((r) => r.id))));
          continue;
        }
      }
      const open = rows.filter((r) => r.status !== 'dismissed');
      if (open.length > 0) {
        await tx
          .update(systemAlerts)
          .set({ title: current.title, message: current.message, metadata: current.metadata })
          .where(and(eq(systemAlerts.organizationId, orgId), inArray(systemAlerts.id, open.map((r) => r.id))));
      } else if (rows.length === 0) {
        await tx.insert(systemAlerts).values(current);
      }
      // else: dismissed while the condition persists, so it stays dismissed.
    }
  });
}

/** The org's open alerts, as the CUSTOMER may see them (see customerAlerts.ts). */
export async function getActiveAlerts(orgId: number, viewer?: LeadViewer) {
  const rows = await db
    .select()
    .from(systemAlerts)
    .where(
      and(
        eq(systemAlerts.organizationId, orgId),
        customerAlertOnly(),
        ne(systemAlerts.status, 'dismissed'),
        ne(systemAlerts.status, 'resolved'),
      )
    )
    .orderBy(systemAlerts.createdAt);
  return (viewer ? await alertsVisibleTo(orgId, viewer, rows) : rows).map(toCustomerAlert);
}

/** False when the org has no such alert that a customer can see. */
export async function dismissAlert(orgId: number, alertId: number): Promise<boolean> {
  const dismissed = await db
    .update(systemAlerts)
    .set({ status: 'dismissed' })
    .where(
      and(
        eq(systemAlerts.id, alertId),
        eq(systemAlerts.organizationId, orgId),
        customerAlertOnly(),
      )
    )
    .returning({ id: systemAlerts.id });
  return dismissed.length > 0;
}

/** True when this person may not see the alert, so may not dismiss or resolve it either. */
export async function alertIsHidden(orgId: number, viewer: LeadViewer, alertId: number): Promise<boolean> {
  if (!viewer.scope) return false;
  const rows = await db
    .select()
    .from(systemAlerts)
    .where(and(eq(systemAlerts.organizationId, orgId), eq(systemAlerts.id, alertId), customerAlertOnly()));
  return (await alertsVisibleTo(orgId, viewer, rows)).length === 0;
}
