import { eq } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { db, type PrimaryDb } from "../db";

/**
 * The org's IANA zone, or UTC when the column is somehow empty.
 *
 * `organizations.timezone` carries a column default, so the fallback is a
 * belt-and-braces path rather than a routine one — but it is UTC and not a
 * guessed US zone, because inventing a lender's locale on a filed tax figure is
 * the same class of mistake as inventing a note's grace period.
 */
export async function resolveOrgTimeZone(orgId: number, tx: PrimaryDb = db): Promise<string> {
  const [row] = await tx
    .select({ timezone: organizations.timezone })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return typeof row?.timezone === "string" && row.timezone ? row.timezone : "UTC";
}
