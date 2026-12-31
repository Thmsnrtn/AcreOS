/**
 * How far along a goal is: what happened from its first day to its last, on the
 * organization's own calendar. Both goal screens read this, and what each type
 * counts is said to the customer in `GOAL_TYPES` (shared/goals/goalTypes.ts).
 *
 * The "Try with sample data" book is left out: a demonstration deal is not
 * progress toward the customer's own goal.
 */
import { and, count, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { activityEvents, campaignDeliveryEvents, deals, leadActivities, leadEmails, leads, notes, payments, type Goal } from "@shared/schema";
import { addDaysIso } from "@shared/dates/calendar";
import { dayStartsAt, recordedDay } from "@shared/dates/periods";
import { centsFromDecimal } from "@shared/finance/cents";
import { isGoalType, type GoalType } from "@shared/goals/goalTypes";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { db } from "../db";
import { countedPayment } from "../storage/countedPayments";
import { liveNote } from "../storage/liveNotes";
import { clock } from "../utils/clock";
import { zoneTodayIso } from "../utils/orgToday";
import { TOUCH_ACTIVITY_TYPES, touchActivityType } from "./compliance/contactFrequency";
import { realDeal, realLead, realNote, realPayment } from "./onboarding/sampleFilters";

interface Period {
  /** The first and last day counted, `YYYY-MM-DD`. */
  firstDay: string;
  lastDay: string;
  timeZone: string | null | undefined;
}

/** Something that happened at a moment: a payment, a call. */
const during = (at: AnyPgColumn, { firstDay, lastDay, timeZone }: Period): SQL =>
  and(gte(at, dayStartsAt(firstDay, timeZone)), lt(at, dayStartsAt(addDaysIso(lastDay, 1), timeZone))) as SQL;

/**
 * A day somebody picked is stored at UTC midnight, so SQL reads a day wide each
 * side and `inPeriod` settles which day the row names.
 */
const around = (at: AnyPgColumn | SQL, { firstDay, lastDay }: Period): SQL =>
  sql`${at} >= ${addDaysIso(firstDay, -1)}::timestamp AND ${at} < ${addDaysIso(lastDay, 2)}::timestamp`;

const inPeriod = (at: Date | null, { firstDay, lastDay, timeZone }: Period): boolean => {
  if (!at) return false;
  const day = recordedDay(at, timeZone);
  return day >= firstDay && day <= lastDay;
};

/** Closed on the closing date; with none recorded, when it was last changed (as `readAssignmentFees` dates it). */
async function dealsClosed(orgId: number, period: Period): Promise<number> {
  const rows = await db
    .select({ closingDate: deals.closingDate, updatedAt: deals.updatedAt })
    .from(deals)
    .where(and(
      eq(deals.organizationId, orgId),
      inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
      realDeal(),
      around(sql`COALESCE(${deals.closingDate}, ${deals.updatedAt})`, period),
    ));
  return rows.filter((d) => inPeriod(d.closingDate ?? d.updatedAt, period)).length;
}

/** Started, whatever became of it since: a note paid off early was still deployed. */
async function notesDeployed(orgId: number, period: Period): Promise<number> {
  const rows = await db
    .select({ startDate: notes.startDate })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), liveNote(), ne(notes.status, "pending"), realNote(), around(notes.startDate, period)));
  return rows.filter((n) => inPeriod(n.startDate, period)).length;
}

async function notePaymentsReceived(orgId: number, period: Period): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(${payments.amount}), 0)` })
    .from(payments)
    .where(and(eq(payments.organizationId, orgId), countedPayment(), realPayment(), during(payments.paymentDate, period)));
  return centsFromDecimal(row?.total) / 100;
}

/** The lead-timeline rows that are somebody calling, texting or emailing the lead. */
const CONTACT_ACTIVITY_TYPES = [
  ...TOUCH_ACTIVITY_TYPES.filter((type) => type !== touchActivityType("direct_mail")),
  // The Call and Text buttons on a lead (POST /api/leads/:id/contact-event).
  "phone_attempt", "phone_outcome", "sms_attempt", "sms_outcome",
];

/**
 * No single record holds every contact, so a lead counts when any of them says
 * it was reached. `lastContactedAt` alone would forget an earlier contact as
 * soon as a later one overwrote it.
 */
async function leadsContacted(orgId: number, period: Period): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(
      eq(leads.organizationId, orgId),
      isNull(leads.deletedAt),
      realLead(),
      or(
        during(leads.lastContactedAt, period),
        inArray(leads.id, db.select({ id: leadActivities.leadId }).from(leadActivities).where(and(
          eq(leadActivities.organizationId, orgId),
          inArray(leadActivities.type, CONTACT_ACTIVITY_TYPES),
          during(leadActivities.createdAt, period),
        ))),
        inArray(leads.id, db.select({ id: activityEvents.entityId }).from(activityEvents).where(and(
          eq(activityEvents.organizationId, orgId),
          eq(activityEvents.entityType, "lead"),
          eq(activityEvents.eventType, "contact_recorded"),
          during(activityEvents.eventDate, period),
        ))),
        inArray(leads.id, db.select({ id: leadEmails.leadId }).from(leadEmails).where(and(
          eq(leadEmails.organizationId, orgId),
          eq(leadEmails.direction, "outbound"),
          during(leadEmails.receivedAt, period),
        ))),
        // No organization column: the outer query's own leads scope it.
        inArray(leads.id, db.select({ id: campaignDeliveryEvents.leadId }).from(campaignDeliveryEvents).where(and(
          inArray(campaignDeliveryEvents.status, ["sent", "delivered"]),
          ne(campaignDeliveryEvents.channel, "direct_mail"),
          during(campaignDeliveryEvents.sentAt, period),
        ))),
      ),
    ));
  return Number(row?.n ?? 0);
}

const MEASURES: Record<GoalType, (orgId: number, period: Period) => Promise<number>> = {
  deals_closed: dealsClosed,
  notes_deployed: notesDeployed,
  revenue_earned: notePaymentsReceived,
  leads_contacted: leadsContacted,
};

export interface GoalProgress {
  /** null when nothing measures this goal's type. */
  currentValue: number | null;
  /** Whole percent of the target, never rounded up to a 100 not reached. */
  progressPct: number;
  period: "upcoming" | "running" | "ended";
}

export async function goalProgress(
  org: { id: number; timezone: string | null },
  goal: Pick<Goal, "goalType" | "targetValue" | "periodStart" | "periodEnd">,
): Promise<GoalProgress> {
  const timeZone = org.timezone;
  const firstDay = recordedDay(goal.periodStart, timeZone);
  const lastDay = recordedDay(goal.periodEnd, timeZone);
  const today = zoneTodayIso(timeZone, clock.now());
  const currentValue = isGoalType(goal.goalType)
    ? await MEASURES[goal.goalType](org.id, { firstDay, lastDay, timeZone })
    : null;
  const target = Number(goal.targetValue);
  return {
    currentValue,
    progressPct: target > 0 ? Math.max(0, Math.min(100, Math.floor(((currentValue ?? 0) / target) * 100))) : 0,
    period: today < firstDay ? "upcoming" : today > lastDay ? "ended" : "running",
  };
}
