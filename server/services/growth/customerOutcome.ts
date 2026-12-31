/**
 * Reads the REAL records behind the customer outcome metric
 * (shared/outcomes/customerOutcome.ts): closed, non-deleted deals; the
 * properties they closed on; what those properties' rehab projects recorded;
 * and which of them carry a seller-financed note. Nothing else feeds the number.
 */
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../../db";
import { deals, notes, organizations, properties } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import {
  aggregateCustomerOutcomes,
  computeCustomerOutcome,
  type CustomerOutcome,
  type OutcomeDealRecord,
  type PlatformOutcomeAggregate,
} from "@shared/outcomes/customerOutcome";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { realDeal } from "../onboarding/sampleFilters";
import { liveNote } from "../../storage/liveNotes";
import { liveDeal } from "../../storage/liveBook";
import { dealsAssignedAway } from "../../storage/assignedAway";
import { readRehabCosts } from "../../storage/rehabCosts";

/** The closed deals an organization's results are counted from. */
export async function closedDealsForOutcome(organizationId: number): Promise<OutcomeDealRecord[]> {
  const closedDeals = await db
    .select({
      id: deals.id,
      type: deals.type,
      propertyId: deals.propertyId,
      acceptedAmount: deals.acceptedAmount,
      closingCosts: deals.closingCosts,
      closingDate: deals.closingDate,
    })
    .from(deals)
    // Real records only: the "Try with sample data" book is not an outcome.
    .where(and(eq(deals.organizationId, organizationId), inArray(deals.status, [...CLOSED_DEAL_STATUSES]), liveDeal(), realDeal()));
  const assignedAway = await dealsAssignedAway(organizationId, closedDeals.filter((d) => d.type === "acquisition"));
  return closedDeals.map((d) => ({ ...d, assignedAway: assignedAway.has(d.id) }));
}

export async function customerOutcomeForOrg(organizationId: number): Promise<CustomerOutcome> {
  const closedDeals = await closedDealsForOutcome(organizationId);
  const propertyIds = Array.from(new Set(closedDeals.map((d) => d.propertyId)));
  const [props, noted, rehabs] = propertyIds.length
    ? await Promise.all([
        db
          .select({ id: properties.id, purchasePrice: properties.purchasePrice, soldPrice: properties.soldPrice })
          .from(properties)
          .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, propertyIds))),
        db
          .select({ propertyId: notes.propertyId })
          .from(notes)
          .where(and(eq(notes.organizationId, organizationId), inArray(notes.propertyId, propertyIds), liveNote())),
        readRehabCosts(organizationId),
      ])
    : [[], [], undefined];
  return computeCustomerOutcome({
    closedDeals,
    properties: props,
    ownerFinancedPropertyIds: noted.map((n) => n.propertyId).filter((x): x is number => x != null),
    rehabs,
  });
}

/**
 * The founder Letter's aggregate. Cross-organization by design (founder-only
 * route); computes each org's outcome with the SAME function the customer
 * sees, then sums — no organization id leaves this function.
 */
export async function platformCustomerOutcomes(): Promise<PlatformOutcomeAggregate> {
  const orgRows = await unscopedForPlatformOps("founder Letter: customer outcome totals across organizations, no org ids returned")
    .selectDistinct({ organizationId: deals.organizationId })
    .from(deals)
    // AcreOS's own (founder) orgs are not customers: their deals are not "customer outcomes".
    .innerJoin(organizations, and(eq(organizations.id, deals.organizationId), or(eq(organizations.isFounder, false), isNull(organizations.isFounder))))
    .where(and(inArray(deals.status, [...CLOSED_DEAL_STATUSES]), liveDeal(), realDeal()));
  const perOrg: CustomerOutcome[] = [];
  for (const r of orgRows) perOrg.push(await customerOutcomeForOrg(r.organizationId));
  return aggregateCustomerOutcomes(perOrg);
}
