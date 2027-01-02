/**
 * GET /api/today — consolidated Today-screen payload.
 *
 * Replaces the ~6 parallel client fetches the Today screen used to fan out
 * (/api/dashboard/today-priorities, /api/tasks, /api/alerts/active,
 * /api/dashboard/intelligence, /api/pax/insights, /api/pax/pax-suggestions)
 * with a single server-side gather + merge + rank. The screen can now paint
 * from one round-trip instead of waiting on the slowest of six.
 *
 * IMPORTANT — behavior-preserving: the merge + ranking here mirror exactly the
 * client-side logic that previously lived in client/src/pages/today.tsx. We
 * call the SAME storage methods and services the original endpoints used
 * (storage.getLeads/getDeals/getProperties/getNotes/getTasks, portfolioHealth,
 * the paxObservations table) — no business logic is re-invented.
 *
 * Sources merged server-side:
 *   - Pax priorities    (mirrors /api/dashboard/today-priorities)
 *   - Today's tasks     (mirrors /api/tasks, filtered to today/overdue)
 *   - Portfolio alerts  (mirrors /api/alerts/active)
 *   - Pax noticed       (mirrors /api/pax/insights observations/stale/expiring)
 *   - Pax suggests      (mirrors /api/pax/pax-suggestions)
 *   - AI action queue   (mirrors /api/dashboard/intelligence .actions)
 *
 * The Activity feed is intentionally NOT merged here: it is an independent
 * infinite-scroll surface (client/src/components/activity-feed.tsx) with its
 * own pagination, so folding it into a one-shot payload would break scroll.
 * It stays a separate client query — `activity` is returned as [] for shape
 * parity and the client renders <TodayActivityFeed /> as before.
 */

import { readAllDeals, readAllNotes } from "./storage/wholeBookReads";
import { onSampleParcel, realPayment, samplePropertyIds } from "./services/onboarding/sampleFilters";
import { dealValueCents, openDealsValue } from "@shared/deals/dealValue";
import { summarizeNoteBook } from "@shared/notes/noteBook";
import { openNotes } from "@shared/notes/noteBookReports";
import { installmentsDueCents } from "@shared/notes/installmentDue";
import { countPendingActionsByTool } from "./services/approvalKernel";
import {
  composeBriefSections,
  localBriefDate,
  parseTzOffset,
  type BriefSectionKey,
  type BriefSections,
} from "./services/morningBriefSections";
import { Router, type Response } from "express";
import { and, desc, eq, gt, gte, inArray, notInArray, sql } from "drizzle-orm";
import { paxObservations, leads as leadsTable, deals as dealsTable, properties as propertiesTable, payments as paymentsTable, todayQueueState, paxSends, scheduledTasks, scheduledTaskRuns, paxMorningBriefs, type Property } from "@shared/schema";
import { countedPayment } from "./storage/countedPayments";
import { acquiredNotes as acquiredNotesTable } from "@shared/schema/notes-vertical";
import { lenderCalendarDay } from "./services/notes/lenderCalendarDay";
import { paymentsDueWithinCents } from "./services/notes/paymentsDueWithin";
import { delinquentAcquiredNotes, type AcquiredBookNote, type AcquiredTodayNote } from "./services/finance/acquiredBook";
import type { Persona } from "@shared/models/auth";
import { todayGuard } from "./middleware/expensiveEndpointGuard";
import { db, storage } from "./storage";
import { runPortfolioHealthJob, getActiveAlerts } from "./services/portfolioHealth";
import { REDEMPTION_ALERT_TYPES } from "./services/tax/redemptionAlerts";
import { routeAITask, TaskComplexity } from "./services/aiRouter";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganization, getOrganizationId, getUserId } from "./types/request";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { ACCOUNT_ALERT_LINKS, accountItems, alertsForToday } from "./services/today/accountItems";
import { leadHasOptedOut } from "./services/leadContactability";
import { todayLeadFigures, type TodayLeadFigures } from "./storage/todayLeadFigures";
import { inLeadScope, type AssignedLeadScope } from "./storage/leadScope";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { observationsVisibleTo, type LeadViewer } from "./services/noticeLeadScope";
import { tasksVisibleTo } from "./services/recordsForViewer";
import { withDeletedRecords } from "./services/deletedTaskRecords";
import { livePropertyById, orgHasLiveProperty, staleListedProperties } from "./storage/todayPropertyReads";

import { ACTIVE_DEAL_STATUSES, TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "./utils/clock";
import { orgToday, orgTodayIso } from "./utils/orgToday";
import { resolveOrgTimeZone } from "./utils/orgTimeZone";
import { longDate } from "@shared/dates/calendar";
import { recordedDay } from "@shared/dates/periods";
import { rentSnapshot } from "./services/rental/rentSnapshot";
import { buildPaxPriorities } from "./services/today/paxPriorities";
import { linkToObservedRecord } from "./services/today/observedRecordLink";
import { acquiredBookToday, type AcquiredBookToday } from "./services/finance/acquiredBook";
import { orgHoldsNotesCertificatesOrLeases } from "./storage/todayPropertyReads";
import { routeParam } from "./utils/routeParams";
const router = Router();

const priorityRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
/** A task also has "urgent". The queue shows it as high and puts it first among them. */
const taskRank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

type DecisionSource =
  | "pax-priority"
  | "pax-suggests"
  | "pax-noticed"
  | "ai-queue"
  | "portfolio-alert";

// ── Inline action (Maren CPO #2) ────────────────────────────────────────────
// The habit-loop upgrade: every queue item carries an `inlineAction` describing
// what the operator can do WITHOUT leaving Today. `resolve` items can be
// Done / Snoozed / Dismissed in place via PATCH /api/today/queue/:id. When a
// `paxDraft` target is present, Today also offers "Pax, draft the follow-up"
// (deep-link with a compose intent) — still resolving the row on use.
//
// Discriminated on `kind` so the client can render exactly the right controls:
//   - "resolve"  : Done / Snooze 3d / Dismiss (always inline-resolvable)
//   - "navigate" : link-out only (legacy behavior, no inline resolution)
type InlineAction =
  | {
      kind: "resolve";
      // Optional Pax-draft affordance for follow-up-shaped items.
      paxDraft?: { entityType: "lead" | "deal"; entityId: number };
    }
  | { kind: "navigate" };

// ── Urgency classes (Tier 3C — the ranked spine) ────────────────────────────
// Every queue item belongs to exactly one urgency class, derived from REAL
// signals at the gather site (a past-due timestamp, a dollar consequence, a
// staleness clock). Items whose builder can't honestly claim urgency default
// to "routine" — no fabricated urgency, ever.
export type QueueUrgency = "overdue" | "money" | "time" | "routine";

export const URGENCY_ORDER: Record<QueueUrgency, number> = {
  overdue: 0, // a real deadline already passed (task past due)
  money: 1,   // dollars on the table now (offer expiring, live negotiation, late note)
  time: 2,    // a real clock is running (due today, staleness window closing)
  routine: 3, // everything else — honest default
};

interface DecisionItem {
  id: string;
  source: DecisionSource;
  priority: "high" | "medium" | "low";
  title: string;
  description: string;
  actionLabel: string;
  actionUrl: string;
  rank: number;
  confidence?: number | null;
  inlineAction?: InlineAction;
  // Urgency class set by the gather site that owns the underlying signal.
  // Absent → classified "routine" by the comparator (never upgraded).
  urgency?: QueueUrgency;
  /**
   * A prompt about the state of the book ("40 leads with no activity") with no
   * one event behind it. Done or Dismiss rests it for STANDING_REST_DAYS.
   */
  standing?: true;
}

/** Honest classification: an item is only as urgent as its builder could prove. */
export function classifyUrgency(item: Pick<DecisionItem, "urgency">): QueueUrgency {
  return item.urgency ?? "routine";
}

/**
 * The one ranking function for the Today queue (Tier 3C). Explainable order:
 *   1. urgency class — overdue → money-touching → time-sensitive → routine
 *   2. priority      — high → medium → low (within a class)
 *   3. rank          — the legacy per-source ordinal (stable within-class tiebreak)
 *   4. id            — lexicographic, so the full order is deterministic
 */
export function compareQueueItems(
  a: Pick<DecisionItem, "urgency" | "priority" | "rank" | "id">,
  b: Pick<DecisionItem, "urgency" | "priority" | "rank" | "id">,
): number {
  const ua = URGENCY_ORDER[classifyUrgency(a)];
  const ub = URGENCY_ORDER[classifyUrgency(b)];
  if (ua !== ub) return ua - ub;
  const pa = priorityRank[a.priority] ?? 1;
  const pb = priorityRank[b.priority] ?? 1;
  if (pa !== pb) return pa - pb;
  if (a.rank !== b.rank) return a.rank - b.rank;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// Snooze duration for the "Snooze 3d" inline action (Maren CPO #2).
const SNOOZE_DAYS = 3;
/** How long Done or Dismiss rests a standing prompt. */
const STANDING_REST_DAYS = 30;
/** Counts of the whole book: dismissed for a while, not for good. */
const STANDING_ALERT_TYPES: ReadonlySet<string> = new Set(["stale_leads", "stuck_deals", "stale_avm"]);

const alertHrefByType: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ACCOUNT_ALERT_LINKS).map(([t, l]) => [t, l.href])),
  note_overdue: "/money",
  stale_leads: "/pipeline#leads",
  stuck_deals: "/pipeline#board",
  stale_avm: "/pipeline#properties",
  ...Object.fromEntries(REDEMPTION_ALERT_TYPES.map((t) => [t, "/redemption-clock"])),
};

const alertLinkLabelByType: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ACCOUNT_ALERT_LINKS).map(([t, l]) => [t, l.label])),
  note_overdue: "View notes",
  stale_leads: "View leads",
  stuck_deals: "View deals",
  stale_avm: "View properties",
  ...Object.fromEntries(REDEMPTION_ALERT_TYPES.map((t) => [t, "Open redemption clock"])),
};

const DAY_MS = 24 * 60 * 60 * 1000;
function daysAgo(days: number, from: Date) {
  return new Date(from.getTime() - days * DAY_MS);
}

/**
 * An item's id: the record, then the day of the event that raised it. Done and
 * Dismiss are kept by this id, so they hide that event and no later one. An id
 * that named only the record hid a note's July payment because its February
 * one had been handled.
 */
export function eventId(record: string, event: Date | string | null | undefined): string {
  const at = event ? new Date(event) : null;
  return at && Number.isFinite(at.getTime()) ? `${record}.${at.toISOString().slice(0, 10)}` : record;
}

// ── Inline-action derivation (Maren CPO #2) ─────────────────────────────────
// Every queue item is now inline-resolvable (Done / Snooze / Dismiss). On TOP
// of that, follow-up-shaped items get a "Pax, draft the follow-up" affordance
// when we can extract the underlying lead/deal id from the synthetic item id.
//
// The synthetic ids the queue builder emits and the lead id they carry (each
// may end in ".<day>", see eventId):
//   stale-lead-<leadId>        (pax-noticed)
//   ai-follow-up-<leadId>      (ai-queue)
//   suggest-stale-<leadId>     (pax-suggests)
//   suggest-obs-<obsId>        (observation — no direct lead id; resolve-only)
// We parse a trailing integer ONLY for the known follow-up prefixes — never
// fabricate a target for items whose id doesn't carry a real entity id.
const FOLLOW_UP_LEAD_ID_PREFIXES = ["stale-lead-", "ai-follow-up-", "suggest-stale-"];

export function deriveInlineAction(item: Pick<DecisionItem, "id">): InlineAction {
  for (const prefix of FOLLOW_UP_LEAD_ID_PREFIXES) {
    if (item.id.startsWith(prefix)) {
      const raw = item.id.slice(prefix.length);
      const leadId = Number.parseInt(raw, 10);
      if (Number.isFinite(leadId) && leadId > 0) {
        return { kind: "resolve", paxDraft: { entityType: "lead", entityId: leadId } };
      }
    }
  }
  // Everything else is still resolvable in place — just no Pax-draft shortcut.
  return { kind: "resolve" };
}

// ── Inline-resolution state machine (Maren CPO #2) ──────────────────────────
// The two pure halves of the resolver, extracted for direct unit testing:
//   • resolveActionToState: the PATCH body's action → persisted (status,
//     snoozedUntil). "snooze" hides for SNOOZE_DAYS; done/dismiss hold for
//     as long as the item is the same event (eventId).
//   • isQueueItemHidden: given a persisted state row + now, should the GET
//     payload subtract this item? done/dismissed always, except a standing
//     prompt, which comes back after STANDING_REST_DAYS; snoozed only while the
//     snooze window is still in the future (so the item re-surfaces after).
export type ResolveAction = "done" | "snooze" | "dismiss";
export interface QueueResolveState {
  status: string;
  snoozedUntil: Date | null;
}

export function resolveActionToState(action: ResolveAction, now: Date): QueueResolveState {
  if (action === "snooze") {
    return { status: "snoozed", snoozedUntil: new Date(now.getTime() + SNOOZE_DAYS * DAY_MS) };
  }
  return { status: action === "done" ? "done" : "dismissed", snoozedUntil: null };
}

export function isQueueItemHidden(
  state: { status: string; snoozedUntil: Date | string | null; updatedAt?: Date | string | null } | undefined,
  now: Date,
  standing = false,
): boolean {
  if (!state) return false;
  if (state.status === "done" || state.status === "dismissed") {
    if (!standing || !state.updatedAt) return true;
    return new Date(state.updatedAt).getTime() > daysAgo(STANDING_REST_DAYS, now).getTime();
  }
  if (state.status === "snoozed") {
    return !!state.snoozedUntil && new Date(state.snoozedUntil).getTime() > now.getTime();
  }
  return false;
}

// ── Receipts (Tier 3C) — "what Pax/the system DID while you were away" ──────
// Every receipt is derived from real rows (pax_sends, completed payments,
// successful scheduled_task_runs of pax_prompt tasks). No rows → empty array → the client
// renders nothing. Receipts are COMPLETED events only; attention-needing
// items belong in the queue, not here.
//
// Deliberately EXCLUDED: outbound_email_log lifecycle mail. Those rows are
// real, but they're mail sent TO the operator (welcome, trial-ending) — the
// operator already has them in their own inbox, so surfacing them as "work
// done for you" would be padding, not a receipt.
export interface ReceiptItem {
  id: string;
  label: string;
  count: number;
  /** ISO timestamp of the most recent underlying row. */
  latestAt: string | null;
  /** Door-relative deep link to where the evidence lives. */
  href: string;
}

interface ReceiptsInput {
  sends: Array<{ id: number; channel: string; sentAt: Date | string | null }>;
  payments: Array<{ id: number; amount: string | number | null; processedAt: Date | string | null }>;
  /** Successful scheduled_task_runs rows of pax_prompt tasks (the "jobs" receipt source). */
  taskRuns?: Array<{ id: number; runAt: Date | string | null }>;
  /**
   * Exact counts, sums and latest timestamps from SQL aggregates. When
   * present they REPLACE what the row lists would give: the route used to
   * pass LIMIT-200 row lists with no ORDER BY, so "N payments posted — $X"
   * was a count and a dollar total over an arbitrary subset (DEFECT-0152).
   */
  totals?: {
    sendsByChannel: Array<{ channel: string; count: number; latestAt: Date | string | null }>;
    payments: { count: number; total: number; latestAt: Date | string | null };
    taskRuns: { count: number; latestAt: Date | string | null };
  };
}

function latestIso(stamps: Array<Date | string | null>): string | null {
  let max = -Infinity;
  for (const s of stamps) {
    if (!s) continue;
    const t = new Date(s).getTime();
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max === -Infinity ? null : new Date(max).toISOString();
}

const SEND_CHANNEL_NOUNS: Record<string, [string, string]> = {
  email: ["follow-up email", "follow-up emails"],
  sms: ["text", "texts"],
};

export function deriveReceipts(input: ReceiptsInput): ReceiptItem[] {
  const receipts: ReceiptItem[] = [];

  // Witnessed sends, grouped by channel — each group traces to pax_sends rows.
  const byChannel = new Map<string, { count: number; stamps: Array<Date | string | null> }>();
  if (input.totals) {
    for (const g of input.totals.sendsByChannel) {
      byChannel.set(g.channel || "other", { count: Number(g.count) || 0, stamps: [g.latestAt] });
    }
  } else {
    for (const s of input.sends) {
      const channel = s.channel || "other";
      const g = byChannel.get(channel) ?? { count: 0, stamps: [] };
      g.count++;
      g.stamps.push(s.sentAt);
      byChannel.set(channel, g);
    }
  }
  for (const [channel, g] of byChannel) {
    if (g.count <= 0) continue;
    const nouns = SEND_CHANNEL_NOUNS[channel] ?? ["send", "sends"];
    const count = g.count;
    receipts.push({
      id: `sends-${channel}`,
      label: `Pax sent ${count} ${count === 1 ? nouns[0] : nouns[1]}`,
      count,
      latestAt: latestIso(g.stamps),
      // The Pax door is /ai (/pax is a legacy redirect — skip the hop).
      href: "/ai",
    });
  }

  // Scheduled jobs that ran — traces to scheduled_task_runs rows of
  // pax_prompt tasks with status "success". Failed runs are NOT receipts (nothing got done).
  const runs = input.totals
    ? { count: Number(input.totals.taskRuns.count) || 0, stamps: [input.totals.taskRuns.latestAt] }
    : { count: input.taskRuns?.length ?? 0, stamps: (input.taskRuns ?? []).map((r) => r.runAt) };
  if (runs.count > 0) {
    const count = runs.count;
    receipts.push({
      id: "task-runs",
      label: `Pax ran ${count} scheduled ${count === 1 ? "task" : "tasks"}`,
      count,
      latestAt: latestIso(runs.stamps),
      href: "/ai",
    });
  }

  // Completed payments — traces to payments rows with status "completed".
  const paid = input.totals
    ? {
        count: Number(input.totals.payments.count) || 0,
        total: Number(input.totals.payments.total) || 0,
        stamps: [input.totals.payments.latestAt],
      }
    : {
        count: input.payments.length,
        total: input.payments.reduce((sum, p) => sum + (parseFloat(String(p.amount ?? "0") || "0") || 0), 0),
        stamps: input.payments.map((p) => p.processedAt),
      };
  if (paid.count > 0) {
    const { count, total } = paid;
    receipts.push({
      id: "payments-posted",
      label: `${count} ${count === 1 ? "payment" : "payments"} posted — $${Math.round(total).toLocaleString("en-US")}`,
      count,
      latestAt: latestIso(paid.stamps),
      href: "/money",
    });
  }

  // Most recent activity first; null timestamps sink. Deterministic via id tiebreak.
  receipts.sort((a, b) => {
    const ta = a.latestAt ? new Date(a.latestAt).getTime() : -Infinity;
    const tb = b.latestAt ? new Date(b.latestAt).getTime() : -Infinity;
    if (ta !== tb) return tb - ta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return receipts;
}

// ── Receipts window + user-local day boundary (Tier 3C) ─────────────────────
// The client sends `since` (epoch ms of its last recorded visit) and `tz`
// (minutes, Date#getTimezoneOffset). Both are advisory; the server clamps.
const RECEIPTS_MIN_WINDOW_MS = 12 * 60 * 60 * 1000; // always show at least "overnight"
const RECEIPTS_MAX_WINDOW_MS = 7 * DAY_MS;           // never dig further than a week

export function clampReceiptsSince(sinceMs: number | undefined, now: Date): Date {
  const floor = now.getTime() - RECEIPTS_MAX_WINDOW_MS;
  const ceil = now.getTime() - RECEIPTS_MIN_WINDOW_MS;
  const requested = Number.isFinite(sinceMs) ? (sinceMs as number) : ceil;
  return new Date(Math.min(Math.max(requested, floor), ceil));
}

/**
 * Start of the user's local calendar day. `tzOffsetMin` is the value of
 * Date#getTimezoneOffset() in the user's browser (positive west of UTC).
 * Falls back to the server's local midnight when absent/invalid.
 */
export function startOfUserDay(now: Date, tzOffsetMin: number | undefined): Date {
  const offset = Number.isFinite(tzOffsetMin) ? (tzOffsetMin as number) : now.getTimezoneOffset();
  const shifted = new Date(now.getTime() - offset * 60_000);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() + offset * 60_000);
}

/** Due dates are calendar days: `today` is the customer's (`orgToday`), not the server's. */
export function taskDueState(due: Date, today: Date): "overdue" | "today" | "later" {
  if (due < today) return "overdue";
  return due.getTime() < today.getTime() + DAY_MS ? "today" : "later";
}
/** A stored due date's own day, whatever zone the server runs in. */
export function taskDueLabel(due: Date): string {
  return due.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// ── Pax priorities: mirrors /api/dashboard/today-priorities ────────────────
async function gatherPaxPriorities(orgId: number, now: Date, leadScope?: AssignedLeadScope): Promise<DecisionItem[]> {
  // A pure note book runs no land mail: /campaigns is hidden for it
  // (sidebar-hidden-routes.ts byOrgInvestorType.notes), so the queue must not
  // tell it to "send a direct mail campaign" and link the hidden page.
  const orgRow = await Promise.resolve().then(() => storage.getOrganization(orgId)).catch(() => undefined);
  const runsLandMail = (orgRow as { investorType?: string | null } | undefined)?.investorType !== "notes";
  const [unscoredLeads, staleFollowUps, campaignFreshness] = await Promise.allSettled([
    db.select({ count: sql<number>`COUNT(*)` })
      .from(leadsTable)
      .where(and(
        eq(leadsTable.organizationId, orgId),
        inLeadScope(leadScope),
        // A deleted lead is `deletedAt` (DEFECT-0266), not a status.
        sql`${leadsTable.deletedAt} IS NULL`,
        // `converted` is not a lead status, so that term was inert; the
        // terminals are `closed` and `dead`. Spelled BARE inside raw SQL,
        // which is how it stayed invisible to a scan keyed on `leads.status`.
        notInArray(leadsTable.status, [...TERMINAL_LEAD_STATUSES]),
        sql`(score IS NULL OR last_score_at IS NULL)`,
      )),
    db.select({ count: sql<number>`COUNT(*)` })
      .from(leadsTable)
      .where(and(
        eq(leadsTable.organizationId, orgId),
        inLeadScope(leadScope),
        // A deleted lead is `deletedAt` (DEFECT-0266), not a status.
        sql`${leadsTable.deletedAt} IS NULL`,
        // `converted` is not a lead status, so that term was inert; the
        // terminals are `closed` and `dead`. Spelled BARE inside raw SQL,
        // which is how it stayed invisible to a scan keyed on `leads.status`.
        notInArray(leadsTable.status, [...TERMINAL_LEAD_STATUSES]),
        sql`(last_contacted_at IS NULL OR last_contacted_at < ${daysAgo(28, now).toISOString()})`,
      )),
    db.select({ lastSent: sql<string>`MAX(created_at)` })
      .from(sql`campaigns`)
      .where(sql`organization_id = ${orgId}`),
  ]);

  const unscoredCount = unscoredLeads.status === "fulfilled" ? Number(unscoredLeads.value[0]?.count) || 0 : 0;
  const staleCount = staleFollowUps.status === "fulfilled" ? Number(staleFollowUps.value[0]?.count) || 0 : 0;
  const lastSent = campaignFreshness.status === "fulfilled" ? campaignFreshness.value[0]?.lastSent : null;
  const lastCampaignDaysAgo = lastSent
    ? Math.floor((now.getTime() - new Date(lastSent).getTime()) / DAY_MS)
    : null; // never mailed, or the read failed: no history to state

  // One rule, shared with /api/dashboard/today-priorities. It never pads: an
  // org with nothing to act on gets no rows (see paxPriorities.ts).
  const priorities = buildPaxPriorities({ unscoredCount, staleCount, lastCampaignDaysAgo, runsLandMail });

  return priorities.map((p, idx) => ({
    id: `priority-${p.id}`,
    source: "pax-priority" as const,
    priority: p.priority,
    title: p.title,
    description: p.description,
    actionLabel: p.actionLabel,
    actionUrl: p.actionUrl,
    rank: idx,
    // Only the stale-follow-up priority sits on a real clock (28-day silence
    // window). Scoring/campaign/review prompts are honest routine.
    urgency: (p.id === "follow-up" ? "time" : "routine") as QueueUrgency,
    standing: true as const,
  }));
}

// ── Pax noticed: mirrors /api/pax/insights (observations/stale/expiring) ───
async function gatherPaxNoticed(orgId: number, now: Date, viewer: LeadViewer): Promise<DecisionItem[]> {
  const leadScope = viewer.scope;
  const items: DecisionItem[] = [];

  // Observations (status=detected), re-sorted by severity then recency, top 10.
  const rawObservations = await db
    .select({
      id: paxObservations.id,
      severity: paxObservations.severity,
      title: paxObservations.title,
      description: paxObservations.description,
      metadata: paxObservations.metadata,
      createdAt: paxObservations.createdAt,
    })
    .from(paxObservations)
    .where(and(
      eq(paxObservations.organizationId, orgId),
      eq(paxObservations.status, "detected"),
    ))
    .orderBy(desc(paxObservations.createdAt))
    .limit(50);

  const severityRank: Record<string, number> = { high: 3, medium: 2, low: 1, info: 0 };
  (await observationsVisibleTo(orgId, viewer, rawObservations))
    .sort((a, b) => {
      const rankDiff = (severityRank[b.severity] ?? 0) - (severityRank[a.severity] ?? 0);
      if (rankDiff !== 0) return rankDiff;
      return new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime();
    })
    .slice(0, 10)
    .forEach((obs) => {
      const sev: "high" | "medium" | "low" =
        obs.severity === "high" ? "high" : obs.severity === "medium" ? "medium" : "low";
      items.push({
        id: `obs-${obs.id}`,
        source: "pax-noticed",
        priority: sev,
        title: obs.title,
        description: obs.description,
        actionLabel: "Review",
        actionUrl: "/pax#insights",
        rank: 300 + priorityRank[sev],
        // High-severity observations carry a real degradation signal; the
        // rest are informational → routine.
        urgency: sev === "high" ? "time" : "routine",
      });
    });

  // Stale leads: not contacted in > 21 days.
  const twentyOneDaysAgo = daysAgo(21, now);
  const allActiveLeads = await db
    .select({
      id: leadsTable.id,
      firstName: leadsTable.firstName,
      lastName: leadsTable.lastName,
      lastContactedAt: leadsTable.lastContactedAt,
      status: leadsTable.status,
      doNotContact: leadsTable.doNotContact,
      optOutDate: leadsTable.optOutDate,
    })
    .from(leadsTable)
    .where(and(eq(leadsTable.organizationId, orgId), sql`${leadsTable.deletedAt} IS NULL`, inLeadScope(leadScope)));

  allActiveLeads
    .filter((l) => {
      if (l.status === "closed" || l.status === "dead") return false;
      if (leadHasOptedOut(l)) return false;
      if (!l.lastContactedAt) return true;
      return new Date(l.lastContactedAt).getTime() < twentyOneDaysAgo.getTime();
    })
    .map((l) => ({
      id: l.id,
      firstName: l.firstName,
      lastName: l.lastName,
      lastContactedAt: l.lastContactedAt,
      daysSinceContact: l.lastContactedAt
        ? Math.floor((now.getTime() - new Date(l.lastContactedAt).getTime()) / DAY_MS)
        : 999,
    }))
    .sort((a, b) => b.daysSinceContact - a.daysSinceContact)
    .forEach((lead) => {
      items.push({
        id: eventId(`stale-lead-${lead.id}`, lead.lastContactedAt),
        source: "pax-noticed",
        priority: "medium",
        title: `${lead.firstName} ${lead.lastName} hasn't been contacted`,
        description: lead.daysSinceContact >= 999
          ? "Never contacted"
          : `${lead.daysSinceContact} days since last contact`,
        actionLabel: "Follow up",
        actionUrl: "/leads",
        rank: 310,
        // Backed by a real lastContactedAt staleness clock (21+ days).
        urgency: "time",
      });
    });

  // Offers sent in the last 72 hours with no answer recorded. The deal holds no
  // expiry date, so the row states when the offer went out and nothing more.
  const seventyTwoHoursAgo = new Date(now.getTime() - 72 * 60 * 60 * 1000);
  const recentDeals = await db
    .select({
      id: dealsTable.id,
      propertyId: dealsTable.propertyId,
      offerDate: dealsTable.offerDate,
    })
    .from(dealsTable)
    .where(and(
      eq(dealsTable.organizationId, orgId),
      eq(dealsTable.status, "offer_sent"),
      gte(dealsTable.offerDate, seventyTwoHoursAgo),
    ))
    .orderBy(desc(dealsTable.offerDate));

  const timeZone = recentDeals.length > 0 ? await resolveOrgTimeZone(orgId) : "UTC";
  const propertyIds = [...new Set(recentDeals.map((d) => d.propertyId).filter(Boolean))];
  const propertyMap: Record<number, string> = {};
  if (propertyIds.length > 0) {
    const props = await db
      .select({ id: propertiesTable.id, address: propertiesTable.address })
      .from(propertiesTable)
      .where(eq(propertiesTable.organizationId, orgId));
    for (const p of props) {
      if (propertyIds.includes(p.id)) {
        propertyMap[p.id] = p.address ?? `Property #${p.id}`;
      }
    }
  }

  recentDeals.forEach((d) => {
    const title = propertyMap[d.propertyId] ?? `Deal #${d.id}`;
    items.push({
      id: eventId(`offer-out-${d.id}`, d.offerDate),
      source: "pax-noticed",
      priority: "high",
      title,
      description: d.offerDate
        ? `Offer sent ${longDate(recordedDay(d.offerDate, timeZone))}. No answer recorded yet.`
        : "No answer recorded yet.",
      actionLabel: "View deal",
      actionUrl: "/deals",
      rank: 250,
      // A live offer is money on the table.
      urgency: "money",
    });
  });

  return items;
}

// ── Pax suggests: mirrors /api/pax/pax-suggestions ─────────────────────────
async function gatherPaxSuggests(orgId: number, now: Date, viewer: LeadViewer): Promise<DecisionItem[]> {
  const leadScope = viewer.scope;
  const seventyTwoHoursAgo = new Date(now.getTime() - 72 * 60 * 60 * 1000);

  const detectedObs = await db
    .select({
      id: paxObservations.id,
      type: paxObservations.type,
      title: paxObservations.title,
      description: paxObservations.description,
      confidenceScore: paxObservations.confidenceScore,
      metadata: paxObservations.metadata,
    })
    .from(paxObservations)
    .where(and(
      eq(paxObservations.organizationId, orgId),
      eq(paxObservations.status, "detected"),
      gte(paxObservations.detectedAt, seventyTwoHoursAgo),
      gt(paxObservations.confidenceScore, 70),
    ))
    .orderBy(desc(paxObservations.confidenceScore), desc(paxObservations.detectedAt))
    .limit(20);

  const recentObs = await observationsVisibleTo(orgId, viewer, detectedObs);

  type Suggestion = {
    id: string; suggestion: string; rationale: string; actionLabel: string; actionUrl: string;
    /** A REAL model score (paxObservations.confidenceScore / 100); absent for rule-derived items. */
    confidence?: number;
  };
  const suggestions: Suggestion[] = [];

  for (const obs of recentObs) {
    if (suggestions.length >= 3) break;
    const confidence = (obs.confidenceScore ?? 0) / 100;
    let actionLabel = "Review";
    let actionUrl = "/today";
    if (obs.type === "activity_drop" || obs.type === "anomaly") {
      actionLabel = "Open pipeline"; actionUrl = "/pipeline";
    } else if (obs.type === "opportunity" || obs.type === "optimization") {
      ({ actionLabel, actionUrl } = linkToObservedRecord(obs.metadata));
    } else if (obs.type === "quota_warning" || obs.type === "performance") {
      actionLabel = "View Analytics"; actionUrl = "/analytics";
    } else if (obs.type === "data_issue" || obs.type === "error_pattern") {
      actionLabel = "Review"; actionUrl = "/settings";
    } else if (obs.type === "usage_spike") {
      actionLabel = "View Dashboard"; actionUrl = "/";
    }
    suggestions.push({
      id: `obs-${obs.id}`,
      suggestion: obs.title,
      rationale: obs.description,
      actionLabel,
      actionUrl,
      confidence,
    });
  }

  // Fill remaining slots from stale leads (up to 3 total).
  if (suggestions.length < 3) {
    const twentyOneDaysAgo = daysAgo(21, now);
    const staleLeads = await db
      .select({
        id: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        lastContactedAt: leadsTable.lastContactedAt,
        status: leadsTable.status,
        email: leadsTable.email,
        doNotContact: leadsTable.doNotContact,
        optOutDate: leadsTable.optOutDate,
      })
      .from(leadsTable)
      .where(and(eq(leadsTable.organizationId, orgId), sql`${leadsTable.deletedAt} IS NULL`, inLeadScope(leadScope)))
      .orderBy(leadsTable.lastContactedAt)
      .limit(50);

    const staleFiltered = staleLeads
      .filter((l) => {
        if (["closed", "dead"].includes(l.status ?? "")) return false;
        if (leadHasOptedOut(l)) return false;
        if (!l.lastContactedAt) return true;
        return new Date(l.lastContactedAt).getTime() < twentyOneDaysAgo.getTime();
      })
      .slice(0, 5);

    for (const lead of staleFiltered) {
      if (suggestions.length >= 3) break;
      const daysSince = lead.lastContactedAt
        ? Math.floor((now.getTime() - new Date(lead.lastContactedAt).getTime()) / DAY_MS)
        : null;
      const daysText = daysSince != null ? `${daysSince} days ago` : "never";
      suggestions.push({
        id: eventId(`stale-${lead.id}`, lead.lastContactedAt),
        suggestion: `Follow up with ${lead.firstName} ${lead.lastName}`,
        rationale: `Last contacted ${daysText}. Re-engaging stale leads improves conversion rates.`,
        actionLabel: "Open lead",
        actionUrl: `/leads/${lead.id}`,
        // No confidence: this is a deterministic staleness RULE (21 days
        // since last contact), not a model score. The former 0.82 was a
        // fabricated number the client rendered as a threshold (spec §3d).
      });
    }
  }

  return suggestions.slice(0, 3).map((s) => {
    const confidence = typeof s.confidence === "number" ? s.confidence : null;
    return {
      id: `suggest-${s.id}`,
      source: "pax-suggests" as const,
      priority:
        confidence === null ? "medium" : confidence >= 0.85 ? "high" : confidence >= 0.7 ? "medium" : "low",
      title: s.suggestion,
      description: s.rationale,
      actionLabel: s.actionLabel,
      actionUrl: s.actionUrl,
      rank: 400 + (confidence === null ? 5 : (1 - confidence) * 10),
      // Only a real model score is emitted; a rule-derived item carries none
      // (the client's "Pax would handle" / Override pill read this field —
      // both are gone, spec §3d).
      ...(confidence !== null ? { confidence } : {}),
      // Stale-lead suggestions ride a real 21-day silence clock; observation
      // suggestions are opportunities, not deadlines → routine.
      urgency: (s.id.startsWith("stale-") ? "time" : "routine") as QueueUrgency,
    };
  });
}

// ── AI action queue: mirrors the .actions slice of /api/dashboard/intelligence
async function gatherAiQueue(
  orgId: number,
  now: Date,
  staleFollowUps: TodayLeadFigures["staleFollowUps"],
  allDeals: Awaited<ReturnType<typeof storage.getDeals>>,
  staleListings: Property[],
): Promise<DecisionItem[]> {
  type Action = { id: string; priority: "high" | "medium" | "low"; title: string; description: string; actionLabel: string; actionUrl: string };
  const actions: Action[] = [];

  // Chosen over the whole lead book in SQL (DEFECT-0171): open, not opted
  // out, uncontacted 7+ days, longest-waiting first. The filter below is the
  // same rule again, as a guard on what the query returned.
  const staleLeads = staleFollowUps.filter(
    (l) => l.status !== "closed" && l.status !== "dead" && !leadHasOptedOut(l),
  );

  for (const lead of staleLeads) {
    const daysSinceContact = lead.lastContactedAt
      ? Math.floor((now.getTime() - new Date(lead.lastContactedAt).getTime()) / DAY_MS)
      : null;
    actions.push({
      id: eventId(`follow-up-${lead.id}`, lead.lastContactedAt),
      priority: daysSinceContact && daysSinceContact > 14 ? "high" : "medium",
      title: `Follow up with ${lead.firstName} ${lead.lastName}`,
      description: daysSinceContact ? `Last contact ${daysSinceContact} days ago` : "Never contacted",
      actionLabel: "View Lead",
      actionUrl: "/leads",
    });
  }

  // Newest first, explicitly: the whole-book deal read is id-ascending, and
  // `.slice(0, 2)` on it pinned the two OLDEST open offers (DEFECT-0170 audit).
  const pendingDeals = allDeals
    .filter((d) => d.status === "offer_sent" || d.status === "negotiating")
    .sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())
    .slice(0, 2);
  for (const deal of pendingDeals) {
    // Fetched by id (DEFECT-0171): Today no longer loads a property book.
    const property = deal.propertyId ? await storage.getProperty(orgId, deal.propertyId) : undefined;
    const propertyName = property?.address || `Property #${deal.propertyId}`;
    const daysSinceOffer = deal.offerDate
      ? Math.floor((now.getTime() - new Date(deal.offerDate).getTime()) / DAY_MS)
      : null;
    actions.push({
      id: eventId(`review-deal-${deal.id}-${deal.status}`, deal.offerDate),
      priority: daysSinceOffer && daysSinceOffer > 5 ? "high" : "medium",
      title: `Review offer on ${propertyName}`,
      description: deal.status === "offer_sent" ? "Awaiting seller response" : "In negotiation",
      actionLabel: "View Deal",
      actionUrl: "/deals",
    });
  }

  // The two listings untouched longest, chosen over the whole property book
  // in SQL (DEFECT-0171): the capped list dropped the OLDEST properties,
  // which are exactly the listings sitting longest.
  for (const property of staleListings) {
    const daysListed = property.updatedAt
      ? Math.floor((now.getTime() - new Date(property.updatedAt).getTime()) / DAY_MS)
      : 0;
    if (daysListed > 30) {
      actions.push({
        id: eventId(`property-${property.id}`, property.updatedAt),
        priority: daysListed > 60 ? "high" : "medium",
        title: `Review listing for ${property.address || `Property #${property.id}`}`,
        description: `Listed for ${daysListed} days without a sale`,
        actionLabel: "View Property",
        actionUrl: "/properties",
      });
    }
  }

  actions.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority]);

  return actions.slice(0, 5).map((a) => ({
    id: `ai-${a.id}`,
    source: "ai-queue" as const,
    priority: a.priority,
    title: a.title,
    description: a.description,
    actionLabel: a.actionLabel,
    actionUrl: a.actionUrl,
    rank: 500 + priorityRank[a.priority],
    // review-deal-* = a live offer/negotiation (money on the table);
    // follow-up-* = real 7+/14+ day contact staleness (time-sensitive);
    // stale listings get no manufactured clock → routine.
    urgency: (a.id.startsWith("review-deal-")
      ? "money"
      : a.id.startsWith("follow-up-")
        ? "time"
        : "routine") as QueueUrgency,
  }));
}

// ── MorningBrief composer (Chesky) ──────────────────────────────────────────
// One-sentence persona-typed brief rendered above the Decision Queue.
//
// Today this is a static template per persona, fed by counts the route is
// already gathering (queue items, alerts, late notes, cash position). The
// surface is intentionally a single paragraph so we can swap the composer
// for an LLM call later without touching the client.
//
// First-close prefix: when the org has at least one closed deal, prefix the
// brief with "Since the {address-short} deal — " (Chesky's compounding-empathy
// move). Source: the earliest deal with status === "closed" (or "won"), joined
// to its property's address, read by id (DEFECT-0171: the first close's
// property is usually an old one, which the capped list dropped).
interface BriefInputs {
  // Each field is named for EXACTLY what it counts, and the brief may only
  // describe it that way (best-in-class audit 2026-10-20, §3 P1 #13). The
  // old names — paxReplies, curbSaves, netInflow30 — were proxies the
  // templates then relabeled: Pax-sourced queue items read as "sellers wrote
  // back overnight", active alerts as "you almost lost yesterday, saved",
  // seller-finance NOTE lateness as landlords' "rents hadn't landed", and a
  // 30-day PROJECTION as money that "cleared this month".
  paxQueueItems: number;     // queue items whose source is Pax (any age)
  topCounter: string | null; // best Pax-priority headline if present
  openAlerts: number;        // active portfolio alerts
  lateNotes: number;         // seller-finance notes in status late/delinquent
  postedLast24h: number;     // completed payment rows in the last 24h (real rows)
  noteIncomeDue30: number;   // scheduled payments on active notes due in the next 30 days
  leadsUncontacted14d: number; // open leads with no contact in 14+ days
  openDealsValue: number;    // value of open (not closed/cancelled) deals
  openNotes?: number;        // open notes in the org's own seller-finance book
  acquired?: AcquiredBookToday; // notes the org BOUGHT: a second book, always named, never added in
  firstClosePrefix?: string | null; // e.g. "Since the 4218 Cactus deal — "
}

// Strip an address down to a memorable short form: number + street name.
// "4218 W Cactus Rd, Phoenix, AZ 85021" → "4218 W Cactus". Conservative —
// returns the full first comma-segment when parsing is uncertain.
function shortAddressLabel(address: string | null | undefined): string | null {
  if (!address) return null;
  const head = address.split(",")[0]?.trim();
  if (!head) return null;
  // Drop a trailing street-type suffix (Rd / Ave / St / Blvd / Ln / Dr / Way / Ct / Pl).
  const suffixRe = /\s+(rd|road|ave|avenue|st|street|blvd|boulevard|ln|lane|dr|drive|way|ct|court|pl|place|hwy|highway|pkwy|parkway|ter|terrace|cir|circle)\.?$/i;
  return head.replace(suffixRe, "").trim() || head;
}

interface FirstCloseDealLike {
  status?: string | null;
  propertyId?: number | null;
  closingDate?: Date | string | null;
  updatedAt?: Date | string | null;
}
interface FirstClosePropertyLike {
  id: number;
  address?: string | null;
}

// The earliest closed deal, or undefined if none. Prefers closingDate; falls
// back to updatedAt when closingDate is missing.
function firstClosedDeal<D extends FirstCloseDealLike>(deals: D[]): D | undefined {
  const closed = deals.filter(
    (d) => d.status === "closed" || d.status === "won",
  );
  if (closed.length === 0) return undefined;

  const sortKey = (d: FirstCloseDealLike): number => {
    const ts = d.closingDate ?? d.updatedAt;
    if (!ts) return Number.POSITIVE_INFINITY;
    const t = new Date(ts).getTime();
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  closed.sort((a, b) => sortKey(a) - sortKey(b));
  return closed[0];
}

// Return the earliest closed deal's short property label, or null if none.
// `properties` need hold only that deal's property; the caller reads it by id.
function deriveFirstClosePrefix(
  deals: FirstCloseDealLike[],
  properties: FirstClosePropertyLike[],
): string | null {
  const first = firstClosedDeal(deals);
  if (!first) return null;
  if (!first.propertyId) return null;

  const prop = properties.find((p) => p.id === first.propertyId);
  const label = shortAddressLabel(prop?.address ?? null);
  if (!label) return null;
  return `Since the ${label} deal — `;
}

export function composeBrief(persona: Persona | undefined, inputs: BriefInputs): string {
  const {
    paxQueueItems,
    topCounter,
    openAlerts,
    lateNotes,
    postedLast24h,
    noteIncomeDue30,
    leadsUncontacted14d,
    openDealsValue,
    firstClosePrefix,
    openNotes,
    acquired,
  } = inputs;
  const money = (n: number) =>
    `$${Math.round(n).toLocaleString("en-US")}`;
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  // The topCounter, when present, is inlined as the headline.
  const counterInline = topCounter ? ` — ${topCounter}` : "";
  const prefix = firstClosePrefix ?? "";

  // Every clause states a count by what it IS. No persona gets a number
  // relabeled as something it does not measure; a persona whose own data
  // (e.g. rent) this route does not read gets the shared queue sentence.
  const queue = `Pax has ${plural(paxQueueItems, "item")} in your queue${counterInline}.`;
  const boughtLate = acquired && acquired.lateCount > 0
    ? `${plural(acquired.lateCount, "note")} you bought ${acquired.lateCount === 1 ? "is" : "are"} past due.`
    : null;
  const isNotePersona = persona === "note_investor" || persona === "note_originator" || persona === "note_servicer";
  const body = (() => {
  // Two note books, each under its own name: "0 notes late" is untrue of an
  // investor whose notes are all bought ones.
  if (isNotePersona && acquired && acquired.activeNotes > 0) {
    const posted = persona === "note_servicer" ? ` ${plural(postedLast24h, "payment")} posted in the last 24 hours,` : "";
    const own = (openNotes ?? 0) > 0
      ? ` Notes you originated: ${lateNotes} late or delinquent,${posted} ${money(noteIncomeDue30)} scheduled over the next 30 days.`
      : "";
    // A note with no due date is neither late nor current, so it is named.
    const undated = acquired.undeterminableCount > 0 ? `, ${acquired.undeterminableCount} with no due date to judge by` : "";
    return `Notes you bought: ${acquired.lateCount} past due${undated}${counterInline}, ${money(acquired.pendingPayments30)} scheduled over the next 30 days.${own}`;
  }
  switch (persona) {
    case "note_investor":
    case "note_originator":
      return `${plural(lateNotes, "note")} late or delinquent${counterInline} — ${money(noteIncomeDue30)} in note payments scheduled over the next 30 days.`;
    case "note_servicer":
      return `${plural(lateNotes, "note")} late or delinquent${counterInline} — ${plural(postedLast24h, "payment")} posted in the last 24 hours, ${money(noteIncomeDue30)} scheduled over the next 30 days.`;
    case "land_investor":
    case "subdivider":
    case "tax_delinquent":
      return `${queue} ${plural(leadsUncontacted14d, "lead")} not contacted in 14+ days.`;
    case "fix_flipper":
      return `${money(openDealsValue)} in open deals${counterInline}. Pax has ${plural(paxQueueItems, "item")} in your queue.`;
    case "wholesaler":
    case "landlord":
      return `${queue} ${plural(openAlerts, "open alert")}.`;
    default:
      if (paxQueueItems + openAlerts + lateNotes === 0 && !boughtLate) {
        return "Quiet morning — nothing urgent from Pax. Good time to plan the next move.";
      }
      return `${queue} ${plural(openAlerts, "open alert")}.`;
  }
  })();

  return `${prefix}${body}${boughtLate && !isNotePersona ? ` ${boughtLate}` : ""}`;
}

// ── Pax-composed brief (Karpathy + Chesky upgrade) ──────────────────────────
// Feature-flagged. When PAX_COMPOSED_BRIEF is "1"/"true", routes the brief
// through Pax via aiRouter (MODEL_SIMPLE / deepseek by default — cheap).
// Falls back to the static template on quota exceeded, network/parse error,
// empty response, or when the flag is off. Never throws to the caller.
//
// Cost envelope at deepseek pricing: ~$0.001–0.003 per generation, capped
// by the per-org daily AI quota the aiRouter already enforces.
// Caching: aiRouter's content-hash cache catches re-renders when inputs
// haven't moved, so the typical Today re-fetch is free.
const PAX_COMPOSED_BRIEF_ENABLED = (() => {
  const v = process.env.PAX_COMPOSED_BRIEF;
  return v === "1" || v === "true";
})();

const PERSONA_LABELS: Record<string, string> = {
  wholesaler: "a land wholesaler",
  note_investor: "a note investor",
  note_originator: "a note originator",
  note_servicer: "a note servicer",
  land_investor: "a land flipper",
  fix_flipper: "a fix-and-flip investor",
  landlord: "a buy-and-hold landlord",
  subdivider: "a parcel subdivider",
  tax_delinquent: "a tax-delinquent auction buyer",
};

async function composeBriefWithPax(
  persona: Persona | undefined,
  inputs: BriefInputs,
  orgId: number,
): Promise<string | null> {
  if (!PAX_COMPOSED_BRIEF_ENABLED) return null;

  const personaLabel = (persona && PERSONA_LABELS[persona]) ?? "a Land Investor";
  const prefix = inputs.firstClosePrefix ?? "";

  const system =
    `You are Pax, the RangeMeridian assistant. Write a single-sentence morning brief for ${personaLabel}. ` +
    `Use only the numbers given — do not invent. Each number means exactly what its key says: never describe ` +
    `it as replies, overnight activity, saves, rent, or money already received. ` +
    `Calm, specific, no exclamation marks, no emoji, no greeting. ` +
    `Max 25 words. Tone: warm but exacting. ` +
    (prefix
      ? `Your sentence MUST start with this exact prefix verbatim: "${prefix}".`
      : `No prefix — start with the most material number.`);

  const user = JSON.stringify({
    paxQueueItems: inputs.paxQueueItems,
    topCounter: inputs.topCounter,
    openAlerts: inputs.openAlerts,
    lateOrDelinquentSellerFinanceNotes: inputs.lateNotes,
    notePaymentsScheduledNext30DaysUsd: inputs.noteIncomeDue30,
    ...(inputs.acquired && inputs.acquired.activeNotes > 0
      ? { lateNotesYouBought: inputs.acquired.lateCount, paymentsScheduledNext30DaysOnNotesYouBoughtUsd: inputs.acquired.pendingPayments30 }
      : {}),
    leadsNotContactedIn14Days: inputs.leadsUncontacted14d,
    openDealsValueUsd: inputs.openDealsValue,
  });

  try {
    const response = await routeAITask(
      {
        taskType: "morning_brief",
        complexity: TaskComplexity.SIMPLE,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        maxTokens: 80,
        temperature: 0.3,
      },
      { orgId },
    );
    const raw = (response?.content ?? "").trim();
    if (!raw) return null;
    // Hard cap — strip anything after the first newline; Pax sometimes adds
    // explanatory follow-on lines we don't want surfaced on Today.
    const firstLine = raw.split("\n")[0].trim();
    return firstLine || null;
  } catch (err) {
    logger.warn("Today: Pax brief composition failed — falling back to template", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ── Shared queue builder (single source of truth) ───────────────────────────
// Both GET /api/today and POST /api/today/queue/clear MUST surface exactly the
// same set of active decision items, so the gather → merge → rank → subtract-
// resolved pipeline lives here once. GET uses both the resulting `items` (the
// queue it renders) and the `gathered` raw pieces (for the cash strip + brief),
// so calling this builder costs no extra round-trips. /queue/clear calls it to
// learn precisely which item ids to permanently dismiss — clearing exactly what
// the operator sees, regardless of client pagination.
interface BuiltQueue {
  /** Active decision items, ranked, with resolved/snoozed rows already subtracted. */
  items: DecisionItem[];
  /** Raw gather outputs the GET payload reuses for cash/brief (no re-fetch). */
  gathered: {
    paxPriorities: DecisionItem[];
    tasks: Awaited<ReturnType<typeof storage.getTasks>>;
    activeAlerts: Awaited<ReturnType<typeof getActiveAlerts>>;
    leadFigures: TodayLeadFigures;
    allDeals: Awaited<ReturnType<typeof storage.getDeals>>;
    staleListings: Property[];
    hasAnyProperty: boolean;
    allNotes: Awaited<ReturnType<typeof storage.getNotes>>;
    /** The notes the org bought; null when that book could not be read. */
    acquiredRows: AcquiredTodayNote[] | null;
    taskItems: DecisionItem[];
    alertItems: DecisionItem[];
  };
}

/**
 * H-DEF-4 — an acquired note's delinquency raises a Today item, as the
 * serviced book's lateness does. Pure builder (rows in, items out) so the
 * walk's exact shape is unit-testable: the delinquency is derived LIVE
 * from nextPaymentDate (never the stored days_delinquent column —
 * H-DEF-3), the item names the ACQUIRED book in its title, and a note
 * whose due date cannot be determined raises nothing ("unknown is not
 * late"). Capped at 3, worst first, mirroring the ai-queue's caps.
 */
export function buildAcquiredDelinquencyQueueItems(
  rows: AcquiredBookNote[],
  now: Date,
): DecisionItem[] {
  return delinquentAcquiredNotes(rows, now)
    .slice(0, 3)
    .map(({ note, daysDelinquent }) => ({
      // The due date that was missed: paying it and missing a later one is a
      // new row.
      id: eventId(`acquired-note-delinquent-${note.id}`, note.nextPaymentDate),
      source: "portfolio-alert" as const,
      priority: (daysDelinquent > 30 ? "high" : "medium") as "high" | "medium",
      title: `Acquired note ${note.noteNumber} is ${daysDelinquent} day${daysDelinquent === 1 ? "" : "s"} past due`,
      description: `${note.payerName} · $${(Number(note.currentBalanceCents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} balance · acquired book`,
      actionLabel: "View notes",
      actionUrl: "/notes",
      rank: 210 + (daysDelinquent > 30 ? 0 : 1),
      // A real due date already passed: missed dollars, honestly claimed.
      urgency: "money" as QueueUrgency,
    }));
}

/** For the person reading: the queue names and counts only leads they may see. */
async function buildActiveQueue(orgId: number, now: Date, viewer: LeadViewer): Promise<BuiltQueue> {
  const leadScope = viewer.scope;
  const [
    paxPriorities,
    tasks,
    allAlerts,
    paxNoticed,
    paxSuggests,
    leadFigures,
    allDeals,
    staleListings,
    hasAnyProperty,
    allNotes,
  ] = await Promise.all([
    gatherPaxPriorities(orgId, now, leadScope),
    storage.getTasks(orgId).then((all) => tasksVisibleTo(orgId, viewer, all)),
    getActiveAlerts(orgId, viewer),
    gatherPaxNoticed(orgId, now, viewer),
    gatherPaxSuggests(orgId, now, viewer),
    // Lead figures are SQL over the whole lead book (DEFECT-0171): the capped
    // list dropped the OLDEST leads, which are the ones waiting longest.
    todayLeadFigures(orgId, now, leadScope),
    // Money figures (the cash strip, late notes, open-deal value) read the
    // WHOLE book (DEFECT-0170): the capped lists drop the OLDEST rows first —
    // exactly the late notes and stuck deals.
    readAllDeals(orgId),
    // Properties are read for what Today shows, over the whole book
    // (DEFECT-0171): the two stalest listings and whether any property exists.
    staleListedProperties(orgId, 2),
    orgHasLiveProperty(orgId),
    readAllNotes(orgId),
  ]);
  const activeAlerts = alertsForToday(allAlerts);

  // Today's tasks → ai-queue rows (mirrors today.tsx todayActions block).
  const today = await orgToday(orgId, now);
  // Only open work: the same two statuses the Tasks page counts as due.
  const dueTasks = tasks.filter((t) => {
    if (t.status !== "pending" && t.status !== "in_progress") return false;
    if (!t.dueDate) return false;
    return taskDueState(new Date(t.dueDate), today) !== "later";
  });
  const taskItems: DecisionItem[] = (await withDeletedRecords(orgId, dueTasks))
    .map((t) => {
      const overdue = t.dueDate ? taskDueState(new Date(t.dueDate), today) === "overdue" : false;
      return {
        id: eventId(`task-${t.id}`, t.dueDate),
        source: "ai-queue" as const,
        priority: t.priority === "urgent" || t.priority === "high" ? "high" : t.priority === "low" ? "low" : "medium",
        title: t.title,
        description: [
          t.dueDate ? `${overdue ? "Overdue · " : ""}Due ${taskDueLabel(new Date(t.dueDate))}` : (t.description ?? ""),
          ...(t.recordDeleted ? [`The ${t.entityType} was deleted`] : []),
        ].join(" · "),
        actionLabel: "Open task",
        actionUrl: `/tasks?task=${t.id}`,
        rank: 100 + (overdue ? 0 : 10) + (taskRank[t.priority] ?? taskRank.medium),
        // The only class that can honestly claim "overdue": a real dueDate
        // already in the past. Due-today tasks are time-sensitive.
        urgency: (overdue ? "overdue" : "time") as QueueUrgency,
      };
    });

  // Portfolio alerts → portfolio-alert rows.
  const alertItems: DecisionItem[] = activeAlerts.map((a) => {
    const sev: "high" | "medium" | "low" =
      a.severity === "critical" ? "high" : a.severity === "warning" ? "medium" : "low";
    return {
      // One alert gathers every note past maturity; `latest` moves when
      // another joins them (portfolioHealth.ts).
      id: eventId(`alert-${a.id}`, typeof a.metadata?.latest === "string" ? a.metadata.latest : null),
      source: "portfolio-alert" as const,
      priority: sev,
      title: a.title,
      // The redemption alerts keep their dedupe key in `message` and the
      // sentence for the customer in `metadata.summary`.
      description: typeof a.metadata?.summary === "string" ? a.metadata.summary : a.message,
      actionLabel: alertLinkLabelByType[a.type] ?? "View",
      actionUrl: alertHrefByType[a.type] ?? "/",
      rank: 200 + priorityRank[sev],
      // Overdue notes are missed dollars; critical alerts ride a real
      // degradation signal; the rest are routine watch items.
      urgency: (a.type === "note_overdue"
        ? "money"
        : sev === "high"
          ? "time"
          : "routine") as QueueUrgency,
      ...(STANDING_ALERT_TYPES.has(a.type) ? { standing: true as const } : {}),
    };
  });

  const aiQueue = await gatherAiQueue(orgId, now, leadFigures.staleFollowUps, allDeals, staleListings);

  // H-DEF-4: acquired-book delinquency items. A failed read degrades to
  // no items rather than breaking Today (the queue-state subtract below
  // follows the same honest-degradation pattern).
  let acquiredItems: DecisionItem[] = [];
  let acquiredRows: AcquiredTodayNote[] | null = null;
  try {
    acquiredRows = await db
      .select({
        id: acquiredNotesTable.id,
        noteNumber: acquiredNotesTable.noteNumber,
        payerName: acquiredNotesTable.payerName,
        status: acquiredNotesTable.status,
        originalPrincipalCents: acquiredNotesTable.originalPrincipalCents,
        currentBalanceCents: acquiredNotesTable.currentBalanceCents,
        paymentAmountCents: acquiredNotesTable.paymentAmountCents,
        interestRateBps: acquiredNotesTable.interestRateBps,
        nextPaymentDate: acquiredNotesTable.nextPaymentDate,
        maturityDate: acquiredNotesTable.maturityDate,
        paymentEscrowCents: acquiredNotesTable.paymentEscrowCents,
      })
      .from(acquiredNotesTable)
      .where(eq(acquiredNotesTable.organizationId, orgId));
    acquiredItems = buildAcquiredDelinquencyQueueItems(acquiredRows, await lenderCalendarDay(orgId));
  } catch (e) {
    logger.warn("Today: acquired-book delinquency gather failed — queue without it", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  // One ranking function (Tier 3C): overdue → money-touching →
  // time-sensitive → routine; see compareQueueItems for the full contract.
  const mergedQueue: DecisionItem[] = [
    ...paxPriorities,
    ...(await accountItems(orgId)),
    ...taskItems,
    ...alertItems,
    ...acquiredItems,
    ...paxNoticed,
    ...paxSuggests,
    ...aiQueue,
  ].sort(compareQueueItems);

  // ── Subtract inline-resolved items (Maren CPO #2) ──────────────────────
  // The queue is derived, so we hide anything the operator has already
  // resolved in place: "done"/"dismissed" hide permanently; "snoozed" hides
  // until snoozed_until passes (then the row re-surfaces naturally). We only
  // look up state for ids actually present this request — keeps the read
  // bounded to the live queue, and a single per-tenant index probe.
  const presentIds = mergedQueue.map((q) => q.id);
  let resolvedById = new Map<string, { status: string; snoozedUntil: Date | null }>();
  if (presentIds.length > 0) {
    try {
      const rows = await db
        .select({
          itemId: todayQueueState.itemId,
          status: todayQueueState.status,
          snoozedUntil: todayQueueState.snoozedUntil,
          updatedAt: todayQueueState.updatedAt,
        })
        .from(todayQueueState)
        .where(and(
          eq(todayQueueState.organizationId, orgId),
          inArray(todayQueueState.itemId, presentIds),
        ));
      resolvedById = new Map(rows.map((r) => [r.itemId, { status: r.status, snoozedUntil: r.snoozedUntil, updatedAt: r.updatedAt }]));
    } catch (e) {
      // Non-fatal: if the resolution ledger read fails we show the full queue
      // rather than break Today. Honest degradation.
      logger.warn("Today: queue-state subtract failed — showing full queue", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const items: DecisionItem[] = mergedQueue
    .filter((item) => !isQueueItemHidden(resolvedById.get(item.id), now, item.standing))
    .map((item) => ({ ...item, inlineAction: deriveInlineAction(item) }));

  return {
    items,
    gathered: {
      paxPriorities,
      tasks,
      activeAlerts,
      leadFigures,
      allDeals,
      staleListings,
      hasAnyProperty,
      allNotes,
      acquiredRows,
      taskItems,
      alertItems,
    },
  };
}

// todayGuard lives HERE, on the consolidated read only — see the mount in
// routes.ts for why it is not on the whole /api/today prefix.
router.get("/", todayGuard, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = getOrganization(req);
    const orgId = org.id;
    const now = clock.now();

    // Refresh portfolio alerts the same way /api/alerts/active does.
    await runPortfolioHealthJob(orgId).catch((e) =>
      logger.warn("Today: portfolio health refresh failed", { error: e instanceof Error ? e.message : String(e) }),
    );

    // Single source of truth: the shared builder gathers, merges, ranks, and
    // subtracts resolved/snoozed rows. We reuse its raw gather outputs for the
    // cash strip + brief below, so this costs no extra round-trips.
    const viewer = await leadViewerForRequest(req);
    const { items: queue, gathered } = await buildActiveQueue(orgId, now, viewer);
    const {
      paxPriorities,
      leadFigures,
      allDeals,
      hasAnyProperty,
      allNotes,
      acquiredRows,
      alertItems,
    } = gathered;

    // ── Finishability (Tier 3C): "N of M cleared" ──────────────────────────
    // clearedToday counts REAL completions: today_queue_state rows the
    // operator marked "done" since the start of THEIR local day (tz param).
    // Persisted + org-scoped, so it survives reload and follows the org, not
    // the device. Dismissals/snoozes shrink the queue but are not completions.
    const tzOffsetMin = Number(req.query.tz);
    const startOfDay = startOfUserDay(now, Number.isFinite(tzOffsetMin) ? tzOffsetMin : undefined);
    let clearedToday = 0;
    try {
      const rows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(todayQueueState)
        .where(and(
          eq(todayQueueState.organizationId, orgId),
          eq(todayQueueState.status, "done"),
          gte(todayQueueState.updatedAt, startOfDay),
        ));
      clearedToday = Number(rows[0]?.count) || 0;
    } catch (e) {
      logger.warn("Today: clearedToday derivation failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    const progress = { cleared: clearedToday, total: clearedToday + queue.length };

    // ── Receipts (Tier 3C): completed events since the user's last visit ──
    // Sources are real rows only: pax_sends (witnessed sends through the
    // approval kernel), completed payments, and successful scheduled-task
    // runs. Window clamped to [now-7d, now-12h] so a quick reload doesn't
    // erase the overnight story.
    const sinceMs = Number(req.query.since);
    const receiptsSince = clampReceiptsSince(Number.isFinite(sinceMs) ? sinceMs : undefined, now);
    let receipts: ReceiptItem[] = [];
    try {
      // Aggregated in SQL: exact counts, the exact dollar total and the true
      // latest timestamp over the whole window (DEFECT-0152).
      const [sendGroups, [paymentAgg], [runAgg]] = await Promise.all([
        db
          .select({ channel: paxSends.channel, count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${paxSends.sentAt})` })
          .from(paxSends)
          .where(and(
            eq(paxSends.organizationId, orgId),
            gte(paxSends.sentAt, receiptsSince),
          ))
          .groupBy(paxSends.channel),
        db
          .select({
            count: sql<number>`count(*)::int`,
            total: sql<string>`coalesce(sum(${paymentsTable.amount}), 0)`,
            latestAt: sql<Date | null>`max(${paymentsTable.processedAt})`,
          })
          .from(paymentsTable)
          .where(and(
            eq(paymentsTable.organizationId, orgId),
            countedPayment(),
            gte(paymentsTable.processedAt, receiptsSince),
            // A receipt is money that arrived; the sample book's is not.
            realPayment(),
          )),
        db
          // FQ-3 PR 2: canonical run history — the join restricts receipts
          // to pax_prompt tasks (the retired Pax runs table held only
          // those; canonical runs cover every task type).
          .select({ count: sql<number>`count(*)::int`, latestAt: sql<Date | null>`max(${scheduledTaskRuns.runAt})` })
          .from(scheduledTaskRuns)
          .innerJoin(scheduledTasks, eq(scheduledTaskRuns.taskId, scheduledTasks.id))
          .where(and(
            eq(scheduledTaskRuns.organizationId, orgId),
            eq(scheduledTaskRuns.status, "success"),
            gte(scheduledTaskRuns.runAt, receiptsSince),
            eq(scheduledTasks.type, "pax_prompt"),
          )),
      ]);
      receipts = deriveReceipts({
        sends: [],
        payments: [],
        totals: {
          sendsByChannel: sendGroups.map((g) => ({ channel: g.channel, count: Number(g.count), latestAt: g.latestAt })),
          payments: { count: Number(paymentAgg?.count ?? 0), total: Number(paymentAgg?.total ?? 0), latestAt: paymentAgg?.latestAt ?? null },
          taskRuns: { count: Number(runAgg?.count ?? 0), latestAt: runAgg?.latestAt ?? null },
        },
      });
    } catch (e) {
      // Non-fatal: no receipts is an honest state; never break Today for it.
      logger.warn("Today: receipts derivation failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // ── Cash strip aggregates (mirrors today.tsx cashAggregates/pipeline) ──
    // Money counts the real book only (DEFECT-0229): a demo workspace's
    // sample deals and notes stay on the task cards, never in the dollars.
    //
    // When the sample parcels cannot be read, the real book cannot be told
    // from the demo, so every money figure and every line built on it is
    // WITHHELD (null), not computed: an empty sample set would count the
    // fixtures as money, and a zero would be a number nobody measured
    // (DEFECT-0276 (8): this read used to throw Today into a 500).
    let sampleParcels: Set<number> | null = null;
    try {
      sampleParcels = await samplePropertyIds(orgId);
    } catch (e) {
      logger.warn("Today: sample parcels could not be read — money withheld", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    const bookKnown = sampleParcels !== null;
    const isReal = (x: { propertyId?: number | null }) =>
      sampleParcels !== null && !onSampleParcel(x, sampleParcels);
    const realDeals = allDeals.filter(isReal);
    const realNotes = allNotes.filter(isReal);
    // The agreed price, else the offer: the Deals header and card's own rule.
    const openDeals = openDealsValue(realDeals);
    const pipelineValue = openDeals.cents / 100;

    // Founder ruling 2026-12-20, item 5: the ONE note rule (`classifyNote`).
    // The cash panel's notes are the open ones (stored "active" or
    // "delinquent"), and its late count is Finance's: stored "delinquent" OR a
    // calendar day or more past due. It used to count stored status alone, so
    // a note 40 days past due with status "active" was not late on Today.
    // Both books, late and coming due, are measured from the lender's own
    // calendar day: against the clock, a payment due today was already past.
    const today = await lenderCalendarDay(orgId);
    const activeNotes = openNotes(realNotes, today);
    const lateCount = summarizeNoteBook(realNotes, today).lateCount;
    // Every payment due in the window, not one per note (`paymentsDueWithinCents`).
    const dueWithin = (days: number) =>
      activeNotes.reduce((sum, n) => sum + paymentsDueWithinCents({
        nextPaymentDate: n.nextPaymentDate,
        maturityDate: n.maturityDate,
        today,
        days,
        centsFor: (count) => installmentsDueCents(n, count),
      }), 0) / 100;

    const projected30 = dueWithin(30);
    const projected90 = dueWithin(90);
    // The notes they bought are a second book, reported beside this one and
    // never added in. null: that book could not be read.
    const acquired = acquiredRows ? acquiredBookToday(acquiredRows, today) : null;

    // ── Honest 90-day histories for KPI sparklines ─────────────────────────
    // We bucket by ~7-day windows over the last 90 days (≈ 13 buckets).
    // For history we can derive from existing tables without snapshots:
    //   • cashHistory          ← sum of completed payments per week
    //   • openDealsValueHistory ← cumulative active-deal value as of each bucket
    //                              (deals created on/before bucket, not yet closed)
    // For the other two we don't have a snapshot table, so we honestly return
    // []. The client falls through to "no sparkline" rather than fake data.
    const SPARK_BUCKETS = 13;
    const BUCKET_DAYS = 7;
    const bucketStart = (i: number) =>
      new Date(now.getTime() - (SPARK_BUCKETS - i) * BUCKET_DAYS * DAY_MS);
    const bucketEnd = (i: number) =>
      new Date(now.getTime() - (SPARK_BUCKETS - 1 - i) * BUCKET_DAYS * DAY_MS);

    let cashHistory: number[] = [];
    // Completed payment rows whose processed/payment timestamp is within the
    // last 24h — the brief's "{n} posted" (a real count, never a claim).
    let postedOvernight = 0;
    // The brief must not read a failed query as "0 payments posted".
    let paymentsReadFailed = false;
    try {
      const since = bucketStart(0);
      const rows = await db
        .select({
          processedAt: paymentsTable.processedAt,
          paymentDate: paymentsTable.paymentDate,
          amount: paymentsTable.amount,
        })
        .from(paymentsTable)
        .where(
          and(
            eq(paymentsTable.organizationId, orgId),
            countedPayment(),
            gte(paymentsTable.paymentDate, since),
            realPayment(),
          ),
        );
      const buckets = new Array<number>(SPARK_BUCKETS).fill(0);
      for (const r of rows) {
        const ts = r.processedAt ?? r.paymentDate;
        if (!ts) continue;
        const d = new Date(ts).getTime();
        if (d >= now.getTime() - DAY_MS && d <= now.getTime()) postedOvernight++;
        const idx = Math.floor((d - since.getTime()) / (BUCKET_DAYS * DAY_MS));
        if (idx < 0 || idx >= SPARK_BUCKETS) continue;
        buckets[idx] += parseFloat(String(r.amount ?? "0") || "0");
      }
      cashHistory = buckets;
    } catch (e) {
      logger.warn("Today: cashHistory derivation failed", {
        error: e instanceof Error ? e.message : String(e),
      });
      cashHistory = [];
      paymentsReadFailed = true;
    }

    const openDealsValueHistory: number[] = (() => {
      try {
        return Array.from({ length: SPARK_BUCKETS }, (_, i) => {
          const end = bucketEnd(i);
          return realDeals.reduce((sum, d) => {
            const created = d.createdAt ? new Date(d.createdAt) : null;
            if (!created || created > end) return sum;
            // Treat the deal as "active as of bucket end" if it wasn't already
            // closed/cancelled by then. We don't have a status-history table,
            // so we use updatedAt as a proxy: if updatedAt <= bucket end and
            // it's now closed/cancelled, exclude. Otherwise include.
            const terminal = !(ACTIVE_DEAL_STATUSES as readonly string[]).includes(d.status);
            if (terminal) {
              const updated = d.updatedAt ? new Date(d.updatedAt) : null;
              if (updated && updated <= end) return sum;
            }
            return sum + (dealValueCents(d) ?? 0);
          }, 0) / 100;
        });
      } catch {
        return [];
      }
    })();

    // pendingDecisionCount feeds the hero badge (mirrors today.tsx).
    const stalledLeads = leadFigures.stalledLeads;
    const waitingCounters = allDeals.filter((d) => {
      if (d.status !== "offer_sent") return false;
      if (!d.offerDate) return false;
      return new Date(d.offerDate) < daysAgo(7, now);
    }).length;
    const stuckDeals = allDeals.filter((d) => {
      if (["closed", "cancelled", "offer_sent"].includes(d.status)) return false;
      if (!d.updatedAt) return false;
      return new Date(d.updatedAt) < daysAgo(14, now);
    }).length;
    const pendingDecisionCount = stalledLeads + waitingCounters + stuckDeals;

    // Notes, tax certificates and leases are a book too: their owner may have
    // no lead, property or deal, and is not a new customer.
    const hasAnyData = leadFigures.hasAnyLead || hasAnyProperty || allDeals.length > 0 ||
      allNotes.length > 0 || (await orgHoldsNotesCertificatesOrLeases(orgId));

    // ── MorningBrief: persona-typed one-liner above the queue ──────────────
    // Inputs come from the same gather we just did — no extra round-trips.
    const paxQueueItems = queue.filter((q) => q.source.startsWith("pax-")).length;
    const openAlerts = alertItems.length;
    const topCounter =
      paxPriorities.length > 0 ? paxPriorities[0].title : null;
    // The brief's "since your first close" is about the customer's book, not
    // a sample parcel's deal.
    const firstClose = firstClosedDeal(realDeals);
    const firstCloseProperty = firstClose?.propertyId ? await livePropertyById(orgId, firstClose.propertyId) : undefined;
    const firstClosePrefix = deriveFirstClosePrefix(realDeals, firstCloseProperty ? [firstCloseProperty] : []);
    const persona = req.user?.persona as Persona | undefined;
    // A landlord's own money is rent. undefined: it could not be read.
    const rent = persona !== "landlord"
      ? null
      : await rentSnapshot(orgId, await orgTodayIso(orgId, now)).catch((e) => {
          logger.warn("Today: rent could not be read", { error: e instanceof Error ? e.message : String(e) });
          return undefined;
        });
    const briefInputs: BriefInputs = {
      paxQueueItems,
      topCounter,
      openAlerts,
      lateNotes: lateCount,
      postedLast24h: postedOvernight,
      noteIncomeDue30: projected30,
      leadsUncontacted14d: stalledLeads,
      firstClosePrefix,
      openDealsValue: pipelineValue,
      openNotes: activeNotes.length,
      acquired: acquired ?? undefined,
    };
    // Try Pax-composed first (feature-flagged); fall back to the static template.
    // composeBriefWithPax returns null when the flag is off, on error, or on
    // empty response — never throws, so the route is unconditionally safe.
    // The headline quotes money and the real book; without the book it is
    // not written at all (the client renders no headline for null). Nor is it
    // when the bought notes could not be read: "0 late" would be a guess.
    const canWriteHeadline = hasAnyData && bookKnown && acquired !== null;
    const composed = canWriteHeadline
      ? await composeBriefWithPax(persona, briefInputs, orgId)
      : null;
    const brief: string | null = canWriteHeadline
      ? (composed ?? composeBrief(persona, briefInputs))
      : null;

    // ── Sectioned brief (E2 slice 1 leg 2) — what changed / what needs you /
    // what Pax prepared. Deterministic counts from the gather above plus the
    // kernel's live asks; renders the same when the AI provider is down. The
    // headline above stays the one line it always was.
    const briefCard = !bookKnown ? null : await buildBriefCard({
      orgId,
      viewer,
      now,
      tzOffsetMin: parseTzOffset(req.query.tz),
      hasAnyData,
      headline: brief,
      leadsUncontacted14d: leadFigures.realUncontacted14d,
      leadsCreated24h: leadFigures.realCreated24h,
      realDeals,
      activeNotes,
      lateNotes: lateCount,
      acquired,
      paymentsPosted24h: postedOvernight,
      paymentsReadFailed,
      openAlerts,
    });

    res.json({
      queue,
      brief,
      briefCard,
      progress,
      receipts,
      // null when the real book could not be told from the sample one; the
      // client says the figures are unavailable rather than drawing zeros.
      cashUnavailable: !bookKnown,
      cash: !bookKnown ? null : {
        // Note payments due in the next 90 days, on the notes they originated.
        // The field keeps its old name; it was never cash on hand.
        cashOnHand: projected90,
        openDealsValue: pipelineValue,
        openDealsCount: openDeals.count,
        /** Of those, the ones both sides have agreed: accepted or in escrow. */
        agreedDealsCount: realDeals.filter((d) => d.status === "accepted" || d.status === "in_escrow").length,
        rent,
        rentUnavailable: rent === undefined,
        /** Open notes they originated; a book with none has nothing "current". */
        openNotesCount: activeNotes.length,
        pendingPayments30: projected30,
        lateCount,
        acquired,
        // 90-day weekly history. Empty arrays where we can't derive honestly
        // (no snapshot table for pending-payments / late-count over time).
        cashHistory,
        openDealsValueHistory,
        pendingPayments30History: [] as number[],
        lateCountHistory: [] as number[],
      },
      // Activity intentionally not merged (see file header) — kept for shape parity.
      activity: [],
      meta: {
        pendingDecisionCount,
        hasAnyData,
        generatedAt: now.toISOString(),
      },
    });
  } catch (error) {
    logger.error("Today consolidated endpoint error", error instanceof Error ? error : undefined);
    Errors.internal(res, error);
  }
});

// ── The sectioned morning brief (E2 slice 1 leg 2) ─────────────────────────
// The card GET /api/today returns, and the archive behind it. Sections come
// from morningBriefSections.composeBriefSections (pure); this helper only
// gathers the two counts the queue gather did not already hold (asks per tool,
// deals touched / leads created in 24h are derived from rows already loaded)
// and keeps one archive row per org per local day.


interface BriefCardPayload {
  /** Archive row id; null when nothing was archived (no data, or no viewer zone). */
  id: number | null;
  /** The viewer's local day; null when the request carried no zone. */
  date: string | null;
  headline: string | null;
  sections: BriefSections;
  dismissed: boolean;
  /** Whether this person may open past briefs. They hold the whole organization's figures. */
  archive: boolean;
}

async function buildBriefCard(params: {
  orgId: number;
  viewer: LeadViewer;
  now: Date;
  /** parseTzOffset(req.query.tz): null when the client sent no real offset. */
  tzOffsetMin: number | null;
  hasAnyData: boolean;
  headline: string | null;
  /** Real (non-sample) open leads uncontacted 14+ days — whole book, in SQL. */
  leadsUncontacted14d: number;
  /** Real leads created in the last 24 hours — whole book, in SQL. */
  leadsCreated24h: number;
  realDeals: Array<{ updatedAt?: Date | string | null }>;
  activeNotes: Array<{ nextPaymentDate?: Date | string | null }>;
  lateNotes: number;
  /** null: the bought notes could not be read. */
  acquired: AcquiredBookToday | null;
  paymentsPosted24h: number;
  paymentsReadFailed: boolean;
  openAlerts: number;
}): Promise<BriefCardPayload> {
  const { orgId, now } = params;
  const dayAgo = now.getTime() - DAY_MS;
  const within24h = (ts: Date | string | null | undefined) => {
    if (!ts) return false;
    const t = new Date(ts).getTime();
    return Number.isFinite(t) && t >= dayAgo && t <= now.getTime();
  };
  const notePaymentsDue7d = params.activeNotes.filter((n) => {
    if (!n.nextPaymentDate) return false;
    const diff = (new Date(n.nextPaymentDate).getTime() - now.getTime()) / DAY_MS;
    return diff >= 0 && diff <= 7;
  }).length;

  const unreadable: BriefSectionKey[] = params.paymentsReadFailed ? ["changed"] : [];
  if (!params.acquired) unreadable.push("needsYou");
  let pendingAsksByTool: Record<string, number> = {};
  try {
    pendingAsksByTool = await countPendingActionsByTool(orgId, params.viewer);
  } catch (e) {
    // An unreadable kernel is reported as unreadable — never as "nothing prepared".
    unreadable.push("prepared");
    logger.warn("Today: brief prepared-work read failed", { error: e instanceof Error ? e.message : String(e) });
  }

  // The real book only, on both lead counts: a demo workspace's sample leads
  // are neither "new" nor "not contacted".
  // Counted over the whole lead book in SQL (server/storage/todayLeadFigures.ts),
  // real leads only: a demo workspace's sample leads are neither "new" nor "not contacted".
  const leadsUncontacted14d = params.leadsUncontacted14d;

  const sections = composeBriefSections({
    asOf: now,
    paymentsPosted24h: params.paymentsPosted24h,
    leadsCreated24h: params.leadsCreated24h,
    dealsUpdated24h: params.realDeals.filter((d) => within24h(d.updatedAt)).length,
    lateNotes: params.lateNotes,
    acquiredNotesLate: params.acquired?.lateCount,
    notePaymentsDue7d,
    openAlerts: params.openAlerts,
    leadsUncontacted14d,
    pendingAsksByTool,
    unreadable,
  });

  // No archive row when:
  //   - the org has no data (nothing to dismiss or reopen — the honest empty
  //     sections still go back);
  //   - the request carried no real offset (e.g. CashStrip's shared-cache
  //     fetch): without the viewer's zone there is no "their day" to key a
  //     row by, and a UTC guess files tomorrow's row every US evening;
  //   - the viewer sees only their assigned leads. The day has one row, for the
  //     whole organization, and these sections are counted over theirs.
  const archive = !params.viewer.scope;
  if (!archive || !params.hasAnyData || params.tzOffsetMin === null) {
    const date = params.tzOffsetMin === null ? null : localBriefDate(now, params.tzOffsetMin);
    return { id: null, date, headline: params.headline, sections, dismissed: false, archive };
  }
  const date = localBriefDate(now, params.tzOffsetMin);

  try {
    const [row] = await db
      .insert(paxMorningBriefs)
      .values({
        organizationId: orgId,
        briefDate: date,
        headline: params.headline,
        sections: sections as unknown as Record<string, unknown>,
      })
      .onConflictDoUpdate({
        target: [paxMorningBriefs.organizationId, paxMorningBriefs.briefDate],
        // The day's content follows the live state; a dismissal stays.
        set: {
          headline: params.headline,
          sections: sections as unknown as Record<string, unknown>,
          updatedAt: now,
        },
      })
      .returning({ id: paxMorningBriefs.id, dismissedAt: paxMorningBriefs.dismissedAt });
    return { id: row?.id ?? null, date, headline: params.headline, sections, dismissed: row?.dismissedAt != null, archive };
  } catch (e) {
    // The archive is bookkeeping; never break Today for it.
    logger.warn("Today: brief archive write failed", { error: e instanceof Error ? e.message : String(e) });
    return { id: null, date, headline: params.headline, sections, dismissed: false, archive };
  }
}

// ── PATCH /api/today/queue/:id — inline-resolve a decision item (Maren CPO #2)
// Records the operator's in-place action on a (derived) queue item so the GET
// payload can subtract it. Body: { action: "done" | "snooze" | "dismiss" }.
//   • done / dismiss → hides that event (eventId); a standing prompt rests for
//                      STANDING_REST_DAYS.
//   • snooze         → hide for SNOOZE_DAYS, then the item re-surfaces.
// Upserts on the (organization_id, item_id) unique index so repeated actions on
// the same item just overwrite the prior resolution. The item id is the same
// synthetic string the GET payload emits.
const RESOLVE_ACTIONS = new Set(["done", "snooze", "dismiss"]);

router.patch("/queue/:id", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = getOrganization(req);
    const orgId = org.id;
    const userId = getUserId(req);
    const itemId = String(routeParam(req.params.id) ?? "").trim();
    if (!itemId) {
      return Errors.badRequest(res, "A queue item id is required");
    }

    const action = String((req.body as { action?: unknown })?.action ?? "").trim();
    if (!RESOLVE_ACTIONS.has(action)) {
      return Errors.badRequest(res, "Invalid action — expected one of: done, snooze, dismiss");
    }

    const now = clock.now();
    const { status, snoozedUntil } = resolveActionToState(action as ResolveAction, now);

    await db
      .insert(todayQueueState)
      .values({
        organizationId: orgId,
        itemId,
        status,
        snoozedUntil,
        resolvedBy: userId,
      })
      .onConflictDoUpdate({
        target: [todayQueueState.organizationId, todayQueueState.itemId],
        set: {
          status,
          snoozedUntil,
          resolvedBy: userId,
          updatedAt: now,
        },
      });

    res.json({
      id: itemId,
      status,
      snoozedUntil: snoozedUntil ? snoozedUntil.toISOString() : null,
    });
  } catch (error) {
    logger.error("Today queue resolve error", error instanceof Error ? error : undefined);
    Errors.internal(res, error);
  }
});

// ── POST /api/today/queue/clear — permanently clear the WHOLE active queue ───
// The per-item PATCH above is for one row at a time. This route lets the
// operator wipe the entire surfaced queue in one shot — the escape hatch for a
// queue that has accumulated hundreds of derived items (dev/deploy noise).
//
// It is server-computes-ALL (not client-supplied ids): we call the SAME shared
// buildActiveQueue() that GET /api/today renders from, so we dismiss exactly the
// set the operator sees — independent of client pagination. Every active item
// id is upserted to status="dismissed" (snoozedUntil=null) on the
// (organization_id, item_id) unique index, in ONE batched insert (not N
// queries). Idempotent: re-running on an already-clear queue is a no-op that
// returns { cleared: 0 }. Org-scoped + authed exactly like the PATCH handler.
router.post("/queue/clear", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const orgId = getOrganizationId(req);
    const userId = getUserId(req);
    const now = clock.now();

    const { items } = await buildActiveQueue(orgId, now, await leadViewerForRequest(req));
    if (items.length === 0) {
      // Nothing surfaced — idempotent no-op.
      return res.json({ cleared: 0 });
    }

    // Single batched upsert: one INSERT … VALUES (…),(…),… ON CONFLICT DO
    // UPDATE, mirroring the PATCH handler's upsert shape (status="dismissed",
    // snoozedUntil=null). Dedupe ids defensively so the VALUES list never
    // carries a duplicate (the unique index would otherwise reject the batch).
    const uniqueIds = Array.from(new Set(items.map((it) => it.id)));
    const rows = uniqueIds.map((itemId) => ({
      organizationId: orgId,
      itemId,
      status: "dismissed" as const,
      snoozedUntil: null,
      resolvedBy: userId,
    }));

    await db
      .insert(todayQueueState)
      .values(rows)
      .onConflictDoUpdate({
        target: [todayQueueState.organizationId, todayQueueState.itemId],
        set: {
          status: "dismissed",
          snoozedUntil: null,
          resolvedBy: userId,
          updatedAt: now,
        },
      });

    logger.info("Today: queue permanently cleared", {
      orgId,
      cleared: uniqueIds.length,
    });

    res.json({ cleared: uniqueIds.length });
  } catch (error) {
    logger.error("Today queue clear error", error instanceof Error ? error : undefined);
    Errors.internal(res, error);
  }
});

export default router;
