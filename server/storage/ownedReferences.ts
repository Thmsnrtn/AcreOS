/**
 * A row may only point at rows of its own organization.
 *
 * Tenancy audit TEN-2 / TEN-3 (#1099): `notes.borrower_id`, `notes.property_id`,
 * `notes.originating_deal_id` and `deals.property_id` are single-column foreign
 * keys, so the database accepts an id belonging to ANOTHER organization, and the
 * create/update paths copied the id from the request body (or a Pax tool
 * argument) unchecked. Reports and search then joined through it: a note
 * pointing at another org's lead put that borrower's name, address and
 * decrypted TIN on this org's 1099; a deal pointing at another org's property
 * put its address in this org's search results.
 *
 * Every writer of those columns goes through the storage methods that call
 * this (createNote, updateNote, createDeal, updateDeal), so one check covers
 * routes, Pax tools, the support agent and jobs alike.
 */
import { and, eq } from "drizzle-orm";
import { db, type PrimaryDb } from "../db";
import { deals, leads, properties } from "@shared/schema";

const REFERENCE_TABLES = { leads, properties, deals } as const;
export type ReferenceTable = keyof typeof REFERENCE_TABLES;

/** The id names a row this organization does not hold (or no row at all). */
export class ForeignReferenceError extends Error {
  readonly status = 404;
  readonly code = "NOT_FOUND";
  /** The noun for Errors.notFound(res, resource). */
  get resource(): string {
    return REFERENCE_NOUN[this.table];
  }
  constructor(
    readonly field: string,
    readonly table: ReferenceTable,
    readonly referencedId: number,
  ) {
    // Says "not found", never "belongs to someone else": the caller learns
    // nothing about another organization's ids.
    super(`${REFERENCE_NOUN[table]} not found`);
    this.name = "ForeignReferenceError";
  }
}

const REFERENCE_NOUN: Record<ReferenceTable, string> = { leads: "Lead", properties: "Property", deals: "Deal" };

export interface OwnedReference {
  field: string;
  table: ReferenceTable;
  /** null / undefined = the reference is not being set; nothing to check. */
  id: number | null | undefined;
}

/**
 * Throws ForeignReferenceError for the first reference whose id is not a row of
 * `organizationId` in its table.
 */
export async function assertOwnedReferences(
  organizationId: number,
  refs: OwnedReference[],
  executor: PrimaryDb = db,
): Promise<void> {
  for (const ref of refs) {
    if (ref.id === null || ref.id === undefined) continue;
    const table = REFERENCE_TABLES[ref.table];
    const [row] = await executor
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.id, ref.id), eq(table.organizationId, organizationId)))
      .limit(1);
    if (!row) throw new ForeignReferenceError(ref.field, ref.table, ref.id);
  }
}

/** The note columns that point at another org-scoped row. */
export function noteReferences(n: { borrowerId?: number | null; propertyId?: number | null; originatingDealId?: number | null }): OwnedReference[] {
  return [
    { field: "borrowerId", table: "leads", id: n.borrowerId },
    { field: "propertyId", table: "properties", id: n.propertyId },
    { field: "originatingDealId", table: "deals", id: n.originatingDealId },
  ];
}

/** The deal columns that point at another org-scoped row. */
export function dealReferences(d: { propertyId?: number | null }): OwnedReference[] {
  return [{ field: "propertyId", table: "properties", id: d.propertyId }];
}
