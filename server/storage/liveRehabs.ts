/**
 * Which rehab projects a read means.
 *
 * A project is deleted by STATUS, as a property and a deal are: the database
 * keeps its status log, baselines, holding costs and change orders for good
 * (migrations 0306 and 0307), and a log row holds on to the project it is
 * about, so the project's own row stays. Starting a project on that property
 * again reuses it (rehabs_property_uk allows one per property).
 *
 *   - `liveRehab()`: not deleted. Any read of one project, and any read of
 *     what was spent, where a project outlives its property.
 *   - `currentRehab()`: not deleted, and its property isn't either. Any list,
 *     count or total that means "the projects I have".
 *
 * tests/unit/rehabReadersLeaveDeletedOnesOut.test.ts holds every server read
 * of the table to one of the two.
 */
import { sql, type AnyColumn, type SQL } from "drizzle-orm";
import { rehabs } from "@shared/schema";
import { livePropertyAs } from "./liveBook";

export const liveRehab = (): SQL => sql`${rehabs.status} <> 'deleted'`;

/** `currentRehab()` for raw SQL, against the `rehabs` row aliased `alias`. */
export function currentRehabAs(alias: string, organizationId: number): SQL {
  const r = sql.identifier(alias);
  return sql`(${r}.status <> 'deleted' AND EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = ${r}.property_id AND p.organization_id = ${organizationId} AND ${livePropertyAs("p")}
  ))`;
}

export const currentRehab = (organizationId: number): SQL => currentRehabAs("rehabs", organizationId);

/**
 * A log or baseline row, dated `at`, that belongs to this project and not to a
 * deleted one whose row it reuses.
 */
export const sinceDeleted = (at: AnyColumn, organizationId: number, rehabId: string): SQL => sql`${at} > COALESCE((
  SELECT MAX(gone.transitioned_at) FROM rehab_status_transitions gone
  WHERE gone.organization_id = ${organizationId} AND gone.rehab_id = ${rehabId} AND gone.to_status = 'deleted'
), '-infinity'::timestamptz)`;
