// Deals (CRUD + bulk + pagination + auto-checklist hook).
// Extracted from the god-class server/storage.ts.

import { and, asc, count, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { sortColumnOf } from "./sortColumn";
import { omitProtectedFields } from "../utils/updatePayload";
import { db, type PrimaryDb } from "../db";
import {
  deals, properties,
  type Deal, type InsertDeal,
} from "@shared/schema";
import type { DatabaseStorage, PaginationOptions, PaginatedResult } from "../storage";
import { logger } from "../utils/logger";
import { publishDealLifecycle, recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import { LIST_READ_CAP, capListRead } from "./listCap";

import { ADMINISTRATIVE_DEAL_STATUSES, OPENING_DEAL_STATUSES, isDealStatus, validateDealTransition } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { assertOwnedReferences, dealReferences } from "./ownedReferences";

/**
 * A deal status write the state machine refuses. Thrown by the repository —
 * the last line, where every status write passes (audit of 9ed61f4: PUT,
 * PATCH /stage and Pax update_deal each checked a copy of the table, or
 * nothing, and a deleted deal passed them all). Routes validate first and
 * answer 400, so a route that reaches this lost a race: the deal changed
 * stage between its check and the write. Routes answer it 409
 * (`server/utils/dealWriteRefusal.ts`, DEFECT-0276 (2)).
 */
export class DealTransitionRefusedError extends Error {
  constructor(readonly dealId: number, readonly refusal: string) {
    super(`Deal ${dealId}: ${refusal}`);
    this.name = "DealTransitionRefusedError";
  }
}

/**
 * The deal is no longer the row the caller read, so the write was not made
 * (DEFECT-0276 (2)). Two ways in: the caller named the version it read
 * (`expectedUpdatedAt`) and the row has moved on, or the write changes the
 * stage and another write changed the stage first. The second is a
 * compare-and-set on the stage the state machine checked: without it, two
 * concurrent moves could each be validated against the same old stage and
 * both be written. Routes answer it 409; it used to be a plain `Error` whose
 * text one route matched and every other route answered 500.
 */
export class DealVersionConflictError extends Error {
  constructor(readonly dealId: number) {
    super("This deal was changed by someone else after you opened it. Reload it and make your change again.");
    this.name = "DealVersionConflictError";
  }
}

/** The row's stage is still the one this write's check read (null-safe). */
function stageStillIs(status: string | null): SQL {
  return status === null ? isNull(deals.status) : eq(deals.status, status);
}

/**
 * The row is still the version the caller read. Compared at millisecond
 * precision: a version reaches a caller through JSON, which carries
 * milliseconds, while a row whose `updated_at` came from the column default
 * holds microseconds, so an exact compare would refuse every such row.
 * `updated_at` is a timestamp without zone holding UTC wall time (drizzle
 * writes `toISOString()`), so the ISO text is cast the same way.
 */
function versionStillIs(expectedUpdatedAt: Date): SQL {
  return sql`date_trunc('milliseconds', ${deals.updatedAt}) = ${expectedUpdatedAt.toISOString()}::timestamp`;
}

/** Ordinary creation cannot bypass escrow/close transitions. */
export class DealCreationRefusedError extends Error {
  constructor(status: string) {
    super(`Deal cannot be created at status "${status}"; use an opening stage or the historical import path`);
    this.name = "DealCreationRefusedError";
  }
}

/**
 * The state machine's verdict on a status write. `backwardUndo` is the bulk
 * undo's reverse move — it may go backwards (that is its purpose) but still
 * only to a real stage and never out of an administrative status.
 */
function dealStatusRefusal(current: string | null | undefined, next: string, opts: { backwardUndo?: boolean }): string | null {
  if (current === next) return null;
  if (opts.backwardUndo) {
    if (!isDealStatus(next)) return `"${next}" is not a valid deal status`;
    if ((ADMINISTRATIVE_DEAL_STATUSES as readonly string[]).includes(current ?? "")) return `A ${current} deal cannot change stage`;
    return null;
  }
  return validateDealTransition(current, next);
}

/**
 * Property statuses that mean "in the acquisition pipeline, not yet held".
 * When an acquisition closes, the org holds the parcel, so a property still
 * in one of these states becomes `owned`. A property already `owned`,
 * `listed` or `sold` is at or past held and is NEVER overwritten by a deal
 * close (same rule as the tax deed→land move in services/tax/landExit.ts).
 */
const PRE_HELD_PROPERTY_STATUSES = ["prospect", "due_diligence", "offer_sent", "under_contract"] as const;

/**
 * L-DEF-2 (Land journey walk 2026-11-18, Leg 6): closing an acquisition deal
 * never marked the parcel held — the property stayed `prospect`, and listing
 * create then refused it as "not held" (services/listability.ts) until the
 * operator separately PUT the property to `owned`. No surface connected the
 * two steps.
 *
 * The cure lives here, in the repository seam every deal status write passes
 * through (PUT /api/deals/:id, PATCH stage moves, Pax tools, title-chain
 * close, bulk moves), so no caller can close an acquisition and leave the
 * parcel behind. The transition is ONE conditional UPDATE: org-scoped, and
 * restricted to the pre-held statuses above, so it is atomic — a property
 * that has already moved on (owned / listed / sold) or belongs to another
 * org matches no row and is left exactly as it is.
 *
 * Returns true when a property row actually transitioned.
 */
async function markPropertyOwnedOnAcquisitionClose(organizationId: number, propertyId: number): Promise<boolean> {
  const rows = await db
    .update(properties)
    .set({ status: "owned", updatedAt: clock.now() })
    .where(
      and(
        eq(properties.id, propertyId),
        eq(properties.organizationId, organizationId),
        inArray(properties.status, [...PRE_HELD_PROPERTY_STATUSES]),
      ),
    )
    .returning({ id: properties.id });
  if (rows.length === 0) return false;
  // Every property-status writer passes through the listing-withdrawal hook
  // (the soldLandIsWithdrawn census): a status change that ends the holding
  // withdraws the parcel's listings. "owned" IS held, so this withdraws
  // nothing — it runs so this writer honours the same rule as every other
  // (same pattern as services/tax/landExit.ts). Its failure must not
  // un-report a transition that already happened, so it is logged, not thrown.
  try {
    const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
    await withdrawListingsForUnheldProperty(organizationId, propertyId, "owned");
  } catch (err) {
    logger.warn(`[dealRepo] L-DEF-2 listing-withdrawal hook failed for property ${propertyId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

export const dealRepo = {
  async getDeals(this: DatabaseStorage, orgId: number): Promise<Deal[]> {
    // Task 223: exclude soft-deleted deals from list queries
    // Audit F-10-2: loud cap — truncation past the cap is logged, not silent.
    const rows = await db.select().from(deals)
      .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])))
      .orderBy(desc(deals.createdAt))
      .limit(LIST_READ_CAP + 1);
    return capListRead(rows, LIST_READ_CAP, "getDeals", orgId);
  },

  async getDealsPaginated(this: DatabaseStorage, orgId: number, options: PaginationOptions, filters?: { book?: "client" | "own_investment"; type?: "acquisition" | "disposition" }): Promise<PaginatedResult<Deal>> {
    // agent_investor book filter (migration 0226). 'client' includes legacy-null
    // rows (a null book was always a client deal); 'own_investment' matches only
    // the explicitly tagged own-book deals.
    const bookClause =
      filters?.book === "own_investment"
        ? sql`${deals.dealBook} = 'own_investment'`
        : filters?.book === "client"
        ? sql`(${deals.dealBook} = 'client' OR ${deals.dealBook} IS NULL)`
        : undefined;
    const whereClause = and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]), bookClause, filters?.type ? eq(deals.type, filters.type) : undefined);
    const [{ count: total }] = await db.select({ count: count() }).from(deals).where(whereClause);
    const totalNum = Number(total);
    const totalPages = Math.max(1, Math.ceil(totalNum / options.pageSize));
    const offset = (options.page - 1) * options.pageSize;

    const sortColumn = sortColumnOf(deals, options.sortBy, deals.createdAt);
    const orderFn = options.sortOrder === "asc" ? asc : desc;

    const data = await db.select().from(deals)
      .where(whereClause)
      .orderBy(orderFn(sortColumn))
      .limit(options.pageSize)
      .offset(offset);

    return { data, total: totalNum, page: options.page, pageSize: options.pageSize, totalPages };
  },

  async getDeal(this: DatabaseStorage, orgId: number, id: number): Promise<Deal | undefined> {
    const [deal] = await db.select().from(deals)
      .where(and(eq(deals.organizationId, orgId), eq(deals.id, id)));
    return deal;
  },

  // organizationId is omitted from InsertDeal (set server-side) but the DB
  // column is NOT NULL — callers supply it, so it is required here.
  /**
   * @param tx  Executor for the INSERT. Defaults to the global handle; a
   *              caller inside `withTransaction` passes its `tx` so the write
   *              actually joins the transaction rather than opening a second
   *              connection beside it.
   */
  async createDeal(
    this: DatabaseStorage,
    deal: InsertDeal & { organizationId: number },
    tx: PrimaryDb = db,
    opts: { source?: "historical_import" | "sample_fixture" } = {},
  ): Promise<Deal> {
    const status = deal.status ?? "negotiating";
    // This context is passed by internal import/fixture callers, never copied
    // from the row or request body. It admits known historical stages, not
    // invented vocabulary, and does not manufacture close-transition evidence.
    const historical = opts.source === "historical_import" || opts.source === "sample_fixture";
    if (!isDealStatus(status) || (!historical && !(OPENING_DEAL_STATUSES as readonly string[]).includes(status))) {
      throw new DealCreationRefusedError(status);
    }
    // A deal may only point at its own organization's property (tenancy audit
    // TEN-3): search joins through it. Checked on the caller's executor, so a
    // property created earlier in the same transaction is seen.
    await assertOwnedReferences(deal.organizationId, dealReferences(deal), tx);
    const [newDeal] = await tx.insert(deals).values({ ...deal, status }).returning();
    // Jarvis 2.1 (audit G2): a new deal is a perception event. Fire-and-forget
    // — publishDealLifecycle never throws, so a mesh outage can't fail the create.
    //
    // ONLY WHEN THIS IS THE WHOLE WRITE. Inside a transaction the row is not
    // committed yet and the caller may still roll it back, so announcing here
    // would publish a deal that never existed. Transactional callers announce
    // after the transaction returns — routes-deals.ts does exactly that for
    // emitDealCreated already.
    if (newDeal && tx === db) publishDealLifecycle(newDeal.organizationId, null, newDeal);
    return newDeal;
  },

  async updateDeal(
    this: DatabaseStorage,
    id: number,
    updates: Partial<InsertDeal>,
    expectedUpdatedAt?: Date,
    organizationId?: number,
    opts: { backwardUndo?: boolean; actorUserId?: string | null; contractSignedAttestedBy?: string | null } = {},
  ): Promise<Deal> {
    // Task 219: Optimistic locking — if the caller provides an expectedUpdatedAt timestamp,
    // only apply the update when the row still has that timestamp (prevents lost-update
    // races between concurrent requests).
    const conditions: SQL[] = [eq(deals.id, id)];
    if (organizationId) conditions.push(eq(deals.organizationId, organizationId));
    if (expectedUpdatedAt) conditions.push(versionStillIs(expectedUpdatedAt));

    // Capture pre-update status so the post-update hook can tell
    // whether the status actually transitioned (vs. other field updates).
    const [before] = await db.select({ status: deals.status, propertyId: deals.propertyId, organizationId: deals.organizationId })
      .from(deals)
      .where(organizationId ? and(eq(deals.id, id), eq(deals.organizationId, organizationId)) : eq(deals.id, id));

    // Re-pointing a deal at a property: only its own organization's (TEN-3).
    if (before) await assertOwnedReferences(before.organizationId, dealReferences(updates));

    if (updates.status !== undefined && before) {
      const refusal = dealStatusRefusal(before.status, String(updates.status), opts);
      if (refusal) throw new DealTransitionRefusedError(id, refusal);
      // The check above read `before.status`; write only if it still holds.
      conditions.push(stageStillIs(before.status));
    }

    const [updated] = await db.update(deals)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();

    // The row was there when read and the write matched nothing: it moved on
    // (DEFECT-0276 (2)). A row that was never there still returns undefined.
    if (!updated && before) throw new DealVersionConflictError(id);

    // Autonomy hook: when a deal transitions to an actionable closing
    // status (accepted / under_contract / in_escrow) and no checklist
    // exists yet, generate one automatically. State-specific via
    // stateDocumentConfig. Keeps the closing workflow from getting
    // stuck on "who's supposed to create this checklist."
    if (updated && before?.status !== updated.status) {
      // Jarvis 2.1 (audit G2): every genuine stage transition is a perception
      // event (deal:updated, or deal:closed on won/lost). Fire-and-forget —
      // never fails the mutation. Requires a real pre-image: without one we
      // can't honestly claim a from→to transition, so we publish nothing.
      if (before) publishDealLifecycle(updated.organizationId, before, updated);
      // The transition's evidence (first offer made; a reopened sale
      // retracted) — here, where every status write passes.
      recordDealTransitionEvidence(updated.organizationId, before, updated, opts.actorUserId ?? null, opts.contractSignedAttestedBy ?? null);

      // L-DEF-2: an ACQUISITION deal reaching `closed` means the org now
      // holds the parcel — move a still-pre-held property to `owned` in the
      // same operation, so the exit leg (listing create's held check) works
      // without a separate manual property edit. The deal's CURRENT
      // property (DEFECT-0176's lesson: not the pre-update one) and the
      // deal's own org scope the write. A failure here must not un-commit
      // the deal close that already succeeded, so it is logged, not thrown —
      // the conditional update is a single statement, and the deal row
      // itself records that the close happened.
      if (updated.status === "closed" && updated.type === "acquisition" && updated.propertyId) {
        try {
          const transitioned = await markPropertyOwnedOnAcquisitionClose(updated.organizationId, updated.propertyId);
          if (transitioned) {
            logger.info(`[storage.updateDeal] L-DEF-2: acquisition deal ${updated.id} closed — property ${updated.propertyId} marked owned`);
          }
        } catch (err) {
          logger.warn(`[storage.updateDeal] L-DEF-2 property-owned transition failed for deal ${updated.id} (property ${updated.propertyId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const triggerStatuses = new Set(["accepted", "under_contract", "in_escrow"]);
      if (triggerStatuses.has(updated.status ?? "")) {
        // The deal's CURRENT property, org and closing date (DEFECT-0176):
        // this passed the pre-update property, so a deal corrected to a new
        // parcel generated the old parcel's state rules.
        void this._autoGenerateClosingChecklist(updated.id, updated.propertyId ?? null, updated.organizationId, updated.closingDate ?? null).catch((err) => {
          // Never let a hook failure break the primary update.
          logger.warn(`[storage.updateDeal] auto-checklist skipped: ${err?.message}`);
        });
      }
    }

    return updated;
  },

  /**
   * Fire-and-forget: generate a closing checklist if none exists.
   * Called from updateDeal's post-update hook on status transitions
   * into accepted / under_contract / in_escrow.
   * Underscore prefix preserves the pre-extraction "private" intent —
   * mixin methods cannot be physically marked `private`, but treat as such.
   */
  async _autoGenerateClosingChecklist(
    this: DatabaseStorage,
    dealId: number,
    propertyId: number | null,
    organizationId: number,
    closingDate: Date | null,
  ): Promise<void> {
    const existing = await this.getDealChecklist(organizationId, dealId);
    // A template-started checklist still needs the closing items
    // (DEFECT-0180); only a row that already holds them is done.
    if (existing?.items.some((i) => i.phase)) return;
    // No guessed facts (DEFECT-0176): this fell back to "TX" and a closing
    // date 30 days out, and the generator then returned that checklist
    // forever — due dates computed from a date nobody agreed and one state's
    // rules for another state's parcel. Without a real state and closing
    // date it now waits; POST /api/deals/:id/closing-checklist generates it
    // once those facts exist.
    let state: string | null = null;
    if (propertyId) {
      const [prop] = await db.select({ state: properties.state })
        .from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)))
        .limit(1);
      if (prop?.state && prop.state.length === 2) state = prop.state.toUpperCase();
    }
    if (!state || !closingDate) {
      logger.info(`[storage.updateDeal] closing checklist deferred for deal ${dealId}: ${!state ? "no property state" : "no closing date"} yet`);
      return;
    }
    const [dealRow] = await db.select({ analysisResults: deals.analysisResults })
      .from(deals)
      .where(and(eq(deals.id, dealId), eq(deals.organizationId, organizationId)))
      .limit(1);
    const { generateClosingChecklist, dealIsSellerFinanced } = await import("../services/closingChecklistGenerator");
    await generateClosingChecklist(dealId, state, closingDate, dealIsSellerFinanced(dealRow));
  },

  async bulkDeleteDeals(this: DatabaseStorage, orgId: number, ids: number[]): Promise<number> {
    // Task 223: Soft delete — set status='deleted' rather than hard-deleting
    if (ids.length === 0) return 0;
    // A deleted closed deal is not a sale: its recorded comp is retracted.
    const closedBefore = await db.select({ id: deals.id })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids), eq(deals.status, "closed")));
    await db.update(deals)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids)));
    for (const d of closedBefore) recordDealTransitionEvidence(orgId, { status: "closed" }, { id: d.id, status: "deleted" });
    return ids.length;
  },

  async getDealsByIds(this: DatabaseStorage, orgId: number, ids: number[]): Promise<Deal[]> {
    if (ids.length === 0) return [];
    return await db.select().from(deals)
      .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids)));
  },

  async bulkUpdateDeals(
    this: DatabaseStorage,
    orgId: number,
    ids: number[],
    updates: Partial<InsertDeal>,
    opts: { actorUserId?: string | null } = {},
  ): Promise<number> {
    if (ids.length === 0) return 0;

    // Jarvis 2.1 (audit G2): a bulk stage move is N real transitions the brain
    // should see. Capture pre-images only when status is actually changing.
    // The pre-image is also what the state machine checks, so a failed read
    // fails the write — it used to degrade to "no events", which would now
    // mean "no check" (audit of 9ed61f4).
    let beforeRows: Array<{ id: number; status: string | null; acceptedAmount: string | null; offerAmount: string | null; propertyId: number | null; type: string | null }> = [];
    if (updates.status !== undefined) {
      beforeRows = await db
        .select({ id: deals.id, status: deals.status, acceptedAmount: deals.acceptedAmount, offerAmount: deals.offerAmount, propertyId: deals.propertyId, type: deals.type })
        .from(deals)
        .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids)));
    }

    if (updates.status !== undefined) {
      for (const before of beforeRows) {
        const refusal = dealStatusRefusal(before.status, String(updates.status), {});
        if (refusal) throw new DealTransitionRefusedError(before.id, refusal);
      }
    }

    // What was written: under a stage move, the rows the compare-and-set
    // matched (it used to report every id asked for, found or not).
    let writtenCount = ids.length;
    if (updates.status !== undefined) {
      // Compare-and-set per row on the stage the state machine checked, all
      // or nothing: if any row changed stage since the read, no row is
      // written (DEFECT-0276 (2)). A row the read did not see (deleted, or
      // another org's) is written by neither branch, exactly as before.
      if (beforeRows.length === 0) return 0;
      writtenCount = await db.transaction(async (tx) => {
        const written = await tx.update(deals)
          .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
          .where(and(
            eq(deals.organizationId, orgId),
            or(...beforeRows.map((b) => and(eq(deals.id, b.id), stageStillIs(b.status)))),
          ))
          .returning({ id: deals.id });
        if (written.length !== beforeRows.length) {
          const seen = new Set(written.map((w) => w.id));
          const moved = beforeRows.find((b) => !seen.has(b.id));
          throw new DealVersionConflictError(moved?.id ?? beforeRows[0].id);
        }
        return written.length;
      });
    } else {
      await db.update(deals)
        .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
        .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids)));
    }

    for (const before of beforeRows) {
      if (before.status === updates.status) continue; // no transition
      publishDealLifecycle(orgId, before, { ...before, ...updates, id: before.id });
      recordDealTransitionEvidence(orgId, before, { ...before, ...updates, id: before.id }, opts.actorUserId ?? null);
    }

    // L-DEF-2: a bulk move can close deals too — an acquisition closed here
    // holds its parcel exactly as a single close does (see updateDeal).
    if (updates.status === "closed") {
      for (const before of beforeRows) {
        if (before.status === "closed" || before.type !== "acquisition" || !before.propertyId) continue;
        try {
          await markPropertyOwnedOnAcquisitionClose(orgId, before.propertyId);
        } catch (err) {
          logger.warn(`[storage.bulkUpdateDeals] L-DEF-2 property-owned transition failed for deal ${before.id} (property ${before.propertyId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return writtenCount;
  },
};

export type DealRepo = typeof dealRepo;
