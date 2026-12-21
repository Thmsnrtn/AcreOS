/**
 * Deal lifecycle → event mesh (Jarvis 2.1 — deal-shaped perception, audit G2).
 *
 * The v12 event mesh has carried deal-lifecycle publisher methods since
 * Phase B, but nothing ever called them — deal-stage transitions were
 * invisible to the brain. This module is the single seam between the REAL
 * deal write paths (storage/dealRepo: createDeal / updateDeal /
 * bulkUpdateDeals — which every route, AI tool, workflow, and import
 * funnels through) and the mesh.
 *
 * Two rules, both load-bearing:
 *   1. `publishDealLifecycle` is FIRE-AND-FORGET and never throws (sync or
 *      async). A mesh outage can never fail a customer's deal mutation.
 *   2. `classifyDealMutation` is PURE and never invents a value. No status
 *      change → no event; a closed-lost deal gets no fabricated amount.
 *
 * Payloads are org-scoped ids/statuses/amounts only — the same shape the
 * mesh already carries for other business events. No customer PII.
 */
import { logger } from "../utils/logger";
import { eventMeshPublisher } from "./eventMeshPublisher";

/** The slice of a deal row the classifier needs. Duck-typed so the repo can
 * pass its own row shapes without importing Deal here. */
export interface DealLifecycleSnapshot {
  id: number;
  type?: string | null;
  status?: string | null;
  propertyId?: number | null;
  acceptedAmount?: string | number | null;
  offerAmount?: string | number | null;
}

export type DealLifecycleEvent =
  | { kind: "discovered"; payload: { dealId: number; type?: string; status?: string; propertyId?: number } }
  | { kind: "updated"; payload: { dealId: number; from: string; to: string } }
  | {
      kind: "closed";
      payload: { dealId: number; from: string; to: string; outcome: "won" | "lost"; amount?: number };
    };

/** Terminal statuses and what they honestly mean. `deleted` is the soft-delete
 * hygiene status, not a customer lifecycle stage — it never publishes. */
const CLOSED_OUTCOME: Record<string, "won" | "lost"> = {
  closed: "won",
  cancelled: "lost",
};

/**
 * Pure classification of a deal mutation into the mesh event it deserves
 * (or null for no event). `before === null` means the deal was just created.
 * Only genuine status transitions publish — field-only edits are not
 * lifecycle events.
 */
export function classifyDealMutation(
  before: { status?: string | null } | null,
  after: DealLifecycleSnapshot,
): DealLifecycleEvent | null {
  const to = after.status ?? "";

  if (before === null) {
    // Soft-deleted rows can't be "discovered"; everything else can.
    if (to === "deleted") return null;
    const payload: { dealId: number; type?: string; status?: string; propertyId?: number } = {
      dealId: after.id,
    };
    if (after.type) payload.type = after.type;
    if (to) payload.status = to;
    if (after.propertyId != null) payload.propertyId = after.propertyId;
    return { kind: "discovered", payload };
  }

  const from = before.status ?? "";
  if (from === to) return null; // not a stage transition
  if (to === "deleted") return null; // soft delete is hygiene, not lifecycle

  const outcome = CLOSED_OUTCOME[to];
  if (outcome) {
    const payload: { dealId: number; from: string; to: string; outcome: "won" | "lost"; amount?: number } = {
      dealId: after.id,
      from,
      to,
      outcome,
    };
    // Amount only when honestly known: a won deal's accepted amount (falling
    // back to the offer that was accepted). Never fabricated for lost deals.
    if (outcome === "won") {
      const amount = Number(after.acceptedAmount ?? after.offerAmount ?? NaN);
      if (Number.isFinite(amount) && amount > 0) payload.amount = amount;
    }
    return { kind: "closed", payload };
  }

  return { kind: "updated", payload: { dealId: after.id, from, to } };
}

/**
 * Fire-and-forget publish of the mesh event a mutation deserves. Synchronous
 * void return; all failure modes (classification, import, publish) are
 * swallowed with a warn log. NEVER let this fail the mutation that called it.
 */
export function publishDealLifecycle(
  orgId: number,
  before: { status?: string | null } | null,
  after: DealLifecycleSnapshot,
): void {
  try {
    const event = classifyDealMutation(before, after);
    if (!event) return;
    const publish =
      event.kind === "discovered"
        ? eventMeshPublisher.dealDiscovered(orgId, event.payload)
        : event.kind === "closed"
          ? eventMeshPublisher.dealClosed(orgId, event.payload)
          : eventMeshPublisher.dealUpdated(orgId, event.payload);
    void publish.catch((err) => {
      logger.warn(
        `[dealLifecycleEvents] mesh publish failed for deal ${after.id} (${event.kind}) — swallowed, mutation unaffected`,
        err instanceof Error ? err : undefined,
      );
    });
  } catch (err) {
    logger.warn(
      "[dealLifecycleEvents] lifecycle classification failed (swallowed)",
      err instanceof Error ? err : undefined,
    );
  }
}

/**
 * True when the deal hangs off a sample parcel — the "Try with sample data"
 * book (`sampleFilters.realDeal`). Anything that measures what the CUSTOMER
 * did must not count it. Imported lazily: this module sits under the deal
 * repository, and the seeder graph must not load with it.
 */
export async function isSampleLineageDeal(orgId: number, dealId: number): Promise<boolean> {
  const [{ db }, { deals }, { realDeal }, { and, eq, not }] = await Promise.all([
    import("../db"),
    import("@shared/schema"),
    import("./onboarding/sampleFilters"),
    import("drizzle-orm"),
  ]);
  const [row] = await db
    .select({ id: deals.id })
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), eq(deals.id, dealId), not(realDeal())))
    .limit(1);
  return row != null;
}

/**
 * The evidence a stage transition carries (quality directive 2026-09-29,
 * audits of e3debe0 and 224a5c0). It was recorded by one route, then beside
 * seven route-level emitters — while the undo, the bulk endpoint, workflows,
 * the agent, voice-call CRM updates, title closing and soft deletes changed
 * `deals.status` without it. It now runs where the status is written: the
 * deal repository (`updateDeal`, `bulkUpdateDeals`, the soft deletes), which
 * every status write goes through (pinned by
 * dealTransitionEvidenceEverywhere.test.ts).
 *
 *  - entering offer_sent is the first-offer activation signal (deduped per
 *    org by the activation table);
 *  - entering closed or cancelled records the outcome and, when its evidence
 *    rule admits it, the sale (dealCloseEvidence.ts, DEFECT-0244). That used
 *    to run in PUT /api/deals/:id only, so a close by advance-stage, a bulk
 *    move, Pax or a workflow was never recorded;
 *  - entering in_escrow emits deal.contract_signed when a signed document or
 *    the write's attestation evidences it (dealContractEvidence.ts,
 *    DEFECT-0276 (7)). That used to run in PUT /api/deals/:id only;
 *  - leaving closed — reopened, or deleted — retracts the sale the close
 *    recorded (marked an outlier, not deleted).
 *
 * Fire-and-forget: never throws into the write.
 */
export function recordDealTransitionEvidence(
  orgId: number,
  before: { status?: string | null } | null | undefined,
  after: { id: number; status?: string | null; offerAmount?: string | number | null },
  /** Who moved the deal, when a person did (DEFECT-0265 (2)); Pax passes the user it acts for; null for workflows, imports and system jobs. */
  actorUserId: string | null = null,
  /**
   * The operator who attested, on this write, that the purchase agreement is
   * signed outside AcreOS (DEFECT-0232). Only the deal page's escrow dialog
   * sends one; every other path relies on a signed document.
   */
  contractSignedAttestedBy: string | null = null,
): void {
  try {
    if (!before || (before.status ?? null) === (after.status ?? null)) return;
    const dealId = after.id;
    const swallowed = (what: string) => (err: unknown) =>
      logger.warn(`[dealLifecycleEvents] ${what} failed for deal ${dealId} (swallowed)`, err instanceof Error ? err : undefined);
    if (after.status === "offer_sent") {
      void (async () => {
        // A demo deal dragged to offer_sent is not the customer's first offer
        // (DEFECT-0265 (2)): sample deals hang off a SAMPLE- parcel.
        if (await isSampleLineageDeal(orgId, dealId)) return;
        const { recordActivationEventAsync } = await import("./activation");
        recordActivationEventAsync({
          orgId,
          userId: actorUserId,
          eventName: "first_offer_made",
          eventValue: { dealId, offerAmount: after.offerAmount ?? null },
        });
      })().catch(swallowed("first_offer_made"));
    }
    if (after.status === "closed" || after.status === "cancelled") {
      const outcome = after.status === "closed" ? ("closed_won" as const) : ("closed_lost" as const);
      void import("./dealCloseEvidence")
        .then(({ recordDealCloseEvidenceAsync }) => recordDealCloseEvidenceAsync(orgId, dealId, outcome))
        .catch(swallowed("close evidence"));
    }
    if (after.status === "in_escrow") {
      // DEFECT-0276 (7): entering escrow fires deal.contract_signed when the
      // agreement is evidenced — on every path, not only PUT.
      void import("./dealContractEvidence")
        .then(({ recordContractSignedOnEscrowEntry }) =>
          recordContractSignedOnEscrowEntry(orgId, before.status ?? null, dealId, contractSignedAttestedBy),
        )
        .catch(swallowed("contract evidence"));
    }
    if (before.status === "closed") {
      // A reopened deal is no longer a closed sale: its training label AND its
      // market-network contribution are retracted together (DEFECT-0235).
      void (async () => {
        const { retractClosedSale } = await import("./marketNetworkContributor");
        await retractClosedSale(orgId, dealId);
      })().catch(swallowed("reopen retraction"));
    }
  } catch (err) {
    logger.warn("[dealLifecycleEvents] transition evidence failed (swallowed)", err instanceof Error ? err : undefined);
  }
}
