/**
 * The founder's week — FOUNDER LOAD and OUTCOMES — as one pure projection.
 *
 * Two questions the Letter (/founder) and the 7am briefing email both answer,
 * and must answer identically:
 *
 *   1. FOUNDER LOAD — how much of the founder's attention did the business
 *      need in the last 7 days, and per active paying customer? The unit is a
 *      "founder touch": one recorded item that reached the founder and was not
 *      absorbed by the machine. It is a COUNT, never a minutes estimate — no
 *      store records how long the founder spent on anything, so time spent is
 *      reported as not measured (`timeSpent: "not_measured"`).
 *
 *   2. OUTCOMES — what the business actually achieved in the period: new
 *      paying customers, churned customers, the MRR change, and the
 *      customer-side results AcreOS records (deals closed, note payments
 *      received). Activity ("ran N jobs") is not an outcome and never appears
 *      here.
 *
 * WHY ONE MODULE. A rule computed twice drifts (CLAUDE.md, "a canonical
 * function with zero production callers is not canonical"). The server reads
 * the raw rows (server/services/founder/founderWeek.ts gatherFounderWeekFacts)
 * and BOTH consumers — the Letter route and server/services/founderBriefing.ts —
 * call computeFounderWeek(), which is this projection over those rows. The
 * client renders the sentences with founderWeekLines() from this same file, so
 * the Letter and the email say the same words over the same numbers.
 *
 * REFUSE, NEVER FABRICATE. A source whose read failed arrives as `null` and
 * stays `null` — the source is reported "not measured", totals that include an
 * unread source are flagged as a floor ("at least N"), and a per-customer rate
 * with no paying customers is not measured rather than zero or infinity.
 *
 * Pure: no I/O, no clock read (now is an input), browser-safe.
 */
import { tallySubscriptionEvents } from "../billing/subscriptionEventVocabulary";

export const FOUNDER_WEEK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = FOUNDER_WEEK_DAYS * DAY_MS;

/**
 * The MRR snapshot job runs weekly, so the newest snapshot that is at least 6
 * days old is between 6 and 13 days old. The change is reported over the
 * ACTUAL span (the snapshot's date travels with the number), never relabelled
 * as an exact week.
 */
const SNAPSHOT_MIN_AGE_MS = 6 * DAY_MS;
const SNAPSHOT_MAX_AGE_MS = 13 * DAY_MS;

/** How many causes the Letter lists as the engineering queue. */
const FOUNDER_LOAD_TOP_CAUSES = 5;

// ── Inputs: raw rows, exactly as read. `null` = the read failed. ────────────

export type Instant = Date | string | null | undefined;

export type FounderTouchSource = "ask" | "decision" | "send" | "support" | "appeal";

const FOUNDER_TOUCH_SOURCES: readonly FounderTouchSource[] = [
  "ask",
  "decision",
  "send",
  "support",
  "appeal",
] as const;

/** Plain-language name of each store a touch can come from. */
const FOUNDER_TOUCH_SOURCE_LABEL: Record<FounderTouchSource, string> = {
  ask: "questions the agents asked you",
  decision: "decision cards that reached you",
  send: "sends frozen for your tap",
  support: "support tickets handed to a human",
  appeal: "customer appeals of a Pax decision",
};

export interface FounderWeekFacts {
  /** The instant the week ends at (exclusive upper bound is not applied: rows at `nowMs` count). */
  nowMs: number;
  /** solene_founder_asks raised in the window. Every ask is a question put to the founder. */
  asks: Array<{ askedAt: Instant; askingAgentRole: string | null }> | null;
  /** decisions_inbox_items created in the window, with what became of them. */
  decisions: Array<{
    createdAt: Instant;
    itemType: string | null;
    status: string | null;
    resolvedBy: string | null;
    sourceTicketId: number | null;
  }> | null;
  /** autopilot_pending_actions (witnessed sends) created in the window. */
  sends: Array<{ createdAt: Instant; handName: string | null; approvedBy: string | null }> | null;
  /** support_tickets opened in the window that went to the human queue (customer orgs only). */
  supportEscalations: Array<{ ticketId: number; createdAt: Instant; category: string | null }> | null;
  /** pax_decision_appeals filed in the window (customer orgs only). Only the founder reviews these. */
  appeals: Array<{ createdAt: Instant }> | null;
  /**
   * support_tickets RESOLVED in the window (status resolved or closed, by
   * resolvedAt), customer orgs only: the population "handled without you" is
   * drawn from. null = the read failed.
   */
  supportResolved: Array<{
    ticketId: number;
    resolvedAt: Instant;
    resolutionType: string | null;
    resolvedBy: string | null;
  }> | null;
  /**
   * support_escalation decision cards on customer-org tickets: every card
   * created in the window, plus every card (any date) raised for a ticket in
   * `supportResolved`. null = the read failed.
   */
  supportEscalationCards: Array<{
    sourceTicketId: number;
    createdAt: Instant;
    status: string | null;
    resolvedBy: string | null;
  }> | null;

  /** subscription_events in the window (customer orgs only). */
  subscriptionEvents: Array<{
    createdAt: Instant;
    eventType: string;
    fromTier: string | null;
    toTier: string | null;
  }> | null;
  /** The live list-price MRR (runwayModel.liveMrrDetail) — null when unreadable. */
  mrrNow: { cents: number; payingOrgs: number; basis: string } | null;
  /** mrr_snapshots in the lookback window (weekly job). */
  mrrSnapshots: Array<{ capturedAt: Instant; mrrCents: number; payingOrgs: number }> | null;
  /** Real (non-sample) closed deals by closing date (customer orgs only). */
  dealsClosed: Array<{ closedAt: Instant; organizationId: number }> | null;
  /** Completed note payments on real notes by payment date (customer orgs only). */
  notePayments: Array<{ paidAt: Instant; organizationId: number }> | null;
}

// ── Outputs ────────────────────────────────────────────────────────────────

export interface WeekOverWeek {
  thisWeek: number;
  lastWeek: number;
}

export interface FounderLoadCause {
  /** Stable key: `<source>:<subsystem>`. */
  cause: string;
  source: FounderTouchSource;
  /** Plain-language name of the subsystem that pulled the founder in. */
  label: string;
  thisWeek: number;
  lastWeek: number;
}

export interface PerCustomerRate {
  /** Touches per paying customer, two decimals; null = not measured. */
  value: number | null;
  /** The paying-customer count divided by; null = not measured. */
  payingCustomers: number | null;
  /** Why it is not measured, in plain words; null when measured. */
  notMeasuredReason: string | null;
}

/** One week of support outcomes: who handled the tickets. */
export interface SupportHandledWeek {
  /**
   * Tickets Pax resolved in the week with no escalation to the founder on
   * record: not handed to the human queue, no decision card that reached the
   * founder, not resolved by the founder.
   */
  handledWithoutFounder: number;
  /** Distinct tickets that reached the founder in the week. */
  escalatedToFounder: number;
  /**
   * handledWithoutFounder / (handledWithoutFounder + escalatedToFounder), as a
   * whole percent. null when both counts are 0: there is no data yet, which is
   * not 0% and not 100%.
   */
  handledPercent: number | null;
}

export interface SupportHandled {
  thisWeek: SupportHandledWeek;
  lastWeek: SupportHandledWeek;
}

export interface FounderLoad {
  /** Touches summed over the sources that were READ. */
  touches: WeekOverWeek;
  /** Sources whose read failed. Non-empty ⇒ `touches` is a floor, not a total. */
  unmeasuredSources: FounderTouchSource[];
  /** Per source: null = the read failed (not measured). */
  bySource: Record<FounderTouchSource, WeekOverWeek | null>;
  /** Biggest causes this week (then last week), capped at FOUNDER_LOAD_TOP_CAUSES. */
  topCauses: FounderLoadCause[];
  /** Total number of distinct causes seen across both weeks. */
  causeCount: number;
  perPayingCustomer: { thisWeek: PerCustomerRate; lastWeek: PerCustomerRate };
  /**
   * Decision cards that arrived and were resolved by the machine, not the
   * founder (resolvedBy set and not "founder", or status auto_resolved).
   * null = the decisions read failed.
   */
  absorbedByMachine: WeekOverWeek | null;
  /**
   * Support tickets handled without the founder versus escalated to the
   * founder. null = one of its reads failed (not measured).
   */
  supportHandled: SupportHandled | null;
  /** No store records founder time; this field exists so no one invents it. */
  timeSpent: "not_measured";
}

export interface MrrChange {
  /** Change in cents; null = not measured. */
  deltaCents: number | null;
  /** ISO date the change is measured from (the baseline snapshot); null = not measured. */
  fromIso: string | null;
  /** ISO date it is measured to (now, or the later snapshot). */
  toIso: string | null;
}

export interface CustomerSideCount {
  count: WeekOverWeek;
  /** Distinct customers behind the count. Never which ones. */
  customers: WeekOverWeek;
}

export interface FounderWeekOutcomes {
  /** Conversions from a free/no tier to a paid tier (subscription_events `change`). null = not measured. */
  newPayingCustomers: WeekOverWeek | null;
  /** Paying subscriptions that ended (subscription_events `cancel`; trial exits excluded). null = not measured. */
  churnedCustomers: WeekOverWeek | null;
  mrr: {
    /** Live list-price MRR in cents; null = not measured. */
    nowCents: number | null;
    /** Paying customers now (orgs contributing list-price MRR); null = not measured. */
    payingCustomersNow: number | null;
    /** What the MRR figure is (list price for active orgs, billed not collected). */
    basisLabel: string;
    thisWeek: MrrChange;
    lastWeek: MrrChange;
  };
  dealsClosed: CustomerSideCount | null;
  notePaymentsReceived: CustomerSideCount | null;
}

export interface FounderWeekReport {
  generatedAtIso: string;
  windowDays: number;
  load: FounderLoad;
  outcomes: FounderWeekOutcomes;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function toMs(at: Instant): number | null {
  if (at == null) return null;
  const ms = at instanceof Date ? at.getTime() : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}

type Week = "this" | "last" | null;

/** this = (now-7d, now]; last = (now-14d, now-7d]; anything else is outside. */
function weekOf(at: Instant, nowMs: number): Week {
  const ms = toMs(at);
  if (ms == null || ms > nowMs) return null;
  if (ms > nowMs - WEEK_MS) return "this";
  if (ms > nowMs - 2 * WEEK_MS) return "last";
  return null;
}

function zero(): WeekOverWeek {
  return { thisWeek: 0, lastWeek: 0 };
}

function bump(w: WeekOverWeek, week: Week): void {
  if (week === "this") w.thisWeek++;
  else if (week === "last") w.lastWeek++;
}

function humanize(s: string | null | undefined): string {
  const t = (s ?? "").trim();
  return t ? t.replace(/[_-]+/g, " ") : "unspecified";
}

/**
 * A witnessed send released WITHOUT a founder tap: by a witness grant, or by
 * the standing routine-support policy (founder decision 2026-10-09). The
 * approver attribution is the only record of who released it — the same
 * string the audit carries. pendingHandCounters (server/services/autopilot/
 * pendingHands.ts) reads this same predicate, so the Story strip's
 * "released by your grants" and the Letter's founder load cannot disagree.
 */
export function sendReleasedWithoutFounderTap(approvedBy: string | null | undefined): boolean {
  const a = approvedBy ?? "";
  return a.includes("via witness-grant #") || a.startsWith("solene (routine-support policy");
}

/**
 * Decision-card types the FOUNDER starts, not the business: a letter reply's
 * shown-back parse (server/services/solene/letterReply.ts
 * LETTER_REPLY_ITEM_TYPE) is the founder talking, so it is not load.
 */
const FOUNDER_INITIATED_DECISION_TYPES: readonly string[] = ["letter_reply_confirm"];

/** A decision card the machine resolved — it never needed the founder. */
function decisionAbsorbed(d: { status: string | null; resolvedBy: string | null }): boolean {
  if (d.status === "auto_resolved") return true;
  return d.resolvedBy != null && d.resolvedBy !== "" && d.resolvedBy !== "founder";
}

/** Support tickets that went to the human queue (Pax handed them off). */
export const HUMAN_QUEUE_RESOLUTION_TYPES: readonly string[] = ["escalated", "escalated_resolved"];

/**
 * The `resolvedBy` stamp the one ticket-settlement writer puts on a ticket Pax
 * answered (server/services/support/ticketResolutionSettlement.ts). Only a
 * ticket carrying it counts as handled by the machine: a ticket a person, a
 * customer or a witnessed-send hand closed is not claimed as handled without
 * the founder.
 */
const PAX_TICKET_RESOLVER = "pax";

/** A ticket the founder resolved directly (support desk or founder reply routes). */
function resolvedByFounder(by: string | null | undefined): boolean {
  const b = (by ?? "").trim().toLowerCase();
  return b === "founder" || b.startsWith("founder:");
}

/** A support_escalation card that reached the founder: not suppressed, not absorbed by the machine. */
function cardReachedFounder(c: { status: string | null; resolvedBy: string | null }): boolean {
  return c.status !== "suppressed" && !decisionAbsorbed(c);
}

function supportWeek(handled: number, escalated: number): SupportHandledWeek {
  const total = handled + escalated;
  return {
    handledWithoutFounder: handled,
    escalatedToFounder: escalated,
    handledPercent: total > 0 ? Math.round((handled / total) * 100) : null,
  };
}

/**
 * Handled without the founder versus escalated to the founder, per week.
 * Any of the three reads unreadable → null (not measured), never zeros.
 */
function projectSupportHandled(
  resolved: FounderWeekFacts["supportResolved"],
  cards: FounderWeekFacts["supportEscalationCards"],
  humanQueue: FounderWeekFacts["supportEscalations"],
  nowMs: number,
): SupportHandled | null {
  if (resolved == null || cards == null || humanQueue == null) return null;

  // Tickets that reached the founder, by the week they reached them.
  const escalated: Record<"this" | "last", Set<number>> = { this: new Set(), last: new Set() };
  // Every ticket with an escalation on record, whatever the week.
  const everEscalated = new Set<number>();

  for (const t of humanQueue) {
    everEscalated.add(t.ticketId);
    const w = weekOf(t.createdAt, nowMs);
    if (w) escalated[w].add(t.ticketId);
  }
  for (const c of cards) {
    if (!cardReachedFounder(c)) continue;
    everEscalated.add(c.sourceTicketId);
    const w = weekOf(c.createdAt, nowMs);
    if (w) escalated[w].add(c.sourceTicketId);
  }

  const handled: Record<"this" | "last", Set<number>> = { this: new Set(), last: new Set() };
  for (const r of resolved) {
    const w = weekOf(r.resolvedAt, nowMs);
    if (w == null) continue;
    if (resolvedByFounder(r.resolvedBy)) {
      everEscalated.add(r.ticketId);
      escalated[w].add(r.ticketId);
    }
  }
  for (const r of resolved) {
    const w = weekOf(r.resolvedAt, nowMs);
    if (w == null) continue;
    if (r.resolvedBy !== PAX_TICKET_RESOLVER) continue;
    if (r.resolutionType != null && HUMAN_QUEUE_RESOLUTION_TYPES.includes(r.resolutionType)) continue;
    if (everEscalated.has(r.ticketId)) continue;
    handled[w].add(r.ticketId);
  }

  return {
    thisWeek: supportWeek(handled.this.size, escalated.this.size),
    lastWeek: supportWeek(handled.last.size, escalated.last.size),
  };
}

function perCustomer(touches: number, paying: number | null, unreadWhy: string): PerCustomerRate {
  if (paying == null) return { value: null, payingCustomers: null, notMeasuredReason: unreadWhy };
  if (paying <= 0) {
    return { value: null, payingCustomers: 0, notMeasuredReason: "no paying customers to divide by" };
  }
  return { value: Math.round((touches / paying) * 100) / 100, payingCustomers: paying, notMeasuredReason: null };
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** Newest snapshot with capturedAt in [refMs - 13d, refMs - 6d]. */
function baselineSnapshot(
  snaps: Array<{ ms: number; mrrCents: number; payingOrgs: number }>,
  refMs: number,
): { ms: number; mrrCents: number; payingOrgs: number } | null {
  let best: { ms: number; mrrCents: number; payingOrgs: number } | null = null;
  for (const s of snaps) {
    if (s.ms > refMs - SNAPSHOT_MIN_AGE_MS || s.ms < refMs - SNAPSHOT_MAX_AGE_MS) continue;
    if (!best || s.ms > best.ms) best = s;
  }
  return best;
}

function customerSide(
  rows: Array<{ at: Instant; organizationId: number }> | null,
  nowMs: number,
): CustomerSideCount | null {
  if (rows == null) return null;
  const count = zero();
  const thisOrgs = new Set<number>();
  const lastOrgs = new Set<number>();
  for (const r of rows) {
    const w = weekOf(r.at, nowMs);
    bump(count, w);
    if (w === "this") thisOrgs.add(r.organizationId);
    else if (w === "last") lastOrgs.add(r.organizationId);
  }
  return { count, customers: { thisWeek: thisOrgs.size, lastWeek: lastOrgs.size } };
}

const MRR_BASIS_LABEL: Record<string, string> = {
  list_price: "list price for active customers — billed, not collected",
};

// ── The projection ─────────────────────────────────────────────────────────

export function projectFounderWeek(f: FounderWeekFacts): FounderWeekReport {
  const now = f.nowMs;

  // ── Founder load ──────────────────────────────────────────────────────────
  const bySource: Record<FounderTouchSource, WeekOverWeek | null> = {
    ask: null,
    decision: null,
    send: null,
    support: null,
    appeal: null,
  };
  const causes = new Map<string, FounderLoadCause>();
  const touch = (source: FounderTouchSource, subsystem: string, label: string, week: Week): void => {
    if (week == null) return;
    bump(bySource[source]!, week);
    const key = `${source}:${subsystem}`;
    let c = causes.get(key);
    if (!c) {
      c = { cause: key, source, label, thisWeek: 0, lastWeek: 0 };
      causes.set(key, c);
    }
    bump(c, week);
  };

  if (f.asks) {
    bySource.ask = zero();
    for (const a of f.asks) {
      const role = (a.askingAgentRole ?? "").trim() || "unspecified";
      touch("ask", role, `Questions from the ${humanize(role)} agent`, weekOf(a.askedAt, now));
    }
  }

  // Support tickets counted on their own are not counted again through the
  // decision card that may have been raised for the same ticket.
  const supportTicketIds = new Set<number>();
  if (f.supportEscalations) {
    bySource.support = zero();
    for (const t of f.supportEscalations) {
      const week = weekOf(t.createdAt, now);
      if (week == null) continue;
      supportTicketIds.add(t.ticketId);
      const cat = (t.category ?? "").trim() || "general";
      touch("support", cat, `Support tickets (${humanize(cat)}) handed to a human`, week);
    }
  }

  let absorbedByMachine: WeekOverWeek | null = null;
  if (f.decisions) {
    bySource.decision = zero();
    absorbedByMachine = zero();
    for (const d of f.decisions) {
      const week = weekOf(d.createdAt, now);
      if (week == null) continue;
      // Suppressed (Class C) items are kept for audit and never surfaced.
      if (d.status === "suppressed") continue;
      if (d.itemType != null && FOUNDER_INITIATED_DECISION_TYPES.includes(d.itemType)) continue;
      if (decisionAbsorbed(d)) {
        bump(absorbedByMachine, week);
        continue;
      }
      if (d.sourceTicketId != null && supportTicketIds.has(d.sourceTicketId)) continue;
      const type = (d.itemType ?? "").trim() || "unspecified";
      touch("decision", type, `Decision cards: ${humanize(type)}`, week);
    }
  }

  if (f.sends) {
    bySource.send = zero();
    for (const s of f.sends) {
      if (sendReleasedWithoutFounderTap(s.approvedBy)) continue;
      const hand = (s.handName ?? "").trim() || "unspecified";
      touch("send", hand, `Sends frozen for your tap: ${humanize(hand)}`, weekOf(s.createdAt, now));
    }
  }

  if (f.appeals) {
    bySource.appeal = zero();
    for (const a of f.appeals) touch("appeal", "pax", "Customer appeals of a Pax decision", weekOf(a.createdAt, now));
  }

  const touches = zero();
  const unmeasuredSources: FounderTouchSource[] = [];
  for (const s of FOUNDER_TOUCH_SOURCES) {
    const w = bySource[s];
    if (w == null) {
      unmeasuredSources.push(s);
      continue;
    }
    touches.thisWeek += w.thisWeek;
    touches.lastWeek += w.lastWeek;
  }

  const topCauses = Array.from(causes.values())
    .filter((c) => c.thisWeek > 0 || c.lastWeek > 0)
    .sort((a, b) => b.thisWeek - a.thisWeek || b.lastWeek - a.lastWeek || a.cause.localeCompare(b.cause))
    .slice(0, FOUNDER_LOAD_TOP_CAUSES);

  // ── MRR + paying customers ────────────────────────────────────────────────
  const snaps = (f.mrrSnapshots ?? [])
    .map((s) => ({ ms: toMs(s.capturedAt), mrrCents: Number(s.mrrCents), payingOrgs: Number(s.payingOrgs) }))
    .filter((s): s is { ms: number; mrrCents: number; payingOrgs: number } =>
      s.ms != null && Number.isFinite(s.mrrCents) && Number.isFinite(s.payingOrgs),
    );
  const base1 = f.mrrSnapshots ? baselineSnapshot(snaps, now) : null;
  const base2 = base1 ? baselineSnapshot(snaps, base1.ms) : null;

  const nowCents = f.mrrNow ? f.mrrNow.cents : null;
  const payingNow = f.mrrNow ? f.mrrNow.payingOrgs : null;
  const mrrThisWeek: MrrChange =
    nowCents != null && base1
      ? { deltaCents: nowCents - base1.mrrCents, fromIso: isoOf(base1.ms), toIso: isoOf(now) }
      : { deltaCents: null, fromIso: null, toIso: null };
  const mrrLastWeek: MrrChange =
    base1 && base2
      ? { deltaCents: base1.mrrCents - base2.mrrCents, fromIso: isoOf(base2.ms), toIso: isoOf(base1.ms) }
      : { deltaCents: null, fromIso: null, toIso: null };

  const perPayingCustomer = {
    thisWeek: perCustomer(touches.thisWeek, payingNow, "paying-customer count unreadable"),
    lastWeek: perCustomer(
      touches.lastWeek,
      base1 ? base1.payingOrgs : null,
      "no weekly MRR snapshot from a week ago to count paying customers",
    ),
  };

  // ── Subscription outcomes (the canonical vocabulary's tally) ──────────────
  let newPayingCustomers: WeekOverWeek | null = null;
  let churnedCustomers: WeekOverWeek | null = null;
  if (f.subscriptionEvents) {
    const thisEv = f.subscriptionEvents.filter((e) => weekOf(e.createdAt, now) === "this");
    const lastEv = f.subscriptionEvents.filter((e) => weekOf(e.createdAt, now) === "last");
    const t = tallySubscriptionEvents(thisEv);
    const l = tallySubscriptionEvents(lastEv);
    newPayingCustomers = { thisWeek: t.signups30d, lastWeek: l.signups30d };
    churnedCustomers = { thisWeek: t.cancellations30d, lastWeek: l.cancellations30d };
  }

  return {
    generatedAtIso: isoOf(now),
    windowDays: FOUNDER_WEEK_DAYS,
    load: {
      touches,
      unmeasuredSources,
      bySource,
      topCauses,
      causeCount: causes.size,
      perPayingCustomer,
      absorbedByMachine,
      supportHandled: projectSupportHandled(f.supportResolved, f.supportEscalationCards, f.supportEscalations, now),
      timeSpent: "not_measured",
    },
    outcomes: {
      newPayingCustomers,
      churnedCustomers,
      mrr: {
        nowCents,
        payingCustomersNow: payingNow,
        basisLabel: f.mrrNow ? MRR_BASIS_LABEL[f.mrrNow.basis] ?? f.mrrNow.basis : MRR_BASIS_LABEL.list_price,
        thisWeek: mrrThisWeek,
        lastWeek: mrrLastWeek,
      },
      dealsClosed: customerSide(
        f.dealsClosed ? f.dealsClosed.map((d) => ({ at: d.closedAt, organizationId: d.organizationId })) : null,
        now,
      ),
      notePaymentsReceived: customerSide(
        f.notePayments ? f.notePayments.map((p) => ({ at: p.paidAt, organizationId: p.organizationId })) : null,
        now,
      ),
    },
  };
}

// ── Sentences (the Letter and the email render THESE) ───────────────────────

const NOT_MEASURED = "not measured";

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function dollars(cents: number): string {
  const sign = cents < 0 ? "−" : cents > 0 ? "+" : "±";
  const abs = Math.abs(cents) / 100;
  return `${sign}$${abs.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

function rateLine(r: PerCustomerRate): string {
  return r.value == null ? `${NOT_MEASURED} (${r.notMeasuredReason})` : `${r.value} across ${plural(r.payingCustomers ?? 0, "paying customer", "paying customers")}`;
}

function supportWeekLine(label: string, w: SupportHandledWeek): string {
  if (w.handledPercent == null) return `${label}: no data yet.`;
  return `${label}: Pax resolved ${plural(w.handledWithoutFounder, "ticket", "tickets")} without you and ${plural(w.escalatedToFounder, "ticket", "tickets")} reached you (${w.handledPercent}% handled without you).`;
}

/**
 * "Handled without you" as sentences, this week then last week. A week with
 * no tickets says "no data yet", never 0%; an unreadable source says "not
 * measured".
 */
export function supportHandledLines(r: FounderWeekReport): string[] {
  const s = r.load.supportHandled;
  if (!s) return [`Support tickets handled without you: ${NOT_MEASURED} — a support read failed.`];
  return [supportWeekLine("Support tickets this week", s.thisWeek), supportWeekLine("Support tickets last week", s.lastWeek)];
}

/**
 * The report as plain sentences, grouped. Every number is a field of the
 * report; every missing source says "not measured". Used verbatim by the
 * briefing email and the Letter's outcomes + founder-load section. `causes`
 * is the top-causes list (biggest first) — the queue of work that would take
 * the most founder touches off the founder's plate if automated.
 */
export function founderWeekLines(r: FounderWeekReport): { outcomes: string[]; load: string[]; causes: string[] } {
  const o = r.outcomes;
  const outcomes: string[] = [];
  outcomes.push(
    o.newPayingCustomers
      ? `New paying customers: ${o.newPayingCustomers.thisWeek} this week (last week ${o.newPayingCustomers.lastWeek}).`
      : `New paying customers: ${NOT_MEASURED}.`,
  );
  outcomes.push(
    o.churnedCustomers
      ? `Paying customers lost: ${o.churnedCustomers.thisWeek} this week (last week ${o.churnedCustomers.lastWeek}).`
      : `Paying customers lost: ${NOT_MEASURED}.`,
  );
  if (o.mrr.thisWeek.deltaCents != null) {
    const lw = o.mrr.lastWeek.deltaCents != null ? `; the week before, ${dollars(o.mrr.lastWeek.deltaCents)}` : "";
    outcomes.push(
      `MRR change: ${dollars(o.mrr.thisWeek.deltaCents)} since ${day(o.mrr.thisWeek.fromIso!)}${lw} (${o.mrr.basisLabel}).`,
    );
  } else {
    outcomes.push(`MRR change: ${NOT_MEASURED} — no weekly MRR snapshot from about a week ago to compare against.`);
  }
  outcomes.push(
    o.dealsClosed
      ? `Deals customers closed: ${o.dealsClosed.count.thisWeek} this week across ${plural(o.dealsClosed.customers.thisWeek, "customer", "customers")} (last week ${o.dealsClosed.count.lastWeek}).`
      : `Deals customers closed: ${NOT_MEASURED}.`,
  );
  outcomes.push(
    o.notePaymentsReceived
      ? `Note payments customers received: ${o.notePaymentsReceived.count.thisWeek} this week across ${plural(o.notePaymentsReceived.customers.thisWeek, "customer", "customers")} (last week ${o.notePaymentsReceived.count.lastWeek}).`
      : `Note payments customers received: ${NOT_MEASURED}.`,
  );

  const L = r.load;
  const load: string[] = [];
  const floor = L.unmeasuredSources.length > 0 ? "at least " : "";
  load.push(
    `The business needed you ${floor}${plural(L.touches.thisWeek, "time", "times")} this week (last week ${floor}${L.touches.lastWeek}).`,
  );
  load.push(`Per paying customer: ${rateLine(L.perPayingCustomer.thisWeek)} this week; last week ${rateLine(L.perPayingCustomer.lastWeek)}.`);
  if (L.unmeasuredSources.length > 0) {
    load.push(`Not measured: ${L.unmeasuredSources.map((s) => FOUNDER_TOUCH_SOURCE_LABEL[s]).join(", ")} — those reads failed.`);
  }
  if (L.absorbedByMachine && (L.absorbedByMachine.thisWeek > 0 || L.absorbedByMachine.lastWeek > 0)) {
    load.push(
      `Decision cards the system resolved without you: ${L.absorbedByMachine.thisWeek} this week (last week ${L.absorbedByMachine.lastWeek}).`,
    );
  }
  load.push("Time you spent: not measured — nothing records how long each touch took.");
  // The engineering queue: each cause is a subsystem that pulled the founder in.
  const causes = L.topCauses.map((c) => `${c.label}: ${c.thisWeek} this week (last week ${c.lastWeek})`);
  return { outcomes, load, causes };
}
