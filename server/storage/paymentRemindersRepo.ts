// Finance-agent payment-reminders data layer: delinquent-note sweeps,
// reminder CRUD + sent-marking, upcoming-payment queries, and the portfolio
// health rollup. Extracted from the god-class server/storage.ts in the
// storage refactor. Methods are merged into DatabaseStorage.prototype at
// construction time; `this` refers to the full DatabaseStorage instance.

import { and, count, desc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import {
  notes,
  paymentReminders,
  type Note,
  type PaymentReminder,
  type InsertPaymentReminder,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { assertWritablePatch } from "../utils/patch";
import { clock } from "../utils/clock";
import { DISPATCHABLE_REMINDER_STATUSES } from "../services/reminderOutcome";
import { liveNote } from "./liveNotes";

/**
 * Statuses a reminder row may sit in while it is still waiting for a rail to
 * accept it. `scheduled` = created by the ladder, not yet attempted.
 * `queued` = attempted, the rail was unavailable for a reason that may clear
 * (no connected identity, warmup quota, frequency cap) so it is retried.
 * See server/services/financeAgent.ts REMINDER_STATUS for the full vocabulary.
 */
const DISPATCHABLE_STATUSES = DISPATCHABLE_REMINDER_STATUSES;

export const paymentRemindersRepo = {
  // Payment Reminders (Finance Agent)
  /**
   * The borrower dunning ladder's WORK-SET — not the delinquency rule.
   * `financeAgent.processOrganizationNotes` (the `finance_agent` tick) walks
   * these rows to prepare reminder rungs, and the ladder acts only on stored
   * status "active" (`ensureLadderRung` refuses any other status) and has a
   * "due" rung at offset 0 (`BORROWER_LADDER`), so a note due TODAY must be
   * walked today: the ladder never backfills a skipped rung. The customer-
   * facing "which notes are delinquent" answer is `classifyNote`
   * (shared/notes/noteBook.ts) — `GET /api/notes/delinquent` uses that, not
   * this (founder ruling 2026-12-20, item 5).
   */
  async getDelinquentNotes(this: DatabaseStorage, orgId: number) {
    const now = clock.now();
    return await db.select().from(notes)
      .where(and(
        eq(notes.organizationId, orgId),
        eq(notes.status, "active"),
        lte(notes.nextPaymentDate, now), liveNote()
      ))
      .orderBy(notes.nextPaymentDate);
  },

  async getPendingReminders(this: DatabaseStorage, organizationId: number, limit = 50, offset = 0) {
    // The org predicate belongs IN the query, not on the caller: the previous
    // shape (fetch 100 platform-wide, filter to org in the route) meant one
    // org's due reminders could be pushed past the limit by other orgs'
    // volume and silently vanish from its own list (rule-1 adjudication,
    // 2026-08-27). Platform-wide dispatch stays on getDispatchableReminders.
    const now = clock.now();
    return await db.select().from(paymentReminders)
      .where(and(
        eq(paymentReminders.organizationId, organizationId),
        eq(paymentReminders.status, "scheduled"),
        lte(paymentReminders.scheduledFor, now)
      ))
      .orderBy(paymentReminders.scheduledFor, paymentReminders.id)
      .limit(limit)
      .offset(offset);
  },

  /**
   * Reminders that are due for a DISPATCH ATTEMPT.
   *
   * Differs from getPendingReminders in two load-bearing ways:
   *   1. it also returns rows already attempted and left `queued` (rail
   *      unavailable), so an honest non-send is retried instead of being
   *      silently abandoned;
   *   2. it BOUNDS the retry window (`retryWindowDays`), so the ladder
   *      terminates — a reminder whose scheduled moment is older than the
   *      window is never picked up again and must be handled by a human.
   */
  async getDispatchableReminders(
    this: DatabaseStorage,
    limit = 50,
    retryWindowDays = 14,
  ) {
    const now = clock.now();
    const windowStart = new Date(now.getTime() - retryWindowDays * 24 * 60 * 60 * 1000);
    // Deliberately cross-org: this is the borrower-reminder ladder's scheduled
    // sweep, which must see every org's due rungs in one pass. Routed through
    // unscopedForPlatformOps rather than raw `db` so the bypass is logged with
    // its reason and appears in the single greppable tenancy-bypass audit
    // surface — the dispatcher re-scopes per reminder before it sends.
    const platformDb = unscopedForPlatformOps(
      "borrower reminder ladder: scheduled cross-org sweep of due reminder rungs",
    );
    const due = and(
      inArray(paymentReminders.status, [...DISPATCHABLE_STATUSES]),
      lte(paymentReminders.scheduledFor, now),
      gte(paymentReminders.scheduledFor, windowStart),
    );
    // FAIR ACROSS ORGS (DEFECT-0103). This was one oldest-first LIMIT 50 over
    // every org, so fifty `queued` rungs from one org whose sender is not
    // connected — retried every sweep for fourteen days — filled every batch
    // and no other org's borrower was ever reminded. Each org with due rungs
    // now gets an equal share of the batch, oldest first within the org.
    const orgs = await platformDb
      .selectDistinct({ organizationId: paymentReminders.organizationId })
      .from(paymentReminders)
      .where(due);
    if (orgs.length === 0) return [];
    const perOrg = Math.max(1, Math.ceil(limit / orgs.length));
    const perOrgRows = await Promise.all(
      orgs.map(({ organizationId }) =>
        platformDb.select().from(paymentReminders)
          .where(and(due, eq(paymentReminders.organizationId, organizationId)))
          .orderBy(paymentReminders.scheduledFor)
          .limit(perOrg),
      ),
    );
    return perOrgRows
      .flat()
      .sort((a, b) => new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime())
      .slice(0, limit);
  },

  /**
   * Idempotency lookup for the borrower reminder ladder.
   *
   * The ladder's natural key is (noteId, stage, period). `scheduledFor` is
   * derived deterministically as `periodDueDate + stageOffsetDays` normalised
   * to UTC midnight, so a [periodStart, periodEnd) window on `scheduledFor`
   * plus `type` uniquely identifies one rung of one period without needing a
   * new column (and therefore without a migration). Any status counts as a
   * hit — a row that was blocked or marked unavailable must NOT be recreated
   * on the next tick.
   */
  async findLadderReminder(
    this: DatabaseStorage,
    noteId: number,
    type: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<PaymentReminder | undefined> {
    // Keyed on noteId, which belongs to exactly one org, so this cannot cross
    // tenants — but it runs inside the same cross-org ladder sweep and has no
    // request org to scope to. Routed through the audited hatch rather than
    // raw `db` so the tenancy bypass is deliberate and greppable rather than
    // an oversight the lint had to guess about.
    const platformDb = unscopedForPlatformOps(
      "borrower reminder ladder: per-note idempotency lookup inside the cross-org sweep",
    );
    const rows = await platformDb.select().from(paymentReminders)
      .where(and(
        eq(paymentReminders.noteId, noteId),
        eq(paymentReminders.type, type),
        gte(paymentReminders.scheduledFor, periodStart),
        lt(paymentReminders.scheduledFor, periodEnd),
      ))
      .limit(1);
    return rows[0];
  },

  /**
   * Every org that actually holds a serviced note.
   *
   * The borrower-dunning sweep used to enumerate orgs via
   * getOrganizationsInDunning() — the SUBSCRIPTION dunning list (an AcreOS
   * customer whose own card failed). That meant a healthy customer's late
   * borrowers were never swept at all. This is the correct population:
   * distinct organization_id over active notes.
   */
  async getOrganizationIdsWithActiveNotes(this: DatabaseStorage): Promise<number[]> {
    const rows = await db
      .selectDistinct({ organizationId: notes.organizationId })
      .from(notes)
      .where(and(eq(notes.status, "active"), liveNote()));
    return rows.map((r) => r.organizationId);
  },

  async getRemindersForNote(this: DatabaseStorage, orgId: number, noteId: number) {
    return await db.select().from(paymentReminders)
      .where(and(eq(paymentReminders.noteId, noteId), eq(paymentReminders.organizationId, orgId)))
      .orderBy(desc(paymentReminders.createdAt));
  },

  async createPaymentReminder(this: DatabaseStorage, reminder: InsertPaymentReminder) {
    const [newReminder] = await db.insert(paymentReminders).values(reminder).returning();
    return newReminder;
  },

  async updatePaymentReminder(this: DatabaseStorage, id: number, updates: Partial<InsertPaymentReminder>, organizationId?: number) {
    const conditions = [eq(paymentReminders.id, id)];
    if (organizationId) conditions.push(eq(paymentReminders.organizationId, organizationId));
    const [updated] = await db.update(paymentReminders)
      .set(assertWritablePatch(updates, "payment_reminders.updatePaymentReminder"))
      .where(and(...conditions))
      .returning();
    return updated;
  },

  /**
   * @deprecated Marks a row `sent` with no evidence that a rail accepted it —
   * exactly the "recorded as sent but never sent" shape Wave A removed. Use
   * recordReminderOutcome() instead, which can only write `sent` alongside the
   * accepting rail. Retained solely because it is declared on IStorage.
   */
  async markReminderSent(this: DatabaseStorage, id: number, organizationId?: number) {
    const conditions = [eq(paymentReminders.id, id)];
    if (organizationId) conditions.push(eq(paymentReminders.organizationId, organizationId));
    const [updated] = await db.update(paymentReminders)
      .set({ status: "sent", sentAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  /**
   * Write the HONEST outcome of one dispatch attempt.
   *
   * `sentAt` is stamped ONLY for outcome === "sent", and the caller must pass
   * the rail that accepted it — there is no path here that records a delivery
   * nobody performed. Every non-sent outcome carries a human-readable reason
   * into `failure_reason` so the surface can say why.
   */
  async recordReminderOutcome(
    this: DatabaseStorage,
    id: number,
    outcome: {
      status: "sent" | "queued" | "unavailable" | "blocked" | "failed" | "cancelled";
      reason?: string | null;
      /** Rail that accepted the message. Required when status === "sent". */
      acceptedBy?: string | null;
    },
    organizationId?: number,
  ): Promise<PaymentReminder | undefined> {
    if (outcome.status === "sent" && !outcome.acceptedBy) {
      throw new Error(
        "recordReminderOutcome: refusing to mark a borrower reminder 'sent' without the rail that accepted it",
      );
    }
    const conditions = [eq(paymentReminders.id, id)];
    if (organizationId) conditions.push(eq(paymentReminders.organizationId, organizationId));
    const updates: Partial<InsertPaymentReminder> = {
      status: outcome.status,
      failureReason: outcome.status === "sent" ? null : (outcome.reason ?? null),
    };
    if (outcome.status === "sent") updates.sentAt = clock.now();
    const [updated] = await db.update(paymentReminders)
      .set(updates)
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async getNotesNeedingReminders(this: DatabaseStorage, orgId: number) {
    const now = clock.now();
    const threeDaysFromNow = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    
    return await db.select().from(notes)
      .where(and(
        eq(notes.organizationId, orgId),
        eq(notes.status, "active"),
        lte(notes.nextPaymentDate, threeDaysFromNow),
        or(
          sql`${notes.lastReminderSentAt} IS NULL`,
          lte(notes.lastReminderSentAt, threeDaysAgo)
        ), liveNote()
      ))
      .orderBy(notes.nextPaymentDate);
  },

  async getNotesWithUpcomingPayments(this: DatabaseStorage, orgId: number, daysAhead: number) {
    const now = clock.now();
    const futureDate = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
    
    return await db.select().from(notes)
      .where(and(
        eq(notes.organizationId, orgId),
        eq(notes.status, "active"),
        gte(notes.nextPaymentDate, now),
        lte(notes.nextPaymentDate, futureDate), liveNote()
      ))
      .orderBy(notes.nextPaymentDate);
  },

  async getFinancePortfolioHealth(this: DatabaseStorage, orgId: number) {
    const activeNotes = await db.select().from(notes)
      .where(and(
        eq(notes.organizationId, orgId),
        eq(notes.status, "active"), liveNote()
      ));
    
    const startOfMonth = clock.now();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);
    
    const remindersSent = await db.select({ count: count() })
      .from(paymentReminders)
      .where(and(
        eq(paymentReminders.organizationId, orgId),
        eq(paymentReminders.status, "sent"),
        gte(paymentReminders.sentAt, startOfMonth)
      ));
    
    const stats = {
      totalActiveNotes: activeNotes.length,
      totalBalance: activeNotes.reduce((sum, n) => sum + Number(n.currentBalance || 0), 0),
      currentNotes: 0,
      earlyDelinquent: 0,
      delinquent: 0,
      seriouslyDelinquent: 0,
      defaultCandidates: 0,
      remindersSentThisMonth: remindersSent[0]?.count || 0,
      collectionsThisMonth: 0,
    };
    
    for (const note of activeNotes) {
      const delinquencyStatus = note.delinquencyStatus || "current";
      switch (delinquencyStatus) {
        case "current":
          stats.currentNotes++;
          break;
        case "early_delinquent":
          stats.earlyDelinquent++;
          break;
        case "delinquent":
          stats.delinquent++;
          break;
        case "seriously_delinquent":
          stats.seriouslyDelinquent++;
          break;
        case "default_candidate":
          stats.defaultCandidates++;
          stats.collectionsThisMonth++;
          break;
      }
    }
    
    return stats;
  },
};

export type PaymentRemindersRepo = typeof paymentRemindersRepo;
