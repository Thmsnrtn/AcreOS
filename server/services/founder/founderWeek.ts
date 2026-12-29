/**
 * The founder's week — the READS behind shared/outcomes/founderWeek.ts.
 *
 * computeFounderWeek() is the one entry point both consumers call:
 *   - the Letter's outcomes + founder-load section (GET /api/founder/letter/week,
 *     server/routes-founder-customer-outcomes.ts), and
 *   - the 7am briefing email (server/services/founderBriefing.ts).
 * It reads raw rows for the last two weeks and hands them to the pure
 * projection; it computes nothing itself, so neither consumer can drift.
 *
 * Cross-organization by design: this is the founder's view of the whole
 * business. Every read is an aggregate input — the projection returns counts
 * only, never an organization id, name or row. AcreOS's own (founder) orgs
 * are not customers and are excluded from every customer-side read.
 *
 * Each source is read independently. A failed read becomes `null` — reported
 * as "not measured" — and never a zero (refuse, not fabricate).
 */
import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import {
  autopilotPendingActions,
  deals,
  decisionsInboxItems,
  mrrSnapshots,
  organizations,
  paxDecisionAppeals,
  payments,
  soleneFounderAsks,
  subscriptionEvents,
  supportTickets,
} from "@shared/schema";
import { countedPayment } from "../../storage/countedPayments";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import {
  FOUNDER_WEEK_DAYS,
  HUMAN_QUEUE_RESOLUTION_TYPES,
  projectFounderWeek,
  type FounderWeekFacts,
  type FounderWeekReport,
} from "@shared/outcomes/founderWeek";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { realDeal, realPayment } from "../onboarding/sampleFilters";
import { liveMrrDetail } from "../finance/runwayModel";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";
import { liveDeal } from "../../storage/liveBook";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Two weeks of rows: this week and last week. */
const LOOKBACK_MS = 2 * FOUNDER_WEEK_DAYS * DAY_MS;
/** MRR snapshots: enough to find a baseline ~1 week and ~2 weeks back (weekly job). */
const SNAPSHOT_LOOKBACK_MS = 27 * DAY_MS;

/** Ticket statuses that mean the ticket is settled. */
const RESOLVED_TICKET_STATUSES = ["resolved", "closed"] as const;

const REASON = "founder Letter + briefing: founder load and outcome counts across organizations, no org ids returned";

/** A customer org: not one of AcreOS's own founder orgs. */
const customerOrg = () => or(eq(organizations.isFounder, false), isNull(organizations.isFounder));

async function settle<T>(source: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    logger.warn("[founderWeek] source unreadable — reported as not measured", {
      metadata: { source, detail: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
}

/** Raw rows for the two weeks ending at `nowMs`. Each source independent; failure → null. */
async function gatherFounderWeekFacts(nowMs: number): Promise<FounderWeekFacts> {
  const pdb = unscopedForPlatformOps(REASON);
  const since = new Date(nowMs - LOOKBACK_MS);
  const until = new Date(nowMs);
  const snapSince = new Date(nowMs - SNAPSHOT_LOOKBACK_MS);

  const [asks, decisions, sends, supportEscalations, appeals, subEvents, mrrNow, snaps, closed, paid] =
    await Promise.all([
      settle("asks", () =>
        pdb
          .select({ askedAt: soleneFounderAsks.askedAt, askingAgentRole: soleneFounderAsks.askingAgentRole })
          .from(soleneFounderAsks)
          .where(and(gte(soleneFounderAsks.askedAt, since), lte(soleneFounderAsks.askedAt, until))),
      ),
      settle("decisions", () =>
        pdb
          .select({
            createdAt: decisionsInboxItems.createdAt,
            itemType: decisionsInboxItems.itemType,
            status: decisionsInboxItems.status,
            resolvedBy: decisionsInboxItems.resolvedBy,
            sourceTicketId: decisionsInboxItems.sourceTicketId,
          })
          .from(decisionsInboxItems)
          .where(and(gte(decisionsInboxItems.createdAt, since), lte(decisionsInboxItems.createdAt, until))),
      ),
      settle("sends", () =>
        pdb
          .select({
            createdAt: autopilotPendingActions.createdAt,
            handName: autopilotPendingActions.handName,
            approvedBy: autopilotPendingActions.approvedBy,
          })
          .from(autopilotPendingActions)
          .where(and(gte(autopilotPendingActions.createdAt, since), lte(autopilotPendingActions.createdAt, until))),
      ),
      settle("support", () =>
        pdb
          .select({ ticketId: supportTickets.id, createdAt: supportTickets.createdAt, category: supportTickets.category })
          .from(supportTickets)
          .innerJoin(organizations, and(eq(organizations.id, supportTickets.organizationId), customerOrg()))
          .where(
            and(
              gte(supportTickets.createdAt, since),
              lte(supportTickets.createdAt, until),
              inArray(supportTickets.resolutionType, [...HUMAN_QUEUE_RESOLUTION_TYPES]),
            ),
          ),
      ),
      settle("appeals", () =>
        pdb
          .select({ createdAt: paxDecisionAppeals.createdAt })
          .from(paxDecisionAppeals)
          .innerJoin(organizations, and(eq(organizations.id, paxDecisionAppeals.organizationId), customerOrg()))
          .where(and(gte(paxDecisionAppeals.createdAt, since), lte(paxDecisionAppeals.createdAt, until))),
      ),
      settle("subscriptionEvents", () =>
        pdb
          .select({
            createdAt: subscriptionEvents.createdAt,
            eventType: subscriptionEvents.eventType,
            fromTier: subscriptionEvents.fromTier,
            toTier: subscriptionEvents.toTier,
          })
          .from(subscriptionEvents)
          .innerJoin(organizations, and(eq(organizations.id, subscriptionEvents.organizationId), customerOrg()))
          .where(and(gte(subscriptionEvents.createdAt, since), lte(subscriptionEvents.createdAt, until))),
      ),
      settle("mrrNow", () => liveMrrDetail()),
      settle("mrrSnapshots", () =>
        pdb
          .select({
            capturedAt: mrrSnapshots.capturedAt,
            mrrCents: mrrSnapshots.mrrCents,
            payingOrgs: mrrSnapshots.payingOrgs,
          })
          .from(mrrSnapshots)
          .where(and(gte(mrrSnapshots.capturedAt, snapSince), lte(mrrSnapshots.capturedAt, until))),
      ),
      settle("dealsClosed", () =>
        pdb
          .select({ closedAt: deals.closingDate, organizationId: deals.organizationId })
          .from(deals)
          .innerJoin(organizations, and(eq(organizations.id, deals.organizationId), customerOrg()))
          .where(
            and(
              inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
              liveDeal(),
              realDeal(),
              gte(deals.closingDate, since),
              lte(deals.closingDate, until),
            ),
          ),
      ),
      settle("notePayments", () =>
        pdb
          .select({ paidAt: payments.paymentDate, organizationId: payments.organizationId })
          .from(payments)
          .innerJoin(organizations, and(eq(organizations.id, payments.organizationId), customerOrg()))
          .where(
            and(
              countedPayment(),
              realPayment(),
              gte(payments.paymentDate, since),
              lte(payments.paymentDate, until),
            ),
          ),
      ),
    ]);

  // "Handled without you" (shared/outcomes/founderWeek.ts projectSupportHandled):
  // the resolved tickets first, then the escalation cards for them. The card
  // read depends on the ticket ids, so it runs after; either failing is null.
  const supportResolved = await settle("supportResolved", () =>
    pdb
      .select({
        ticketId: supportTickets.id,
        resolvedAt: supportTickets.resolvedAt,
        resolutionType: supportTickets.resolutionType,
        resolvedBy: supportTickets.resolvedBy,
      })
      .from(supportTickets)
      .innerJoin(organizations, and(eq(organizations.id, supportTickets.organizationId), customerOrg()))
      .where(
        and(
          inArray(supportTickets.status, [...RESOLVED_TICKET_STATUSES]),
          gte(supportTickets.resolvedAt, since),
          lte(supportTickets.resolvedAt, until),
        ),
      ),
  );
  const resolvedIds = (supportResolved ?? []).map((r) => r.ticketId);
  const supportEscalationCards = await settle("supportEscalationCards", async () => {
    const createdInWindow = and(gte(decisionsInboxItems.createdAt, since), lte(decisionsInboxItems.createdAt, until));
    const rows = await pdb
      .select({
        sourceTicketId: decisionsInboxItems.sourceTicketId,
        createdAt: decisionsInboxItems.createdAt,
        status: decisionsInboxItems.status,
        resolvedBy: decisionsInboxItems.resolvedBy,
      })
      .from(decisionsInboxItems)
      .innerJoin(supportTickets, eq(supportTickets.id, decisionsInboxItems.sourceTicketId))
      .innerJoin(organizations, and(eq(organizations.id, supportTickets.organizationId), customerOrg()))
      .where(
        and(
          eq(decisionsInboxItems.itemType, "support_escalation"),
          resolvedIds.length > 0
            ? or(createdInWindow, inArray(decisionsInboxItems.sourceTicketId, resolvedIds))
            : createdInWindow,
        ),
      );
    return rows.flatMap((r) => (r.sourceTicketId == null ? [] : [{ ...r, sourceTicketId: r.sourceTicketId }]));
  });

  return {
    nowMs,
    asks,
    decisions,
    sends,
    supportEscalations,
    appeals,
    supportResolved,
    supportEscalationCards,
    subscriptionEvents: subEvents,
    mrrNow,
    mrrSnapshots: snaps,
    dealsClosed: closed,
    notePayments: paid,
  };
}

/**
 * THE canonical founder-week computation. The Letter route and the briefing
 * email both call this; neither re-derives any of it.
 */
export async function computeFounderWeek(now: Date = clock.now()): Promise<FounderWeekReport> {
  const nowMs = now.getTime();
  return projectFounderWeek(await gatherFounderWeekFacts(nowMs));
}
