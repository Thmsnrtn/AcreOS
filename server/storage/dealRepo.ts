// Deals (CRUD + bulk + pagination + auto-checklist hook).
// Extracted from the god-class server/storage.ts.

import { and, asc, count, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import { sortColumnOf } from "./sortColumn";
import { omitProtectedFields } from "../utils/updatePayload";
import { db, withTransaction, type PrimaryDb } from "../db";
import {
  activityEvents, deals, properties,
  type Deal, type DealChecklistItem, type InsertDeal,
} from "@shared/schema";
import type { DatabaseStorage, PaginationOptions, PaginatedResult } from "../storage";
import { logger } from "../utils/logger";
import { publishDealLifecycle, recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import { recordCommissionOnClose } from "../services/dealCloseCommission";
import { endDealSigning } from "../services/esign/endDealSigning";
import { LIST_READ_CAP, capListRead } from "./listCap";

import { ADMINISTRATIVE_DEAL_STATUSES, OPENING_DEAL_STATUSES, isDealStatus, validateDealTransition } from "@shared/lifecycle/pipeline-status";
import { BECOMES_OWNED_ON_CLOSE } from "@shared/lifecycle/property-statuses";
import { clock } from "../utils/clock";
import { deleteDealsWhere } from "./deleteDeals";
import { assertOwnedReferences, dealReferences } from "./ownedReferences";
import { contractWasAssignedAway } from "./assignedAway";
import { settlePropertyOnSale } from "./saleAtClose";
import { changeSinceClose, record, recordParcelChange, sameDate, samePrice, type ParcelFields } from "./parcelAtClose";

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

/** One deal the closing gate stopped, with the required items still open on it. */
interface DealClosingBlock {
  dealId: number;
  openItems: string[];
}

/**
 * A close refused because required closing items are still open. The message
 * is the whole answer a customer reads, so it names what is missing and where
 * to finish it. Routes answer it 400 (`server/utils/dealWriteRefusal.ts`).
 */
export class DealClosingItemsOpenError extends Error {
  constructor(readonly blocked: DealClosingBlock[]) {
    super(closingBlockedSentence(blocked));
    this.name = "DealClosingItemsOpenError";
  }
}

/** Titles shown before the list is cut to "and N more" — it has to fit a toast. */
const NAMED_OPEN_ITEMS = 3;

export function closingBlockedSentence(blocked: DealClosingBlock[]): string {
  const [first] = blocked;
  const named = first.openItems.slice(0, NAMED_OPEN_ITEMS).join("; ");
  const more = first.openItems.length - NAMED_OPEN_ITEMS;
  const missing = `${named}${more > 0 ? `; and ${more} more` : ""}`;
  if (blocked.length === 1) {
    const it = first.openItems.length === 1 ? "it" : "them";
    return `Deal #${first.dealId} can't be closed yet. Still to do: ${missing}. Finish ${it} on the Tasks tab, or open the deal to close with ${it} open.`;
  }
  return `${blocked.length} of these deals can't be closed yet, so none were moved. Deal #${first.dealId} still needs: ${missing}. Finish the items on each deal's Tasks tab, or open a deal to close it with items open.`;
}

/**
 * THE closing gate: which of these deals still have required closing items
 * open. Every write that closes a deal passes it, because it runs inside the
 * repository's two status writers rather than in each caller. It used to run
 * only in PATCH /api/deals/:id/stage and on the deal page, so dragging a card
 * to Closed, swiping it, a bulk move, a workflow and Pax all closed a deal
 * with its wire check still open. What counts as open is `checkStageGate`'s
 * answer, the same one the deal page asks for.
 *
 * `voiceCallAI` asks it before writing (a call's other updates must still
 * land); everyone else lets the repository throw.
 */
export async function dealsBlockedFromClosing(
  storage: DatabaseStorage,
  organizationId: number,
  dealIds: number[],
): Promise<DealClosingBlock[]> {
  const blocked: DealClosingBlock[] = [];
  for (const dealId of dealIds) {
    const gate = await storage.checkStageGate(organizationId, dealId, "closed");
    if (gate.canAdvance) continue;
    blocked.push({ dealId, openItems: gate.incompleteItems.map((item: DealChecklistItem) => item.title) });
  }
  return blocked;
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
 * restricted to BECOMES_OWNED_ON_CLOSE (the pre-held statuses, plus the old
 * "available"/"closing" values the Properties page used to write; until
 * 2026-12-21 those rows stayed "available" after the purchase closed), so it
 * is atomic — a property
 * that has already moved on (owned / listed / sold) or belongs to another
 * org matches no row and is left exactly as it is.
 *
 * A contract assigned to a buyer closes too, but the buyer took title: that
 * parcel goes back to "prospect", as Pass leaves it, never to "owned". One the
 * wholesaler had marked "listed" goes back as well, unless it has a purchase
 * date, which says the organization did buy it.
 *
 * What it did is recorded (`parcelAtClose.ts`), moved or not, so an undo or an
 * assignment signed later can put back exactly this and nothing else.
 *
 * Returns the status the property moved to, or null when no row moved.
 */
async function settlePropertyOnAcquisitionClose(organizationId: number, propertyId: number, dealId: number): Promise<"owned" | "prospect" | null> {
  const next = (await contractWasAssignedAway(organizationId, dealId, propertyId)) ? "prospect" : "owned";
  const [was] = await db.select({ status: properties.status }).from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)));
  const preHeld = inArray(properties.status, [...BECOMES_OWNED_ON_CLOSE]);
  const rows = await db
    .update(properties)
    .set({ status: next, updatedAt: clock.now() })
    .where(
      and(
        eq(properties.id, propertyId),
        eq(properties.organizationId, organizationId),
        next === "owned" ? preHeld : or(preHeld, and(eq(properties.status, "listed"), isNull(properties.purchaseDate))),
      ),
    )
    .returning({ id: properties.id });
  if (was) {
    await recordParcelChange(organizationId, propertyId, {
      event: "closed", dealId, before: { status: was.status }, after: { status: rows.length > 0 ? next : was.status },
    });
  }
  if (rows.length === 0) return null;
  // Every property-status writer passes through the listing-withdrawal hook
  // (the soldLandIsWithdrawn census): a status change that ends the holding
  // withdraws the parcel's listings. "owned" IS held, so there it withdraws
  // nothing and runs so this writer honours the same rule as every other
  // (same pattern as services/tax/landExit.ts). Its failure must not
  // un-report a transition that already happened, so it is logged, not thrown.
  try {
    const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
    await withdrawListingsForUnheldProperty(organizationId, propertyId, next);
  } catch (err) {
    logger.warn(`[dealRepo] L-DEF-2 listing-withdrawal hook failed for property ${propertyId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return next;
}

/**
 * A closed acquisition says what the parcel cost and when it was bought, and
 * the property's own purchase price and date stayed blank, so profit had no
 * cost to subtract. Fill each one from the deal where it is blank. A figure
 * somebody entered is never overwritten. The price is the agreed price, never
 * the offer, and a closing date still ahead is a plan, not a purchase. A
 * contract assigned to a buyer was never a purchase, so it fills neither.
 *
 * `event`, as for a sale (`saleAtClose.ts`):
 *  - "closed": the deal closed now;
 *  - "filled": it had closed, and its price or date was given or corrected now.
 *    The property follows where it still holds what this deal wrote.
 *
 * The deal and its record are read under the property's lock, so of two
 * corrections at once the later one is what the property ends with.
 */
async function settlePurchaseFromDeal(organizationId: number, dealId: number, propertyId: number, event: "closed" | "filled"): Promise<void> {
  try {
    if (await contractWasAssignedAway(organizationId, dealId, propertyId)) return;
    await withTransaction(async (tx) => {
      const scope = and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId));
      const [now] = await tx
        .select({ purchasePrice: properties.purchasePrice, purchaseDate: properties.purchaseDate, soldDate: properties.soldDate })
        .from(properties).where(scope).for("update");
      const [deal] = await tx
        .select({ acceptedAmount: deals.acceptedAmount, closingDate: deals.closingDate })
        .from(deals)
        .where(and(eq(deals.id, dealId), eq(deals.organizationId, organizationId), eq(deals.propertyId, propertyId), eq(deals.status, "closed")));
      if (!now || !deal) return;
      const mine = event === "filled" ? (await changeSinceClose(organizationId, propertyId, dealId, tx))?.after : undefined;
      const price = deal.acceptedAmount && Number(deal.acceptedAmount) > 0 ? deal.acceptedAmount : null;
      const boughtOn = deal.closingDate && deal.closingDate.getTime() <= clock.now().getTime() ? deal.closingDate : null;

      const before: ParcelFields = {};
      const after: ParcelFields = {};
      if (price && !samePrice(now.purchasePrice, price) && (now.purchasePrice === null || samePrice(now.purchasePrice, mine?.purchasePrice))) {
        before.purchasePrice = now.purchasePrice;
        after.purchasePrice = price;
      }
      // Bought after it was sold is a mistake in one of the two: a date already there is kept.
      const afterSale = !!boughtOn && !!now.soldDate && boughtOn.getTime() > now.soldDate.getTime();
      if (boughtOn && !sameDate(now.purchaseDate, boughtOn.toISOString()) && (now.purchaseDate === null || (!afterSale && sameDate(now.purchaseDate, mine?.purchaseDate)))) {
        before.purchaseDate = now.purchaseDate?.toISOString() ?? null;
        after.purchaseDate = boughtOn.toISOString();
      }
      if (Object.keys(after).length === 0) return;
      await tx.update(properties)
        // An undefined field is not written.
        .set({ purchasePrice: after.purchasePrice ?? undefined, purchaseDate: after.purchaseDate ? boughtOn : undefined, updatedAt: clock.now() })
        .where(scope);
      await record(tx, organizationId, propertyId, { event: "filled", dealId, before, after });
    });
  } catch (err) {
    // The deal's own write already succeeded and must stand.
    logger.warn(`[dealRepo] could not set the purchase price or date of property ${propertyId} from deal ${dealId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** What one deal in a bulk stage move was agreed at, written with the move. */
export interface BulkDealDetails {
  id: number;
  acceptedAmount?: string | null;
  closingDate?: Date | null;
}

/**
 * The record of a deal closed with required closing items open: who closed it
 * and which items. Written on the closing write's own transaction, so the
 * override cannot happen without it. The items themselves are not touched —
 * nobody did them. The audit row is the record; the activity row is the same
 * fact where the customer reads it, on the deal's timeline.
 */
async function recordClosedWithOpenItems(
  storage: DatabaseStorage,
  tx: PrimaryDb,
  close: { organizationId: number; dealId: number; previousStage: string | null; userId: string; openItems: string[] },
): Promise<void> {
  const { organizationId, dealId, previousStage, userId, openItems } = close;
  await storage.createAuditLogEntry({
    organizationId,
    userId,
    action: "update",
    entityType: "deal",
    entityId: dealId,
    changes: { before: { status: previousStage }, after: { status: "closed" }, fields: ["status"] },
    metadata: { closedWithOpenItems: openItems },
  }, tx);
  const member = await storage.getTeamMember(organizationId, userId);
  const who = member?.displayName || member?.email || "A team member";
  await tx.insert(activityEvents).values({
    organizationId,
    entityType: "deal",
    entityId: dealId,
    eventType: "stage_changed",
    description: `${who} closed this deal with ${openItems.length} required closing ${openItems.length === 1 ? "item" : "items"} still open: ${openItems.join("; ")}.`,
    metadata: { ...(previousStage ? { previousStage } : {}), newStage: "closed" },
    userId,
  });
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
    // A past sale added from a file sold its property too; samples are not sales.
    if (newDeal?.status === "closed" && opts.source === "historical_import" && tx === db) await settlePropertyOnSale(newDeal.organizationId, newDeal, "imported");
    return newDeal;
  },

  async updateDeal(
    this: DatabaseStorage,
    id: number,
    updates: Partial<InsertDeal>,
    expectedUpdatedAt?: Date,
    organizationId?: number,
    opts: { backwardUndo?: boolean; actorUserId?: string | null; contractSignedAttestedBy?: string | null; closeWithOpenItems?: boolean } = {},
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

    let openAtClose: string[] = [];
    if (updates.status !== undefined && before) {
      const refusal = dealStatusRefusal(before.status, String(updates.status), opts);
      if (refusal) throw new DealTransitionRefusedError(id, refusal);
      // `closeWithOpenItems` is PATCH /stage's explicit `force`, nothing else,
      // and it needs a person to put on the record.
      if (updates.status === "closed" && before.status !== "closed") {
        const blocked = await dealsBlockedFromClosing(this, before.organizationId, [id]);
        if (blocked.length > 0 && !(opts.closeWithOpenItems && opts.actorUserId)) throw new DealClosingItemsOpenError(blocked);
        openAtClose = blocked[0]?.openItems ?? [];
      }
      // The check above read `before.status`; write only if it still holds.
      conditions.push(stageStillIs(before.status));
    }

    const write = async (tx: PrimaryDb) => {
      const [row] = await tx.update(deals)
        .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
        .where(and(...conditions))
        .returning();
      return row;
    };
    const actor = opts.actorUserId;
    const updated = before && actor && openAtClose.length > 0
      ? await withTransaction(async (tx) => {
          const row = await write(tx);
          if (row) {
            await recordClosedWithOpenItems(this, tx, {
              organizationId: before.organizationId, dealId: id, previousStage: before.status, userId: actor, openItems: openAtClose,
            });
          }
          return row;
        })
      : before && updates.status === "cancelled" && before.status !== "cancelled"
        ? await withTransaction(async (tx) => {
            const row = await write(tx);
            if (row) await endDealSigning(tx, before.organizationId, [id], "cancelled");
            return row;
          })
        : await write(db);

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
      // The agent's commission, here so a close by Pax, a workflow or the title
      // company is credited like one by hand. The helper gates the transition
      // and never throws.
      if (before) await recordCommissionOnClose(updated.organizationId, before.status, updated);

      if (updated.status === "closed" && updated.type === "acquisition" && updated.propertyId) {
        try {
          const movedTo = await settlePropertyOnAcquisitionClose(updated.organizationId, updated.propertyId, updated.id);
          if (movedTo) {
            logger.info(`[storage.updateDeal] L-DEF-2: acquisition deal ${updated.id} closed — property ${updated.propertyId} marked ${movedTo}`);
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

    // Closed now, or closed earlier and only now given its price or date, or corrected.
    if (
      updated?.status === "closed" && updated.type === "acquisition" && updated.propertyId &&
      (before?.status !== updated.status || updates.acceptedAmount !== undefined || updates.closingDate !== undefined)
    ) {
      await settlePurchaseFromDeal(updated.organizationId, updated.id, updated.propertyId, before?.status !== updated.status ? "closed" : "filled");
    }
    // A sale marks its property sold, the same way and at the same moments.
    if (before && updated?.status === "closed") {
      if (before.status !== "closed") await settlePropertyOnSale(updated.organizationId, updated, "closed");
      else if (updates.acceptedAmount !== undefined || updates.closingDate !== undefined) await settlePropertyOnSale(updated.organizationId, updated, "filled");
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
    await deleteDealsWhere(orgId, inArray(deals.id, ids));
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
    opts: { actorUserId?: string | null; details?: readonly BulkDealDetails[] } = {},
  ): Promise<number> {
    if (ids.length === 0) return 0;

    // Jarvis 2.1 (audit G2): a bulk stage move is N real transitions the brain
    // should see. Capture pre-images only when status is actually changing.
    // The pre-image is also what the state machine checks, so a failed read
    // fails the write — it used to degrade to "no events", which would now
    // mean "no check" (audit of 9ed61f4).
    let beforeRows: Array<{ id: number; status: string | null; acceptedAmount: string | null; offerAmount: string | null; closingDate: Date | null; propertyId: number | null; type: string | null }> = [];
    if (updates.status !== undefined) {
      beforeRows = await db
        .select({ id: deals.id, status: deals.status, acceptedAmount: deals.acceptedAmount, offerAmount: deals.offerAmount, closingDate: deals.closingDate, propertyId: deals.propertyId, type: deals.type })
        .from(deals)
        .where(and(eq(deals.organizationId, orgId), inArray(deals.id, ids)));
    }

    if (updates.status !== undefined) {
      for (const before of beforeRows) {
        const refusal = dealStatusRefusal(before.status, String(updates.status), {});
        if (refusal) throw new DealTransitionRefusedError(before.id, refusal);
      }
      if (updates.status === "closed") {
        const closing = beforeRows.filter((b) => b.status !== "closed").map((b) => b.id);
        const blocked = await dealsBlockedFromClosing(this, orgId, closing);
        if (blocked.length > 0) throw new DealClosingItemsOpenError(blocked);
      }
    }

    const agreedFor = (id: number): Omit<BulkDealDetails, "id"> => {
      const { acceptedAmount, closingDate } = opts.details?.find((d) => d.id === id) ?? {};
      return {
        ...(acceptedAmount !== undefined ? { acceptedAmount } : {}),
        ...(closingDate !== undefined ? { closingDate } : {}),
      };
    };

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
        // Each deal's own price and date, in the same transaction as its move.
        for (const row of written) {
          const agreed = agreedFor(row.id);
          if (Object.keys(agreed).length === 0) continue;
          await tx.update(deals).set(agreed).where(and(eq(deals.organizationId, orgId), eq(deals.id, row.id)));
        }
        if (updates.status === "cancelled") {
          await endDealSigning(tx as unknown as PrimaryDb, orgId, beforeRows.filter((b) => b.status !== "cancelled").map((b) => b.id), "cancelled");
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
      publishDealLifecycle(orgId, before, { ...before, ...updates, ...agreedFor(before.id), id: before.id });
      recordDealTransitionEvidence(orgId, before, { ...before, ...updates, ...agreedFor(before.id), id: before.id }, opts.actorUserId ?? null);
    }

    // L-DEF-2: a bulk move can close deals too — an acquisition closed here
    // holds its parcel exactly as a single close does (see updateDeal).
    if (updates.status === "closed") {
      for (const before of beforeRows) {
        if (before.status === "closed" || before.type !== "acquisition" || !before.propertyId) continue;
        try {
          await settlePropertyOnAcquisitionClose(orgId, before.propertyId, before.id);
        } catch (err) {
          logger.warn(`[storage.bulkUpdateDeals] L-DEF-2 property-owned transition failed for deal ${before.id} (property ${before.propertyId}): ${err instanceof Error ? err.message : String(err)}`);
        }
        await settlePurchaseFromDeal(orgId, before.id, before.propertyId, "closed");
      }

      // The agent's commission and the sold property, exactly as a single close
      // records them: after the move is saved, and only for a deal this call
      // closed, so a repeat of the same request adds nothing. One at a time: the
      // records are one list.
      const closedNow = new Map(beforeRows.filter((b) => b.status !== "closed").map((b) => [b.id, b.status]));
      try {
        for (const deal of await this.getDealsByIds(orgId, [...closedNow.keys()])) {
          await recordCommissionOnClose(orgId, closedNow.get(deal.id), deal);
          // Sales after the purchases above, so land bought and resold in one move ends up sold.
          await settlePropertyOnSale(orgId, deal, "closed");
        }
      } catch (err) {
        // The deals are closed; a failed read must not report that they are not.
        logger.warn(`[storage.bulkUpdateDeals] commissions and sold properties not recorded for ${closedNow.size} closed deal(s): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return writtenCount;
  },
};

export type DealRepo = typeof dealRepo;
