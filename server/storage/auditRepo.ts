// Audit log + data retention + TCPA compliance.
// Extracted from the god-class server/storage.ts.

import { and, desc, eq, sql, count, gte, lte, or, type SQL } from "drizzle-orm";
import { leadNotOptedOutSql } from "../services/leadContactability";
import { DEFAULT_GRANT_SOURCE, stampConsentForUpdate } from "../services/consentStamp";
import { db, type PrimaryDb } from "../db";
import { assertWritablePatch } from "../utils/patch";
import {
  auditLog, leads, deals, leadActivities,
  type AuditLogEntry, type InsertAuditLog,
  type Lead,
} from "@shared/schema";
import { orgHasActiveHold } from "../services/legalHold";
import { recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import type { DatabaseStorage } from "../storage";
import { clock } from "../utils/clock";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

export const auditRepo = {
  // Audit Log (20.1)
  // Kareem §1: every insert is chained via SHA-256 (see
  // server/utils/auditLogChain.ts). The chain function still returns the
  // canonical row shape, so callers see no API change.
  async createAuditLogEntry(
    this: DatabaseStorage,
    entry: InsertAuditLog,
    tx?: PrimaryDb,
  ): Promise<AuditLogEntry> {
    const { chainAndInsertAuditLog } = await import("../utils/auditLogChain");
    return await chainAndInsertAuditLog(entry, tx);
  },

  async getAuditLogs(this: DatabaseStorage, orgId: number, filters?: {
    action?: string;
    entityType?: string;
    entityId?: number;
    userId?: string;
    startDate?: Date;
    endDate?: Date;
    limit?: number;
    offset?: number;
  }): Promise<AuditLogEntry[]> {
    const conditions = [eq(auditLog.organizationId, orgId)];

    if (filters?.action) {
      conditions.push(eq(auditLog.action, filters.action));
    }
    if (filters?.entityType) {
      conditions.push(eq(auditLog.entityType, filters.entityType));
    }
    if (filters?.entityId !== undefined) {
      conditions.push(eq(auditLog.entityId, filters.entityId));
    }
    if (filters?.userId) {
      conditions.push(eq(auditLog.userId, filters.userId));
    }
    if (filters?.startDate) {
      conditions.push(gte(auditLog.createdAt, filters.startDate));
    }
    if (filters?.endDate) {
      conditions.push(lte(auditLog.createdAt, filters.endDate));
    }

    const limit = filters?.limit || 100;
    const offset = filters?.offset || 0;

    return await db.select().from(auditLog)
      .where(and(...conditions))
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(limit)
      .offset(offset);
  },

  async getAuditLogCount(this: DatabaseStorage, orgId: number, filters?: {
    action?: string;
    entityType?: string;
    startDate?: Date;
    endDate?: Date;
  }): Promise<number> {
    const conditions = [eq(auditLog.organizationId, orgId)];

    if (filters?.action) {
      conditions.push(eq(auditLog.action, filters.action));
    }
    if (filters?.entityType) {
      conditions.push(eq(auditLog.entityType, filters.entityType));
    }
    if (filters?.startDate) {
      conditions.push(gte(auditLog.createdAt, filters.startDate));
    }
    if (filters?.endDate) {
      conditions.push(lte(auditLog.createdAt, filters.endDate));
    }

    const [result] = await db.select({ count: count() }).from(auditLog)
      .where(and(...conditions));
    return result?.count || 0;
  },

  // Data Retention (20.3)
  // Phase 3 Week 11 — Legal-hold (FRCP 37(e)): every retention sweep below
  // short-circuits when an active legal hold exists for the org. We block at
  // the org granularity rather than per-row because: (1) retention is a
  // scheduled bulk operation where a held org should not have ANY automatic
  // delete fire, and (2) per-row scope filtering for org_wide holds collapses
  // to "skip all" anyway. Founder admin UI / DSAR fan-out remains the path
  // for surgical, hold-aware deletion.
  async purgeOldLeads(this: DatabaseStorage, orgId: number, beforeDate: Date): Promise<number> {
    if (await orgHasActiveHold(orgId)) return 0;
    const result = await db.delete(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        lte(leads.createdAt, beforeDate),
        eq(leads.status, "dead")
      ))
      .returning({ id: leads.id });
    return result.length;
  },

  async purgeOldDeals(this: DatabaseStorage, orgId: number, beforeDate: Date, status: string): Promise<number> {
    if (await orgHasActiveHold(orgId)) return 0;
    const result = await db.delete(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        lte(deals.createdAt, beforeDate),
        eq(deals.status, status)
      ))
      .returning({ id: deals.id });
    // A purged closed deal is not a sale: the comp its close recorded is
    // retracted, as for any deal leaving closed (audit of 7cc7345).
    for (const d of result) recordDealTransitionEvidence(orgId, { status }, { id: d.id, status: "deleted" });
    return result.length;
  },

  async purgeOldAuditLogs(this: DatabaseStorage, orgId: number, beforeDate: Date): Promise<number> {
    if (await orgHasActiveHold(orgId)) return 0;
    // Lens 13 / Kareem §1: naïve DELETE breaks the SHA-256 hash chain. Use
    // the seal-and-purge flow which writes a tamper-evident sealing row +
    // ledger entry before removing the underlying rows. The chain verifier
    // tolerates the documented gap by consulting `audit_log_purges`.
    const { sealAndPurgeAuditLogs } = await import("../utils/auditLogPurge");
    const result = await sealAndPurgeAuditLogs({
      organizationId: orgId,
      beforeDate,
    });
    return result.purgedCount;
  },

  async purgeOldCommunications(this: DatabaseStorage, orgId: number, beforeDate: Date): Promise<number> {
    if (await orgHasActiveHold(orgId)) return 0;
    const result = await db.delete(leadActivities)
      .where(and(
        eq(leadActivities.organizationId, orgId),
        lte(leadActivities.createdAt, beforeDate),
        or(
          eq(leadActivities.type, "communication_email"),
          eq(leadActivities.type, "communication_sms")
        )
      ))
      .returning({ id: leadActivities.id });
    return result.length;
  },

  // TCPA Compliance (20.2). Both lists name live leads only, the population
  // the compliance stats count (server/storage/tcpaConsentFigures.ts).
  async getLeadsWithoutConsent(this: DatabaseStorage, orgId: number, scope?: AssignedLeadScope): Promise<Lead[]> {
    return await db.select().from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        sql`${leads.deletedAt} IS NULL`,
        or(
          eq(leads.tcpaConsent, false),
          sql`${leads.tcpaConsent} IS NULL`
        ),
        inLeadScope(scope)
      ))
      .orderBy(desc(leads.createdAt));
  },

  async getLeadsOptedOut(this: DatabaseStorage, orgId: number, scope?: AssignedLeadScope): Promise<Lead[]> {
    return await db.select().from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        sql`${leads.deletedAt} IS NULL`,
        sql`NOT ${leadNotOptedOutSql()}`,
        inLeadScope(scope)
      ))
      .orderBy(desc(leads.optOutDate));
  },

  async updateLeadConsent(this: DatabaseStorage, leadId: number, consent: {
    tcpaConsent: boolean;
    consentSource?: string;
    optOutReason?: string;
  }, organizationId?: number): Promise<Lead> {
    const updates: Partial<Lead> = {
      tcpaConsent: consent.tcpaConsent,
      updatedAt: clock.now(),
    };
    let stamp: Record<string, SQL> = {};

    if (consent.tcpaConsent) {
      // Through the one consent stamp (consentStamp.ts): the date is the
      // server's, the source is vocabulary-checked ("manual" and other free
      // text become the default), and re-granting an already-consented lead
      // keeps the ORIGINAL date and source. This used to overwrite both on
      // every grant, with whatever string the client sent.
      const stamped = stampConsentForUpdate(
        { tcpaConsent: true, consentSource: consent.consentSource },
        DEFAULT_GRANT_SOURCE,
      );
      const { consentDate, consentSource } = stamped;
      if (!("tcpaConsent" in stamped) || !consentDate || !consentSource) {
        // A list-level source (an import, a vendor list) never grants consent.
        throw new Error(`"${consent.consentSource}" is a list-level source; it cannot grant consent`);
      }
      stamp = { consentDate: consentDate!, consentSource: consentSource! };
      updates.optOutDate = null;
      updates.optOutReason = null;
      updates.doNotContact = false;
    } else {
      // The FIRST opt-out date is kept (a second revocation does not move
      // the moment the person first said stop).
      stamp = { optOutDate: sql`COALESCE(${leads.optOutDate}, now())` };
      updates.optOutReason = consent.optOutReason;
      updates.doNotContact = true;
    }

    const conditions = [eq(leads.id, leadId)];
    if (organizationId) conditions.push(eq(leads.organizationId, organizationId));
    const [updated] = await db.update(leads)
      .set(assertWritablePatch({ ...updates, ...stamp }, "leads.updateLeadConsent"))
      .where(and(...conditions))
      .returning();
    return updated;
  },
};

export type AuditRepo = typeof auditRepo;
