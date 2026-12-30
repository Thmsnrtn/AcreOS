/**
 * Read-only account answers for Pax — credits, campaigns and mail, the inbox,
 * team activity, plan limits, sending identity.
 *
 * An oracle pass over 40 real customer questions found most of Pax's
 * "partial" answers were TOOL GAPS, not model error: Pax had 57 tools and none
 * could read the credit balance, a campaign, a reply, what a teammate did, the
 * plan's caps, or whether the org can send email or texts at all. These are
 * those reads.
 *
 * Every function here:
 *   - takes the organization id as its FIRST argument and pins every query to
 *     it (`eq(<table>.organizationId, organizationId)`), or delegates to a
 *     storage/service read that does. Each is its own unit, so the tenancy
 *     lint (`scripts/check-org-scoped-fetch.mjs`, which walks all of
 *     server/**) reads each one separately rather than as part of the 3,000-
 *     line `executeTool` switch, where one org mention anywhere satisfies it;
 *   - reads, and only reads;
 *   - returns counts the caller can quote, never an estimate. Where a number
 *     cannot be read it says so instead of returning 0.
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { campaignEngagementNotTrackedSentence } from "@shared/outreach/campaignEngagement";
import { campaignRepliesCountedSentence } from "@shared/outreach/campaignReplies";
import { withLoggedReplies } from "../storage/campaignReplies";
import {
  activityLog,
  campaigns,
  costBasis,
  notes,
  notePayments,
  payments,
  conversations,
  inboxMessages,
  leads,
  mailShipments,
  mailingOrders,
  messages,
  teamMembers,
} from "@shared/schema";
import { countedPayment } from "../storage/countedPayments";
import { readAssignmentFees } from "../storage/assignmentFees";
import { creditsToDollars, type SendRails } from "./sendPricing";
import { creditService } from "./credits";
import { getAllUsageLimits, getSeatInfo } from "./usageLimits";
import { OTHER_PLACES, PLACE_TEXT } from "./paxPlaces";
import { getPaxProductFacts } from "./paxProductFacts";
import { counterpartyEmailIdentityStatus } from "./emailService";
import { orgHasConnectedSmsIdentity } from "./smsService";
import { directMailService } from "./directMail";
import { storage } from "../storage";
import { writtenSmsConsentSql } from "./leadContactability";
import { byokTierAllows } from "@shared/billing/byok-tiers";
import { tierForSubscriptionTier } from "@shared/billing/tier-pricing";
import { clock } from "../utils/clock";
import { effectiveTierFor } from "./effectiveTier";
import { resolveViewOnlyAssignedLeads } from "../utils/permissions";
import { inLeadScope, type AssignedLeadScope } from "../storage/leadScope";
import { activityVisibleTo } from "./activityForViewer";
import { visiblePage, type LeadViewer } from "./noticeLeadScope";
import { activityInLeadScope } from "../storage/workspaceActivityRepo";
import { calendarDayIn } from "@shared/dates/calendar";
import { dayStartsAt } from "@shared/dates/periods";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";

const DAY_MS = 24 * 60 * 60 * 1000;

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  return Number.isFinite(t.getTime()) ? t.toISOString() : null;
}

function monthKey(d: Date): string {
  return d.toISOString().slice(0, 7);
}

// ── Credits ──────────────────────────────────────────────────────────────────

export async function readCreditsForPax(organizationId: number, opts: { limit?: unknown } = {}) {
  const limit = clampInt(opts.limit, 1, 25, 10);
  const [isFounder, balance, history] = await Promise.all([
    creditService.isFounder(organizationId),
    creditService.getBalance(organizationId),
    creditService.getTransactionHistory(organizationId, limit),
  ]);
  if (isFounder) {
    return {
      metered: false,
      note: "This organization is not metered (founder account), so there is no credit balance to report.",
      recent: [],
    };
  }
  return {
    metered: true,
    balanceCredits: balance,
    balanceDollars: creditsToDollars(balance),
    creditUnit: "1 credit = $0.01",
    where: `${PLACE_TEXT.creditsAndUsage} shows your available credit, usage history and where to buy more.`,
    recent: history.map((t) => ({
      type: t.type,
      credits: t.amountCents,
      dollars: creditsToDollars(t.amountCents),
      balanceAfterCredits: t.balanceAfterCents,
      description: t.description,
      at: iso(t.createdAt),
    })),
  };
}

// ── Campaigns and mail ───────────────────────────────────────────────────────

export async function readCampaignsForPax(
  organizationId: number,
  opts: { status?: unknown; limit?: unknown } = {},
) {
  const limit = clampInt(opts.limit, 1, 50, 20);
  const status = typeof opts.status === "string" && opts.status.trim() ? opts.status.trim() : null;
  const since = new Date(clock.nowMs() - 120 * DAY_MS);

  // ONE QUERY PER STATEMENT, on purpose. The tenancy lint slices a query chain
  // from `.from(table)` to its terminating `;`. Three chains inside one
  // `Promise.all([...]);` share a single terminator, so each chain's text would
  // include its siblings' org predicates and an unscoped one would pass.
  // Measured by mutation 2026-10-07: dropping the inbox org predicate inside a
  // Promise.all array stayed green under the lint; as separate statements it
  // goes red.
  const rowsQ = db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      type: campaigns.type,
      status: campaigns.status,
      totalSent: campaigns.totalSent,
      totalResponded: campaigns.totalResponded,
      scheduledDate: campaigns.scheduledDate,
      completedDate: campaigns.completedDate,
      createdAt: campaigns.createdAt,
    })
    .from(campaigns)
    .where(
      status
        ? and(eq(campaigns.organizationId, organizationId), eq(campaigns.status, status))
        : eq(campaigns.organizationId, organizationId),
    )
    .orderBy(desc(campaigns.createdAt))
    .limit(limit);
  // Campaign direct mail (Outreach → campaign → Send direct mail).
  const ordersQ = db
    .select({ sentPieces: mailingOrders.sentPieces, createdAt: mailingOrders.createdAt })
    .from(mailingOrders)
    .where(and(eq(mailingOrders.organizationId, organizationId), gte(mailingOrders.createdAt, since)));
  // Outreach mail composer (the router-priced path). A shipment counts once sent.
  const shipmentsQ = db
    .select({ pieceCount: mailShipments.pieceCount, sentAt: mailShipments.sentAt, pieceType: mailShipments.pieceType })
    .from(mailShipments)
    .where(
      and(
        eq(mailShipments.organizationId, organizationId),
        isNotNull(mailShipments.sentAt),
        gte(mailShipments.sentAt, since),
      ),
    );
  const [stored, orders, shipments] = await Promise.all([rowsQ, ordersQ, shipmentsQ]);
  const rows = await withLoggedReplies(organizationId, stored);

  const byMonth = new Map<string, { campaignMail: number; outreachMail: number }>();
  const bump = (d: Date | null, key: "campaignMail" | "outreachMail", n: number) => {
    if (!d || !n) return;
    const k = monthKey(d);
    const cur = byMonth.get(k) ?? { campaignMail: 0, outreachMail: 0 };
    cur[key] += n;
    byMonth.set(k, cur);
  };
  for (const o of orders) bump(o.createdAt ? new Date(o.createdAt) : null, "campaignMail", Number(o.sentPieces) || 0);
  for (const s of shipments) bump(s.sentAt ? new Date(s.sentAt) : null, "outreachMail", Number(s.pieceCount) || 0);

  return {
    totalReturned: rows.length,
    filter: status ? { status } : null,
    campaigns: rows.map((c) => ({
      id: c.id,
      name: c.name,
      channel: c.type,
      status: c.status,
      sent: c.totalSent ?? 0,
      responded: c.totalResponded ?? 0,
      scheduledFor: iso(c.scheduledDate),
      completedAt: iso(c.completedDate),
      createdAt: iso(c.createdAt),
    })),
    mailPiecesSentByMonth: Array.from(byMonth.entries())
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .map(([month, v]) => ({ month, ...v, total: v.campaignMail + v.outreachMail })),
    mailWindow: `months with mail sent in the last 120 days (a month that is absent sent 0 pieces from RangeMeridian)`,
    // No `delivered` (or opens / clicks) per campaign: nothing writes those
    // counters, so a 0 there was never measured. Say so instead.
    notTracked: campaignEngagementNotTrackedSentence(),
    // `responded` 0 means none logged, not that nobody replied.
    respondedMeans: campaignRepliesCountedSentence(),
  };
}

// ── Inbox: replies ───────────────────────────────────────────────────────────

export async function readInboxRepliesForPax(
  organizationId: number,
  opts: { days?: unknown; limit?: unknown; leadScope?: AssignedLeadScope } = {},
) {
  const days = clampInt(opts.days, 1, 90, 7);
  const limit = clampInt(opts.limit, 1, 50, 20);
  const since = new Date(clock.nowMs() - days * DAY_MS);

  // One query per statement — see readCampaignsForPax.
  const emailsQ = db
    .select({
      id: inboxMessages.id,
      senderName: inboxMessages.senderName,
      senderEmail: inboxMessages.senderEmail,
      subject: inboxMessages.subject,
      bodyText: inboxMessages.bodyText,
      leadId: inboxMessages.leadId,
      isRead: inboxMessages.isRead,
      receivedAt: inboxMessages.receivedAt,
    })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.organizationId, organizationId),
        gte(inboxMessages.receivedAt, since),
        // A message from a lead assigned to someone else is left out; one that
        // matched no lead is ordinary mail and stays.
        opts.leadScope
          ? or(
              isNull(inboxMessages.leadId),
              inArray(
                inboxMessages.leadId,
                db.select({ id: leads.id }).from(leads).where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt), inLeadScope(opts.leadScope))),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(inboxMessages.receivedAt))
    .limit(limit);
  const textsQ = db
    .select({
      id: messages.id,
      content: messages.content,
      createdAt: messages.createdAt,
      channel: conversations.channel,
      leadId: conversations.leadId,
      firstName: leads.firstName,
      lastName: leads.lastName,
    })
    .from(messages)
    .innerJoin(
      conversations,
      and(eq(conversations.id, messages.conversationId), eq(conversations.organizationId, organizationId)),
    )
    .leftJoin(leads, and(eq(leads.id, conversations.leadId), eq(leads.organizationId, organizationId)))
    .where(
      and(
        eq(messages.organizationId, organizationId),
        eq(messages.direction, "inbound"),
        gte(messages.createdAt, since),
        inLeadScope(opts.leadScope),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(limit);
  const [emails, texts] = await Promise.all([emailsQ, textsQ]);

  return {
    windowDays: days,
    since: since.toISOString(),
    emailReplyCount: emails.length,
    textReplyCount: texts.length,
    countsCappedAt: limit,
    emailReplies: emails.map((m) => ({
      id: m.id,
      from: [m.senderName, m.senderEmail].filter(Boolean).join(" "),
      subject: m.subject ?? "",
      text: (m.bodyText ?? "").slice(0, 400),
      leadId: m.leadId,
      isRead: Boolean(m.isRead),
      receivedAt: iso(m.receivedAt),
    })),
    textReplies: texts.map((m) => ({
      id: m.id,
      channel: m.channel,
      leadId: m.leadId,
      leadName: [m.firstName, m.lastName].filter(Boolean).join(" ") || null,
      text: (m.content ?? "").slice(0, 400),
      receivedAt: iso(m.createdAt),
    })),
    where: "Inbox in the top bar",
  };
}

// ── Team activity ────────────────────────────────────────────────────────────

export async function readTeamActivityForPax(
  organizationId: number,
  opts: { days?: unknown; role?: unknown; limit?: unknown; ownerUserId?: string | null; viewer?: LeadViewer } = {},
) {
  const days = clampInt(opts.days, 1, 30, 1);
  const limit = clampInt(opts.limit, 1, 100, 50);
  const role = typeof opts.role === "string" && opts.role.trim() ? opts.role.trim().toLowerCase() : null;
  const since = new Date(clock.nowMs() - days * DAY_MS);

  const members = await db
    .select({
      id: teamMembers.id,
      userId: teamMembers.userId,
      displayName: teamMembers.displayName,
      email: teamMembers.email,
      role: teamMembers.role,
      isActive: teamMembers.isActive,
      viewOnlyAssignedLeads: teamMembers.viewOnlyAssignedLeads,
      joinedAt: teamMembers.joinedAt,
      invitedAt: teamMembers.invitedAt,
    })
    .from(teamMembers)
    .where(eq(teamMembers.organizationId, organizationId));

  const chosen = role ? members.filter((m) => (m.role ?? "").toLowerCase() === role) : members;
  const userIds = chosen.map((m) => m.userId).filter(Boolean);
  const memberIds = chosen.map((m) => m.id);

  const personFilter =
    userIds.length > 0 || memberIds.length > 0
      ? or(
          userIds.length > 0 ? inArray(activityLog.userId, userIds) : undefined,
          memberIds.length > 0 ? inArray(activityLog.teamMemberId, memberIds) : undefined,
        )
      : undefined;

  const viewer = opts.viewer ?? {};
  const read = (take: number, skip: number) => {
    const page = db
      .select({
        userId: activityLog.userId,
        teamMemberId: activityLog.teamMemberId,
        agentType: activityLog.agentType,
        action: activityLog.action,
        entityType: activityLog.entityType,
        entityId: activityLog.entityId,
        description: activityLog.description,
        createdAt: activityLog.createdAt,
        // What the entry is about, for the rule below; neither is returned.
        ...(viewer.scope ? { changes: activityLog.changes, metadata: activityLog.metadata } : {}),
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.organizationId, organizationId),
          gte(activityLog.createdAt, since),
          personFilter ?? sql`true`,
          activityInLeadScope(organizationId, viewer.scope),
        ),
      )
      .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
      .limit(take);
    return skip ? page.offset(skip) : page;
  };
  const rows =
    role && !personFilter
      ? []
      : !viewer.scope
        ? await read(limit, 0)
        : await visiblePage(viewer, { limit }, read, (entries) => activityVisibleTo(organizationId, viewer, entries));

  const byUser = new Map(members.map((m) => [m.userId, m]));
  const byMember = new Map(members.map((m) => [m.id, m]));
  const who = (r: (typeof rows)[number]) => {
    const m = (r.teamMemberId != null ? byMember.get(r.teamMemberId) : undefined) ?? (r.userId ? byUser.get(r.userId) : undefined);
    if (m) return { name: m.displayName || m.email || `member #${m.id}`, role: m.role };
    if (r.userId && opts.ownerUserId && r.userId === opts.ownerUserId) return { name: "the account owner", role: "owner" };
    if (r.userId) return { name: "a signed-in user", role: null };
    return { name: r.agentType ? `automation (${r.agentType})` : "automation (no person)", role: null };
  };

  return {
    windowDays: days,
    since: since.toISOString(),
    roleFilter: role,
    members: members.map((m) => ({
      name: m.displayName || m.email || `member #${m.id}`,
      role: m.role,
      active: m.isActive,
      // The EFFECTIVE flag — the stored column is an override (NULL = the
      // role's default; a VA defaults to assigned-only), resolved by the same
      // function the server enforces with.
      seesOnlyAssignedLeads: resolveViewOnlyAssignedLeads(m.role ?? "", m.viewOnlyAssignedLeads),
      joinedAt: iso(m.joinedAt),
      invitedAt: iso(m.invitedAt),
    })),
    membersMatchingRole: role ? chosen.length : null,
    activityCount: rows.length,
    countsCappedAt: limit,
    activity: rows.map((r) => {
      const w = who(r);
      return {
        who: w.name,
        role: w.role,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        description: r.description ?? "",
        at: iso(r.createdAt),
      };
    }),
    where: "Activity (/activity)",
  };
}

// ── Plan limits ──────────────────────────────────────────────────────────────

export async function readPlanLimitsForPax(organizationId: number) {
  const [limits, seats, facts] = await Promise.all([
    getAllUsageLimits(organizationId),
    getSeatInfo(organizationId),
    getPaxProductFacts("imports"),
  ]);
  const exportsFacts = await getPaxProductFacts("exports");
  return {
    // The plan the org is on. During a trial that is Free, while the limits
    // below are Pro's; Pax must not tell a trial org it is paying for Pro.
    plan: limits.plan,
    limitsAreFrom: limits.onTrial ? `the free 14-day ${limits.tier} trial` : `the ${limits.plan} plan`,
    unmetered: Boolean(limits.isFounder),
    usage: Object.fromEntries(
      Object.entries(limits.usage).map(([k, v]) => [k, { used: v.current, limit: v.limit, percentUsed: v.percentage }]),
    ),
    // A trial's included AI is for the whole trial, so "this month" would be
    // wrong; Pax gets the share used, which is what it may say.
    ...(limits.aiTurns.trial
      ? { includedAiInTrial: { percentUsed: limits.aiTurns.percentage, countedOver: "the whole trial" } }
      : { aiTurnsThisMonth: { used: limits.aiTurns.current, byokThreshold: limits.aiTurns.threshold } }),
    seats: {
      used: seats.usedSeats,
      total: seats.totalSeats,
      included: seats.includedSeats,
      available: seats.availableSeats,
      max: seats.maxSeats,
      canAddSeats: seats.canAddSeats,
      pricePerExtraSeatDollars: seats.seatPriceCents != null ? creditsToDollars(seats.seatPriceCents) : null,
    },
    imports: facts.imports,
    exports: exportsFacts.exports,
    nullLimitMeans: "no cap on this plan",
  };
}

// ── Sending identity ─────────────────────────────────────────────────────────

/**
 * The org's send rails, read through the SAME resolvers the send paths ask:
 * the campaign email handler's counterpartyEmailIdentityStatus, the SMS
 * handler's orgHasConnectedSmsIdentity, the direct-mail handler's
 * hasOrgLobCredentials. Feeds quote_outbound_cost and the identity status.
 */
export async function readSendRails(organizationId: number): Promise<SendRails> {
  const [email, sms, lob] = await Promise.all([
    counterpartyEmailIdentityStatus(organizationId).catch(() => ({ canSend: false, ownSesCredentials: false, verifiedDomain: false })),
    orgHasConnectedSmsIdentity(organizationId).catch(() => false),
    directMailService.hasOrgLobCredentials(organizationId).catch(() => false),
  ]);
  return {
    ownMailAccount: Boolean(lob),
    ownEmailAccount: email.ownSesCredentials,
    emailCanSend: email.canSend,
    smsConnected: Boolean(sms),
  };
}

export async function readSendingIdentityForPax(organizationId: number, subscriptionTier: string | null) {
  const [rails, returnAddress, org] = await Promise.all([
    readSendRails(organizationId),
    storage.getDefaultMailSenderIdentity(organizationId).catch(() => undefined),
    storage.getOrganization(organizationId).catch(() => undefined),
  ]);
  // What the plan may connect is a feature: the tier in effect (Pro during a
  // trial). The caller's stored tier is the fallback when the org read fails.
  const tier = tierForSubscriptionTier(org ? effectiveTierFor(org) : subscriptionTier);
  return {
    email: {
      canSendCampaignEmail: rails.emailCanSend,
      viaOwnEmailAccount: rails.ownEmailAccount,
      status: rails.emailCanSend
        ? "ready — campaign email goes out under your own identity"
        : "not connected — campaign email cannot send until a sending domain is verified or your own email account is connected",
    },
    sms: {
      ownTwilioConnected: rails.smsConnected,
      planAllowsConnectingTwilio: byokTierAllows(tier, "twilio"),
      status: rails.smsConnected
        ? "ready — texts go out on your own Twilio number"
        : `not connected — texts cannot send until your own Twilio number is connected (${PLACE_TEXT.byok})`,
    },
    mail: {
      returnAddressSet: Boolean(returnAddress),
      returnAddressVerified: returnAddress ? returnAddress.status === "verified" : false,
      viaOwnMailAccount: rails.ownMailAccount,
    },
  };
}

// ── Who may be contacted (refusal copy's safe alternative) ───────────────────

/**
 * Leads the org may contact on `channel`, counted the way the send gate
 * decides it (tcpaCompliance.checkTcpaConsentFromLead: not do-not-contact,
 * WRITTEN TCPA consent for SMS only — email needs none), plus an address to
 * send to.
 * Used to word the screener's refusal ("I can text only the N leads who did").
 */
export async function countContactableLeadsForPax(
  organizationId: number,
  channel: "text" | "email",
): Promise<number> {
  // Texting needs WRITTEN TCPA consent (founder decision 2026-10-20 #1) —
  // writtenSmsConsentSql is hasWrittenSmsConsent in SQL, built from the
  // same source list, so this count is the gate's own verdict; email needs
  // none (CAN-SPAM opt-out model, decision #2). Opt-outs are excluded below
  // for both.
  const reachable =
    channel === "text"
      ? and(writtenSmsConsentSql(), isNotNull(leads.phone))
      : isNotNull(leads.email);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, organizationId),
        sql`coalesce(${leads.doNotContact}, false) = false`,
        // An opt-out DATE alone is an opt-out too (leadHasOptedOut).
        sql`${leads.optOutDate} is null`,
        sql`${leads.deletedAt} is null`,
        reachable,
      ),
    );
  return Number(row?.n ?? 0);
}

// ── Finance summary ──────────────────────────────────────────────────────────

export type FinancePeriod = "this_year" | "last_year" | "this_quarter" | "this_month" | "last_30_days";
const FINANCE_PERIODS: readonly FinancePeriod[] = ["this_year", "last_year", "this_quarter", "this_month", "last_30_days"];

/**
 * [start, end) as calendar days (UTC midnights), counted from `today`, the
 * organization's own day.
 */
function financeWindow(period: FinancePeriod, today: Date): { start: Date; end: Date } {
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  switch (period) {
    case "last_year":
      return { start: new Date(Date.UTC(y - 1, 0, 1)), end: new Date(Date.UTC(y, 0, 1)) };
    case "this_quarter": {
      const q = Math.floor(m / 3) * 3;
      return { start: new Date(Date.UTC(y, q, 1)), end: new Date(Date.UTC(y, q + 3, 1)) };
    }
    case "this_month":
      return { start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 1, 1)) };
    case "last_30_days":
      return { start: new Date(today.getTime() - 30 * DAY_MS), end: new Date(today.getTime() + DAY_MS) };
    case "this_year":
    default:
      return { start: new Date(Date.UTC(y, 0, 1)), end: new Date(Date.UTC(y + 1, 0, 1)) };
  }
}

/**
 * What Finance has RECORDED for a period — nothing estimated, nothing netted.
 * Income comes from TWO books, reported side by side and never added together:
 * completed borrower payments on notes the org CARRIES (seller financing,
 * `payments`), and payments recorded on notes the org BOUGHT (`note_payments`,
 * the acquired-note ledger the 1099-INT aggregation reads). A note investor's
 * whole income lives in the second book; reading only the first told them they
 * had received nothing. Escrow collected on a bought note is held for taxes and
 * insurance, not income, so it is reported apart. A wholesaler's assignment fees
 * are the figure Finance and the P&L show, by the same rule. Costs = the
 * acquisition and improvement costs recorded on the org's properties bought in
 * the period. There is no operating-expense ledger in Finance (mailing spend,
 * software), so profit is deliberately not computed: the result says so.
 */
export async function readFinanceSummaryForPax(
  organizationId: number,
  opts: { period?: unknown; now?: Date } = {},
) {
  const period: FinancePeriod = FINANCE_PERIODS.includes(opts.period as FinancePeriod)
    ? (opts.period as FinancePeriod)
    : "this_year";
  const timeZone = await resolveOrgTimeZone(organizationId);
  const { start, end } = financeWindow(period, calendarDayIn(opts.now ?? clock.now(), timeZone));
  // Borrower payments are stored as moments, so their window is the same days
  // where the organization is.
  const receivedFrom = dayStartsAt(start.toISOString().slice(0, 10), timeZone);
  const receivedBefore = dayStartsAt(end.toISOString().slice(0, 10), timeZone);

  const [income] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(${payments.amount}), 0)::text`,
      principal: sql<string>`coalesce(sum(${payments.principalAmount}), 0)::text`,
      interest: sql<string>`coalesce(sum(${payments.interestAmount}), 0)::text`,
      fees: sql<string>`coalesce(sum(${payments.feeAmount}), 0)::text`,
      lateFees: sql<string>`coalesce(sum(${payments.lateFeeAmount}), 0)::text`,
    })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, organizationId),
        countedPayment(),
        gte(payments.paymentDate, receivedFrom),
        lt(payments.paymentDate, receivedBefore),
      ),
    );

  // Acquired-note ledger. payment_date is a DATE column, so the window is
  // compared as ISO dates. NSF reversals are stored as negative rows, so the
  // plain sum is already net of bounced payments.
  const [bought] = await db
    .select({
      count: sql<number>`count(*)::int`,
      principalCents: sql<string>`coalesce(sum(${notePayments.principalCents}), 0)::text`,
      interestCents: sql<string>`coalesce(sum(${notePayments.interestCents}), 0)::text`,
      lateFeeCents: sql<string>`coalesce(sum(${notePayments.lateFeeCents}), 0)::text`,
      escrowCents: sql<string>`coalesce(sum(${notePayments.escrowCents}), 0)::text`,
    })
    .from(notePayments)
    .where(
      and(
        eq(notePayments.organizationId, organizationId),
        gte(notePayments.paymentDate, start.toISOString().slice(0, 10)),
        lt(notePayments.paymentDate, end.toISOString().slice(0, 10)),
      ),
    );

  const firstDay = start.toISOString().slice(0, 10);
  const dayAfter = end.toISOString().slice(0, 10);
  const fees = (await readAssignmentFees(organizationId, timeZone)).earned
    .filter((f) => f.day !== null && f.day >= firstDay && f.day < dayAfter);

  const [costs] = await db
    .select({
      properties: sql<number>`count(*)::int`,
      acquisitionPrice: sql<string>`coalesce(sum(${costBasis.acquisitionPrice}), 0)::text`,
      acquisitionCosts: sql<string>`coalesce(sum(${costBasis.acquisitionCosts}), 0)::text`,
      improvementCosts: sql<string>`coalesce(sum(${costBasis.improvementCosts}), 0)::text`,
    })
    .from(costBasis)
    .where(
      and(
        eq(costBasis.organizationId, organizationId),
        gte(costBasis.acquisitionDate, start),
        lt(costBasis.acquisitionDate, end),
      ),
    );

  const num = (v: string | undefined) => Math.round(Number(v ?? 0) * 100) / 100;
  const dollars = (cents: string | undefined) => Math.round(Number(cents ?? 0)) / 100;
  const boughtPrincipal = dollars(bought?.principalCents);
  const boughtInterest = dollars(bought?.interestCents);
  const boughtLateFees = dollars(bought?.lateFeeCents);
  return {
    period,
    from: start.toISOString().slice(0, 10),
    to: new Date(end.getTime() - 1).toISOString().slice(0, 10),
    incomeRecorded: {
      source: `completed borrower payments on notes you carry (seller financing), recorded at ${PLACE_TEXT.recordPayment}`,
      payments: Number(income?.count ?? 0),
      totalReceived: num(income?.total),
      principal: num(income?.principal),
      interest: num(income?.interest),
      fees: num(income?.fees),
      lateFees: num(income?.lateFees),
    },
    boughtNotesIncomeRecorded: {
      source: `payments recorded on notes you bought, at ${OTHER_PLACES.acquiredNotePayment.text}`,
      payments: Number(bought?.count ?? 0),
      totalReceived: Math.round((boughtPrincipal + boughtInterest + boughtLateFees) * 100) / 100,
      principal: boughtPrincipal,
      interest: boughtInterest,
      lateFees: boughtLateFees,
      escrowHeld: dollars(bought?.escrowCents),
      escrowNote: "Escrow is held for the borrower's taxes and insurance; it is not income and is not in totalReceived.",
    },
    assignmentFeesRecorded: {
      source: "signed assignments on deals that closed in the period, by the day each deal closed",
      dealsClosed: fees.length,
      total: fees.reduce((sum, f) => sum + f.feeCents, 0) / 100,
      note: "This is the fee in each signed assignment. Finance does not record when the money arrived, so do not say it was received.",
    },
    booksNote:
      "The two income books are separate: notes you carry and notes you bought. Report each one; do not add them into a single income figure unless the customer asks for the combined total.",
    costsRecorded: {
      source: "acquisition and improvement costs entered on properties bought in the period",
      propertiesWithCosts: Number(costs?.properties ?? 0),
      acquisitionPrice: num(costs?.acquisitionPrice),
      acquisitionCosts: num(costs?.acquisitionCosts),
      improvementCosts: num(costs?.improvementCosts),
    },
    notComputed:
      "Profit is not computed: Finance has no operating-expense ledger (mailing, software, travel), and principal received is not income. Report what was recorded and say what is not recorded; do not state whether the customer is profitable.",
  };
}
