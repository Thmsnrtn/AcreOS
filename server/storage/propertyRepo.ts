// Properties.
// Extracted from the god-class server/storage.ts.

import { and, desc, asc, eq, sql, count, inArray, ilike, ne, or, type SQL } from "drizzle-orm";
import { sortColumnOf } from "./sortColumn";
import { omitProtectedFields } from "../utils/updatePayload";
import { assertWritableLandStatus } from "../utils/landStatus";
import { assertParentParcelInOrganization, assertParentParcelSharesOrganization } from "../utils/parentParcel";
import { db } from "../db";
import {
  properties, deals, dueDiligenceChecklists,
  type Property, type InsertProperty,
} from "@shared/schema";
import { assertNotUnderLegalHold } from "../services/legalHold";
import { recordDealTransitionEvidence } from "../services/dealLifecycleEvents";
import type { DatabaseStorage, PaginationOptions, PaginatedResult } from "../storage";
import { LIST_READ_CAP, capListRead } from "./listCap";
import { clock } from "../utils/clock";
import { savedData } from "./paxNotes";
import { leadPaintFlagForYear } from "@shared/rental/leadPaint";
import { checklistProgress, reopenPointLookups, type DiligenceItem } from "@shared/diligence/checklistLookups";
import { apnMatches, apnSearchKey } from "@shared/parcel/apnSearch";

/** Search / lookup filters for the paginated property list (DEFECT-0168). */
interface PropertyListFilters {
  q?: string;
  ids?: number[];
  sellerIds?: number[];
  excludeStatus?: string;
}

/**
 * The lead-paint flag is derived from the year built, and the lease gate trusts
 * it over the year, so a corrected year has to correct the flag with it.
 */
function withLeadPaintFlag(updates: Partial<InsertProperty>): Partial<InsertProperty> {
  return updates.yearBuilt === undefined || updates.requiresLeadPaintDisclosure !== undefined
    ? updates
    : { ...updates, requiresLeadPaintDisclosure: leadPaintFlagForYear(updates.yearBuilt) };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Numeric columns come back as text: "30.10" and "30.1" are one place. */
const sameCoordinate = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Number(a) === Number(b));

/** The flood, wetlands, soil and EPA checks were about the old point: they need a check again. */
async function reopenChecklistForNewLocation(tx: Tx, organizationId: number, propertyId: number): Promise<void> {
  const checklists = await tx.select().from(dueDiligenceChecklists)
    .where(and(eq(dueDiligenceChecklists.organizationId, organizationId), eq(dueDiligenceChecklists.propertyId, propertyId)))
    .for("update");
  for (const checklist of checklists) {
    const items: DiligenceItem[] = checklist.items ?? [];
    const next = reopenPointLookups(items);
    if (next === items) continue;
    const { percent } = checklistProgress(next);
    await tx.update(dueDiligenceChecklists)
      .set({
        items: [...next],
        completedPercent: percent,
        ...(checklist.status === "completed" && percent < 100 ? { status: "in_progress", completedAt: null } : {}),
        updatedAt: clock.now(),
      })
      .where(and(eq(dueDiligenceChecklists.id, checklist.id), eq(dueDiligenceChecklists.organizationId, organizationId)));
  }
}

/** A lot marked sold keeps what it cost that day (services/subdivision/lotCosts.ts). */
async function lotsSelling(orgId: number, ids: number[], status: unknown): Promise<(() => Promise<void>) | null> {
  if (status !== "sold") return null;
  const { lotsBeingSold } = await import("../services/subdivision/lotCosts");
  return lotsBeingSold(orgId, ids, status);
}

export const propertyRepo = {
  async getProperties(this: DatabaseStorage, orgId: number): Promise<Property[]> {
    // Task 223: exclude soft-deleted properties from list queries
    // Audit F-10-2: loud cap — truncation past the cap is logged, not silent.
    const rows = await db.select().from(properties)
      .where(and(eq(properties.organizationId, orgId), sql`${properties.status} != 'deleted'`))
      .orderBy(desc(properties.createdAt))
      .limit(LIST_READ_CAP + 1);
    return capListRead(rows, LIST_READ_CAP, "getProperties", orgId);
  },

  async getPropertiesPaginated(
    this: DatabaseStorage,
    orgId: number,
    options: PaginationOptions,
    filters?: PropertyListFilters,
  ): Promise<PaginatedResult<Property>> {
    const q = filters?.q?.trim();
    const like = q ? `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%` : null;
    const apnKey = q ? apnSearchKey(q) : null;
    const whereClause = and(
      eq(properties.organizationId, orgId),
      sql`${properties.status} != 'deleted'`,
      like
        ? or(
            ilike(properties.apn, like),
            ilike(properties.county, like),
            ilike(properties.state, like),
            ilike(properties.address, like),
            ilike(properties.city, like),
            ilike(properties.zip, like),
            apnKey ? apnMatches(properties.apn, apnKey) : undefined,
          )
        : undefined,
      filters?.ids ? (filters.ids.length > 0 ? inArray(properties.id, filters.ids) : sql`false`) : undefined,
      filters?.sellerIds
        ? filters.sellerIds.length > 0
          ? inArray(properties.sellerId, filters.sellerIds)
          : sql`false`
        : undefined,
      filters?.excludeStatus ? ne(properties.status, filters.excludeStatus) : undefined,
    );
    const [{ count: total }] = await db.select({ count: count() }).from(properties).where(and(eq(properties.organizationId, orgId), whereClause));
    const totalNum = Number(total);
    const totalPages = Math.max(1, Math.ceil(totalNum / options.pageSize));
    const offset = (options.page - 1) * options.pageSize;

    const sortColumn = sortColumnOf(properties, options.sortBy, properties.createdAt);
    const orderFn = options.sortOrder === "asc" ? asc : desc;

    const data = await db.select().from(properties)
      .where(and(eq(properties.organizationId, orgId), whereClause))
      .orderBy(orderFn(sortColumn))
      .limit(options.pageSize)
      .offset(offset);

    return { data, total: totalNum, page: options.page, pageSize: options.pageSize, totalPages };
  },

  async getProperty(this: DatabaseStorage, orgId: number, id: number): Promise<Property | undefined> {
    const [property] = await db.select().from(properties)
      .where(and(eq(properties.organizationId, orgId), eq(properties.id, id)));
    return property;
  },

  // organizationId is omitted from InsertProperty (set server-side) but the DB
  // column is NOT NULL — callers supply it, so it is required here.
  async createProperty(this: DatabaseStorage, property: InsertProperty & { organizationId: number }): Promise<Property> {
    assertWritableLandStatus(property);
    await assertParentParcelInOrganization(property, property.organizationId);
    const [newProperty] = await db.insert(properties).values(property).returning();
    await this.logActivity({
      organizationId: property.organizationId,
      action: "created",
      entityType: "property",
      entityId: newProperty.id,
      description: `Property ${newProperty.apn} created`,
    });
    return newProperty;
  },

  async updateProperty(this: DatabaseStorage, id: number, updates: Partial<InsertProperty>, organizationId?: number): Promise<Property> {
    assertWritableLandStatus(updates);
    // The parent must share the row's organization; without a caller-given
    // organization, the row's own is the one it must share.
    if (organizationId) await assertParentParcelInOrganization(updates, organizationId);
    else await assertParentParcelSharesOrganization(updates, id);
    const conditions = [eq(properties.id, id)];
    if (organizationId) conditions.push(eq(properties.organizationId, organizationId));
    // `dueDiligenceData` is one JSON column holding several things. A caller
    // sends the keys it changed; the database keeps the rest, read as the row is
    // now, so what someone else saved a moment ago stays.
    const facts = updates.dueDiligenceData;
    const keepOtherFacts = facts && typeof facts === "object"
      ? { dueDiligenceData: sql`${savedData} || ${JSON.stringify(facts)}::jsonb` }
      : {};
    const write = async (on: Pick<Tx, "update">) => (await on.update(properties)
      .set({ ...omitProtectedFields(withLeadPaintFlag(updates)), ...keepOtherFacts, updatedAt: clock.now() })
      .where(and(...conditions))
      .returning())[0];
    const keepSaleCosts = organizationId ? await lotsSelling(organizationId, [id], updates.status) : null;
    const updated = updates.latitude === undefined && updates.longitude === undefined
      ? await write(db)
      : await db.transaction(async (tx) => {
          const [before] = await tx.select({ latitude: properties.latitude, longitude: properties.longitude })
            .from(properties).where(and(...conditions)).for("update");
          const after = await write(tx);
          if (before && after && !(sameCoordinate(before.latitude, after.latitude) && sameCoordinate(before.longitude, after.longitude))) {
            await reopenChecklistForNewLocation(tx, after.organizationId, after.id);
            // So is everything looked up about the old point, unless this write brings its own.
            if (updates.enrichmentData === undefined && after.enrichmentData !== null) {
              const gone = { enrichmentData: null, enrichmentStatus: null, enrichedAt: null };
              await tx.update(properties).set(gone).where(and(eq(properties.id, after.id), eq(properties.organizationId, after.organizationId)));
              return { ...after, ...gone };
            }
          }
          return after;
        });
    if (updated) await keepSaleCosts?.();
    // Land that is no longer held comes off the market (DEFECT-0181).
    if (updated && updates.status !== undefined) {
      const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
      await withdrawListingsForUnheldProperty(updated.organizationId, updated.id, updated.status);
    }
    return updated;
  },

  async deleteProperty(
    this: DatabaseStorage,
    id: number,
    organizationId?: number,
    options?: { cascadeDeals?: boolean },
  ): Promise<void> {
    // Task 223: Soft delete — set status='deleted' on the property (and cascade soft-delete
    // dependent deals) so records are preserved for audit purposes.
    // Legal-hold (Phase 3 Week 11): blocks even soft-delete while a hold covers
    // the property (org_wide or property_specific).
    // `cascadeDeals: false` is the sample-clear path's opt-out (TAX-03): it has
    // already soft-deleted the recorded sample deals itself via bulkDeleteDeals,
    // and every other deal on the parcel is the customer's — deleting the sample
    // parcel must not take them with it. Every other caller keeps the cascade.
    if (organizationId !== undefined) {
      await assertNotUnderLegalHold(organizationId, "property", id);
    }
    const conditions = [eq(properties.id, id)];
    if (organizationId) conditions.push(eq(properties.organizationId, organizationId));
    await db.update(properties)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(...conditions));
    if (organizationId !== undefined) {
      const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
      await withdrawListingsForUnheldProperty(organizationId, id, "deleted");
    }
    if (options?.cascadeDeals === false) return;
    // Soft-delete any deals tied to this property so they also disappear from list views
    const dealConditions: SQL[] = [eq(deals.propertyId, id)];
    if (organizationId) dealConditions.push(eq(deals.organizationId, organizationId));
    // A deleted closed deal is not a sale: its recorded comp is retracted.
    const closedBefore = await db.select({ id: deals.id, organizationId: deals.organizationId })
      .from(deals)
      .where(and(...dealConditions, eq(deals.status, "closed")));
    await db.update(deals)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(...dealConditions));
    for (const d of closedBefore) {
      recordDealTransitionEvidence(d.organizationId, { status: "closed" }, { id: d.id, status: "deleted" });
    }
  },

  async getPropertyCount(this: DatabaseStorage, orgId: number): Promise<number> {
    const [result] = await db.select({ count: count() }).from(properties).where(eq(properties.organizationId, orgId));
    return result?.count || 0;
  },

  async bulkDeleteProperties(this: DatabaseStorage, orgId: number, ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    // Only this org's own properties (DEFECT-0183). This HARD-deleted
    // diligence rows, listings and deals by the request's ids with no org
    // predicate before the org-scoped property delete — so another tenant's
    // property id deleted that tenant's deals and listings — and it skipped
    // the legal-hold check. It now does exactly what the single delete does
    // (soft delete, legal hold, listings withdrawn), for owned ids only.
    const owned = (
      await db.select({ id: properties.id })
        .from(properties)
        .where(and(eq(properties.organizationId, orgId), inArray(properties.id, ids), ne(properties.status, "deleted")))
    ).map((r) => r.id);
    if (owned.length === 0) return 0;
    for (const id of owned) await assertNotUnderLegalHold(orgId, "property", id);
    await db.update(properties)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(properties.organizationId, orgId), inArray(properties.id, owned)));
    const closedBefore = await db.select({ id: deals.id })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), inArray(deals.propertyId, owned), eq(deals.status, "closed")));
    await db.update(deals)
      .set({ status: "deleted", updatedAt: clock.now() })
      .where(and(eq(deals.organizationId, orgId), inArray(deals.propertyId, owned)));
    for (const d of closedBefore) recordDealTransitionEvidence(orgId, { status: "closed" }, { id: d.id, status: "deleted" });
    const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
    for (const id of owned) await withdrawListingsForUnheldProperty(orgId, id, "deleted");
    return owned.length;
  },

  async bulkUpdateProperties(this: DatabaseStorage, orgId: number, ids: number[], updates: Partial<InsertProperty>): Promise<number> {
    if (ids.length === 0) return 0;
    assertWritableLandStatus(updates);
    await assertParentParcelInOrganization(updates, orgId);
    const keepSaleCosts = await lotsSelling(orgId, ids, updates.status);
    const updated = await db.update(properties)
      .set({ ...omitProtectedFields(withLeadPaintFlag(updates)), updatedAt: clock.now() })
      .where(and(eq(properties.organizationId, orgId), inArray(properties.id, ids)))
      .returning({ id: properties.id, status: properties.status });
    await keepSaleCosts?.();
    // A bulk status change that ends the holding withdraws the listings
    // (DEFECT-0181 audit: this path left sold land live).
    if (updates.status !== undefined) {
      const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
      for (const p of updated) await withdrawListingsForUnheldProperty(orgId, p.id, p.status);
    }
    return updated.length;
  },
};

export type PropertyRepo = typeof propertyRepo;
