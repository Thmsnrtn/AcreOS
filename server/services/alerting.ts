import { db } from '../db';
import { systemAlerts, organizations, leads, type Lead, type IrSeverity, IR_SEVERITY_RANK, coerceIrSeverity } from '@shared/schema';
import { eq, and, desc, inArray, like, sql, ne } from 'drizzle-orm';
import {
  agingLeadCandidates,
  leadStageFigures,
  noteIdsNewlyDelinquent,
  noteRiskFigures,
  notesInactiveSince,
} from '../storage/bookAggregates';
import { logger } from "../utils/logger";
import { getPaxControls } from "./paxControls";

import { TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import type { AssignedLeadScope } from "../storage/leadScope";
export interface AgingLead {
  id: number;
  firstName: string;
  lastName: string;
  nurturingStage: string;
  score: number | null;
  lastContactedAt: Date | null;
  daysSinceContact: number;
  urgency: 'urgent' | 'warning' | 'info';
}

export interface AlertRule {
  id: string;
  name: string;
  description: string;
  /** Locked to the IR severity ladder (shared/schema/ir-severity.ts). */
  severity: IrSeverity;
  check: (orgId: number) => Promise<AlertResult | null>;
}

export interface AlertResult {
  alertType: string;
  title: string;
  message: string;
  metadata?: Record<string, any>;
}

const alertRules: AlertRule[] = [
  {
    id: 'revenue_drop',
    name: 'Revenue Drop Alert',
    description: 'Detects notes becoming inactive or defaulting that reduce MRR',
    severity: 'warning',
    check: async (orgId: number): Promise<AlertResult | null> => {
      // The whole note book, in SQL (DEFECT-0171): the capped newest-5000
      // list never saw an old note pay off or default.
      const oneWeekAgo = clock.now();
      oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
      const inactive = await notesInactiveSince(orgId, oneWeekAgo);

      if (inactive.count >= 2) {
        const lostRevenue = inactive.monthlyPayment;
        return {
          alertType: 'revenue_drop',
          title: 'Revenue Decline Detected',
          message: `${inactive.count} notes became inactive this week, reducing monthly revenue by $${lostRevenue.toFixed(2)}.`,
          metadata: { lostNotes: inactive.count, lostRevenue },
        };
      }
      return null;
    },
  },
  {
    id: 'mass_delinquency',
    name: 'Mass Delinquency Alert',
    description: 'More than 5 notes become delinquent in a day',
    severity: 'critical',
    check: async (orgId: number): Promise<AlertResult | null> => {
      const noteIds = await noteIdsNewlyDelinquent(orgId);

      if (noteIds.length >= 5) {
        return {
          alertType: 'mass_delinquency',
          title: 'Multiple Notes Became Delinquent',
          message: `${noteIds.length} notes became delinquent today. Review and take action.`,
          metadata: { noteIds, count: noteIds.length },
        };
      }
      return null;
    },
  },
  {
    id: 'low_credits',
    name: 'Low Credit Balance',
    description: 'Organization balance drops below $1',
    severity: 'warning',
    check: async (orgId: number): Promise<AlertResult | null> => {
      const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
      if (!org) return null;
      
      const balance = parseInt(org.creditBalance || '0');
      if (balance < 100) {
        return {
          alertType: 'low_credits',
          title: 'Low Credit Balance',
          message: `Organization has less than $1.00 in credits (${(balance / 100).toFixed(2)} remaining).`,
          metadata: { balance, organizationId: orgId },
        };
      }
      return null;
    },
  },
  {
    id: 'conversion_drop',
    name: 'Lead Quality Alert',
    description: 'High volume of cold or dead leads indicating poor lead quality',
    severity: 'warning',
    check: async (orgId: number): Promise<AlertResult | null> => {
      const { total, coldOrDead } = await leadStageFigures(orgId);

      if (total < 10) return null;

      const coldDeadRate = (coldOrDead / total) * 100;

      if (coldDeadRate > 50) {
        return {
          alertType: 'conversion_drop',
          title: 'Lead Quality Issue',
          message: `${coldDeadRate.toFixed(0)}% of leads (${coldOrDead}) are cold or dead. Consider improving lead sources or follow-up timing.`,
          metadata: { totalLeads: total, coldOrDead, coldDeadRate },
        };
      }
      return null;
    },
  },
  {
    id: 'high_churn_risk',
    name: 'High Churn Risk',
    description: 'Multiple notes at risk of default',
    severity: 'warning',
    check: async (orgId: number): Promise<AlertResult | null> => {
      const { activeCount, atRiskCount, atRiskBalance } = await noteRiskFigures(orgId);

      if (activeCount > 0) {
        const riskPercentage = (atRiskCount / activeCount) * 100;
        if (riskPercentage > 10) {
          const atRiskAmount = atRiskBalance;
          return {
            alertType: 'high_churn_risk',
            title: 'High Portfolio Risk',
            message: `${riskPercentage.toFixed(1)}% of notes (${atRiskCount}) are at serious risk. $${atRiskAmount.toFixed(2)} at risk.`,
            metadata: { atRiskCount, atRiskAmount, riskPercentage },
          };
        }
      }
      return null;
    },
  },
];

export class AlertingService {
  async checkAlerts(organizationId: number): Promise<void> {
    for (const rule of alertRules) {
      try {
        const result = await rule.check(organizationId);
        if (result) {
          await this.createAlert(organizationId, rule.severity, result);
        } else {
          // Every rule's id is the alert type it raises.
          await this.closeAlerts(organizationId, rule.id);
        }
      } catch (error) {
        logger.error(`[Alerting] Error checking rule ${rule.id}`, error);
      }
    }
  }

  /**
   * One lasting condition is ONE open alert. The old lookup asked for a row
   * created TODAY, so a condition that lasted a month left thirty open rows,
   * each routed to the founder as if it were news, and nothing ever closed one.
   *
   * Same rule as portfolioHealth.ts: an open alert is brought up to date, a
   * dismissed one stays dismissed while the condition lasts, and a new one is
   * raised only when none is live. An alert that got more severe is news again.
   *
   * Returns true when a new alert was raised.
   */
  private async createAlert(
    organizationId: number,
    severity: IrSeverity,
    alert: AlertResult
  ): Promise<boolean> {
    const created = await db.transaction(async (tx) => {
      // Two passes over one org at once must not both find nothing live.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`alerting:${organizationId}:${alert.alertType}`}))`,
      );
      const isLive = and(eq(systemAlerts.alertType, alert.alertType), ne(systemAlerts.status, 'resolved'));
      const [live] = await tx
        .select({ id: systemAlerts.id, severity: systemAlerts.severity, status: systemAlerts.status })
        .from(systemAlerts)
        .where(and(eq(systemAlerts.organizationId, organizationId), isLive))
        .orderBy(desc(systemAlerts.id))
        .limit(1);

      if (live) {
        // The copies the old daily rule left behind: the newest is kept.
        await tx
          .update(systemAlerts)
          .set({ status: 'resolved', resolvedAt: clock.now() })
          .where(and(eq(systemAlerts.organizationId, organizationId), isLive, ne(systemAlerts.id, live.id)));

        if (IR_SEVERITY_RANK[severity] >= IR_SEVERITY_RANK[coerceIrSeverity(live.severity)]) {
          if (live.status !== 'dismissed') {
            await tx
              .update(systemAlerts)
              .set({ severity, title: alert.title, message: alert.message, metadata: alert.metadata })
              .where(and(eq(systemAlerts.organizationId, organizationId), isLive, eq(systemAlerts.id, live.id)));
          }
          return null;
        }
        await tx
          .update(systemAlerts)
          .set({ status: 'resolved', resolvedAt: clock.now() })
          .where(and(eq(systemAlerts.organizationId, organizationId), isLive, eq(systemAlerts.id, live.id)));
      }

      const [row] = await tx.insert(systemAlerts).values({
        type: alert.alertType,
        alertType: alert.alertType,
        severity,
        organizationId,
        title: alert.title,
        message: alert.message,
        metadata: alert.metadata,
        status: 'new',
      }).returning();
      return row;
    });

    if (!created) return false;

    logger.info(`[Alerting] Created ${severity} alert: ${alert.title}`);

    // Route alert through escalation-only policy (P0-P3)
    try {
      const { alertPolicyService } = await import("./alertPolicy");
      await alertPolicyService.routeAlert(created.id);
    } catch (policyErr) {
      logger.error("[Alerting] Alert policy routing failed", policyErr);
    }

    // Sovereign Company Protocol — Sentinel broadcasts to incidents channel.
    // The locked IR ladder tops out at "critical" (there is no "high" rung),
    // so the broadcast fires on critical alerts only.
    if (severity === "critical") {
      try {
        const { agentCommsService } = await import("./agentComms");
        await agentCommsService.broadcast({
          from: "sentinel_devops",
          channel: "incidents",
          priority: "critical",
          subject: `Alert: ${alert.title}`,
          body: alert.message,
          data: { alertType: alert.alertType, severity, organizationId },
        });
      } catch {}
    }
    return true;
  }

  /** The condition no longer holds: close every live alert about it. */
  private async closeAlerts(organizationId: number, alertType: string): Promise<void> {
    await db
      .update(systemAlerts)
      .set({ status: 'resolved', resolvedAt: clock.now() })
      .where(
        and(
          eq(systemAlerts.organizationId, organizationId),
          eq(systemAlerts.alertType, alertType),
          ne(systemAlerts.status, 'resolved'),
        )
      );
  }

  async getAlerts(filters?: {
    organizationId?: number;
    severity?: string;
    status?: string;
    limit?: number;
  }) {
    let query = db.select().from(systemAlerts);
    
    const conditions = [];
    if (filters?.organizationId) {
      conditions.push(eq(systemAlerts.organizationId, filters.organizationId));
    }
    if (filters?.severity) {
      conditions.push(eq(systemAlerts.severity, filters.severity));
    }
    if (filters?.status) {
      conditions.push(eq(systemAlerts.status, filters.status));
    }

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }

    if (filters?.limit) {
      query = query.limit(filters.limit) as any;
    }

    return query;
  }

  async resolveAlert(id: number): Promise<void> {
    await db
      .update(systemAlerts)
      .set({ status: 'resolved', resolvedAt: clock.now() })
      .where(eq(systemAlerts.id, id));
  }

  async runDailyAlertCheck(): Promise<{ checked: number; alertsCreated: number }> {
    const orgs = await db
      .select()
      .from(organizations)
      .where(ne(organizations.subscriptionStatus, 'cancelled'));

    let checked = 0;
    let alertsCreated = 0;

    for (const org of orgs) {
      try {
        // ── Pax controls: the one reader (AUTONOMY_SPEC.md §4.4) ──────────
        // Alerts are cards. A paused org gets no new ones this tick (the
        // page says "no new cards until the pause lifts"); nothing is marked
        // failed and the next tick re-checks. Fails CLOSED on a failed read.
        const controls = await getPaxControls(org.id);
        if (controls.paused) {
          logger.info(`[Alerting] Skipping org ${org.id} — Pax is paused`, {
            metadata: {
              reason: "skipped_paused",
              organizationId: org.id,
              pausedUntil: controls.pausedUntil?.toISOString() ?? null,
              checkFailed: controls.checkFailed,
            },
          });
          continue;
        }

        // Per-org delta: count THIS org's alerts before and after, so the
        // tally is the org's own and the read is org-scoped.
        const beforeCount = await db
          .select({ count: sql<number>`count(*)` })
          .from(systemAlerts)
          .where(eq(systemAlerts.organizationId, org.id));
        
        await this.checkAlerts(org.id);
        await this.checkLeadAging(org.id);
        
        const afterCount = await db
          .select({ count: sql<number>`count(*)` })
          .from(systemAlerts)
          .where(eq(systemAlerts.organizationId, org.id));
        
        alertsCreated += (afterCount[0]?.count || 0) - (beforeCount[0]?.count || 0);
        checked++;
      } catch (error) {
        logger.error(`[Alerting] Error checking org ${org.id}`, error);
      }
    }

    return { checked, alertsCreated };
  }

  /**
   * The lead-aging alert job. It grades the SAME population the aging list
   * shows (DEFECT-0171): every candidate in the whole book. It read the
   * capped getLeads list (the newest 5000), so past it the leads that had
   * aged longest appeared on the aging list and never raised an alert.
   */
  async checkLeadAging(organizationId: number): Promise<{ agingLeads: AgingLead[]; alertsCreated: number }> {
    const agingLeads = await this.gradeAgingLeads(organizationId);
    let alertsCreated = 0;
    // One read for the org's live aging alerts, not one per lead: over the
    // whole book the per-lead lookup was a query for every aging lead.
    const live = await this.reconcileAgingAlerts(organizationId, new Set(agingLeads.map((l) => `lead_aging_${l.id}`)));

    const severityMap: Record<'urgent' | 'warning' | 'info', IrSeverity> = {
      urgent: 'critical',
      warning: 'warning',
      info: 'info',
    };
    const titleMap = {
      urgent: 'Hot Lead Going Cold',
      warning: 'Warm Lead Needs Attention',
      info: 'Lead Going Stale',
    };

    for (const aging of agingLeads) {
      const { urgency, nurturingStage: stage, daysSinceContact } = aging;
      const alertType = `lead_aging_${aging.id}`;
      const severity = severityMap[urgency];
      const message = `${aging.firstName} ${aging.lastName} (${stage} lead) hasn't been contacted in ${daysSinceContact} days. Score: ${aging.score ?? 'N/A'}.`;

      const already = live.get(alertType);
      if (
        already &&
        IR_SEVERITY_RANK[severity] >= IR_SEVERITY_RANK[coerceIrSeverity(already.severity)] &&
        (already.status === 'dismissed' || already.message === message)
      ) {
        continue;
      }

      const raised = await this.createAlert(organizationId, severity, {
        alertType,
        title: titleMap[urgency],
        message,
        metadata: {
          leadId: aging.id,
          leadName: `${aging.firstName} ${aging.lastName}`,
          nurturingStage: stage,
          score: aging.score,
          daysSinceContact,
          lastContactedAt: aging.lastContactedAt,
          urgency,
        },
      });
      if (raised) alertsCreated++;
    }

    return { agingLeads, alertsCreated };
  }

  /**
   * The org's live aging alerts by type, one per lead that is still aging.
   * Closes the rest: the alert of a lead since contacted, closed or deleted,
   * and the older copies the daily rule left for a lead still aging.
   */
  private async reconcileAgingAlerts(
    organizationId: number,
    stillAging: ReadonlySet<string>,
  ): Promise<Map<string, { severity: string; status: string; message: string }>> {
    const rows = await db
      .select({
        id: systemAlerts.id,
        alertType: systemAlerts.alertType,
        severity: systemAlerts.severity,
        status: systemAlerts.status,
        message: systemAlerts.message,
      })
      .from(systemAlerts)
      .where(
        and(
          eq(systemAlerts.organizationId, organizationId),
          like(systemAlerts.alertType, 'lead\\_aging\\_%'),
          ne(systemAlerts.status, 'resolved'),
        )
      )
      .orderBy(desc(systemAlerts.id));

    const live = new Map<string, { severity: string; status: string; message: string }>();
    const toClose: number[] = [];
    for (const { id, alertType, ...row } of rows) {
      if (alertType === null || !stillAging.has(alertType) || live.has(alertType)) toClose.push(id);
      else live.set(alertType, row);
    }
    for (let i = 0; i < toClose.length; i += 1000) {
      await db
        .update(systemAlerts)
        .set({ status: 'resolved', resolvedAt: clock.now() })
        .where(and(eq(systemAlerts.organizationId, organizationId), inArray(systemAlerts.id, toClose.slice(i, i + 1000))));
    }
    return live;
  }

  async getAgingLeads(organizationId: number, scope?: AssignedLeadScope): Promise<AgingLead[]> {
    const agingLeads = await this.gradeAgingLeads(organizationId, scope);
    return agingLeads.sort((a, b) => {
      const urgencyOrder = { urgent: 0, warning: 1, info: 2 };
      return urgencyOrder[a.urgency] - urgencyOrder[b.urgency];
    });
  }

  /**
   * Every aging lead in the book, graded once (DEFECT-0171). The capped
   * getLeads list is the NEWEST 5000, so past it the leads that had aged
   * longest were the ones left off. The aging list and the alert job both
   * read this, so they cannot disagree about who is aging.
   */
  private async gradeAgingLeads(organizationId: number, scope?: AssignedLeadScope): Promise<AgingLead[]> {
    const now = clock.nowMs();
    const candidates = await agingLeadCandidates(organizationId, new Date(now), scope);
    const agingLeads: AgingLead[] = [];

    for (const lead of candidates) {
      // `converted` is not a lead status — the canonical end of the funnel
      // is `closed`, which is already named beside it, so this third term
      // was inert. Stated once, from the vocabulary.
      if ((TERMINAL_LEAD_STATUSES as readonly string[]).includes(lead.status ?? '')) {
        continue;
      }

      const lastContact = lead.lastContactedAt || lead.createdAt;
      const daysSinceContact = lastContact
        ? Math.floor((now - new Date(lastContact).getTime()) / (1000 * 60 * 60 * 24))
        : 999;

      const stage = lead.nurturingStage || 'new';
      let urgency: 'urgent' | 'warning' | 'info' | null = null;

      if (stage === 'hot' && daysSinceContact >= 3) {
        urgency = 'urgent';
      } else if (stage === 'warm' && daysSinceContact >= 7) {
        urgency = 'warning';
      } else if (daysSinceContact >= 14) {
        urgency = 'info';
      }

      if (urgency) {
        agingLeads.push({
          id: lead.id,
          firstName: lead.firstName,
          lastName: lead.lastName || '',
          nurturingStage: stage,
          score: lead.score,
          lastContactedAt: lastContact ? new Date(lastContact) : null,
          daysSinceContact,
          urgency,
        });
      }
    }

    return agingLeads;
  }
}

export const alertingService = new AlertingService();
