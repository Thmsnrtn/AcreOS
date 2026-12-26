/**
 * Pax agent-investor desk and disclosure reads (agent_investor bar item (c)).
 *
 * The agent_investor vertical's family already had one Pax read, the
 * commission summary (commissionTools.ts). Two recorded surfaces the vertical
 * runs on had none, so Pax could not answer from them:
 *
 *   get_agent_own_book_decision — the latest decision the own-book desk
 *   (routes-agent-own-book-decision.ts) recorded under the `agent_investor`
 *   strategy pack for ONE property in this account, as frozen in
 *   `decision_snapshots`, with its cited `agent_own_book_valuation`
 *   scenario's figures and every input the estimate rested on, each with the
 *   origin the engine froze for it. When none is recorded it says so and
 *   forbids a reconstruction.
 *
 *   get_dual_agency_record — what the operator recorded on ONE deal about
 *   which book it sits in (own investment or client) and the dual-agency
 *   disclosure tracker (routes-deals.ts, migration 0226): the side the agent
 *   represented, the acknowledgement date the operator recorded and whether
 *   the operator recorded a reference to a disclosure document they produced
 *   elsewhere.
 *
 * WHAT THIS NEVER DOES (standing rules, not preferences):
 *  - Both are READS. They record nothing, sign nothing and send nothing.
 *  - The desk read is an ESTIMATE the engine reconciled from inputs the
 *    operator selected or provided. It is not a licensed valuation, and the
 *    engine fetched no comps and called no valuation provider; the read says
 *    so and never re-derives a figure.
 *  - The disclosure read is RECORD-ONLY, like the tracker it reads: AcreOS
 *    does not generate, send or e-sign a disclosure (legal signing is
 *    founder-restricted). An acknowledgement date is the operator's record,
 *    not a signature, and the read makes no determination about whether a
 *    disclosure was required, given or sufficient.
 *  - Neither returns a counterparty's identity or anyone's contact details.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument; every lookup is filtered by it, so another
 * account's property or deal reads exactly like one that does not exist.
 */
import { and, desc, eq } from "drizzle-orm";
import { deals, decisionSnapshots, scenarios } from "@shared/schema";
import type { ScenarioAssumption, ScenarioMetric } from "@shared/economics/scenario";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { liveDeal } from "../storage/liveBook";

export type AgentInvestorToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

/** String literals: the pack and engine the own-book desk records under. */
const OWN_BOOK_PACK = "agent_investor" as const;
const OWN_BOOK_ENGINE = "agent_own_book_valuation" as const;

const NOT_A_VALUATION =
  "The figures are an estimate the engine reconciled only from the comparable sales the operator selected and/or the AVM value the operator provided — not a licensed valuation. Nothing was fetched: no comps, no valuation provider.";

const DESK_NOT_COVERED =
  "It does not include any other account's decisions, a decision recorded under another strategy, client-book deals, comparable sales or valuations the operator did not provide, or any re-derivation of the frozen figures.";

const DISCLOSURE_NOT_COVERED =
  "It does not include any other account's deals, the disclosure document itself, a signature, or any determination of whether a disclosure was required, given or sufficient.";

const RECORD_ONLY =
  "Record only. Eighty Chains does not generate, send or e-sign dual-agency disclosures — legal signing is founder-restricted. The acknowledgement date is what the operator recorded, not a signature.";

function wholeNumber(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

/** The engine's own figures by id, read from its output — never recomputed here. */
function figuresByName(metrics: readonly ScenarioMetric[]) {
  const v = (id: string) => metrics.find((m) => m.id === id)?.value ?? null;
  return {
    estimatedValueCents: v("estimated_value"),
    estimatedValueLowCents: v("estimated_value_low"),
    estimatedValueHighCents: v("estimated_value_high"),
    maxAllowableOfferCents: v("max_allowable_offer"),
    expectedProfitAtAskCents: v("profit"),
  };
}

/** The latest decision the own-book desk recorded for ONE property in this account. */
export async function paxGetAgentOwnBookDecision(
  orgId: number,
  { property_id }: { property_id?: unknown },
): Promise<AgentInvestorToolOutcome> {
  const propertyId = wholeNumber(property_id);
  if (propertyId === null) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "Own-book decisions are recorded against a property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }

  const { db } = await import("../db");
  const [row] = await db
    .select()
    .from(decisionSnapshots)
    .where(
      and(
        eq(decisionSnapshots.organizationId, orgId),
        eq(decisionSnapshots.subjectType, "property"),
        eq(decisionSnapshots.subjectId, propertyId),
        eq(decisionSnapshots.strategyPackId, OWN_BOOK_PACK),
      ),
    )
    .orderBy(desc(decisionSnapshots.decidedAt), desc(decisionSnapshots.id))
    .limit(1);

  const coverage =
    "Coverage: this answer reads THIS account's recorded own-book (agent-investor) decisions only — the decision as frozen when it was made, on the inputs the operator gave. " +
    NOT_A_VALUATION;

  if (!row) {
    return {
      ok: true,
      data: {
        coverage,
        notCovered: DESK_NOT_COVERED,
        propertyId,
        decision: null,
        statement:
          "No own-book decision is recorded for this property in this account. " +
          "Say exactly that — do not reconstruct one from the property's numbers, a comp or a value in the conversation.",
      },
    };
  }

  const ref = (row.scenarios ?? []).find((s) => s.engineId === OWN_BOOK_ENGINE) ?? null;

  // The inputs live on the cited scenario (where they shaped the estimate); the
  // decision cites it rather than copying them. Read it inside this account only.
  let inputs: Array<Record<string, unknown>> | null = null;
  if (ref) {
    const [sc] = await db
      .select({ assumptions: scenarios.assumptions })
      .from(scenarios)
      .where(and(eq(scenarios.id, ref.scenarioId), eq(scenarios.organizationId, orgId)))
      .limit(1);
    if (sc) {
      inputs = ((sc.assumptions ?? []) as ScenarioAssumption[]).map((a) => ({
        key: a.key,
        value: a.value,
        unit: a.unit ?? null,
        origin: a.origin,
        // The engine freezes each provided input with origin "user" and each
        // figure it worked out with origin "derived". Reported as recorded.
        operatorProvided: a.origin === "user",
        basis: a.basis,
      }));
    }
  }

  return {
    ok: true,
    data: {
      coverage,
      notCovered: DESK_NOT_COVERED,
      propertyId,
      decision: {
        id: row.id,
        strategyPack: OWN_BOOK_PACK,
        kind: row.kind,
        choice: row.choice,
        rationale: row.rationale,
        decidedAt: row.decidedAt,
        reviewDueAt: row.reviewDueAt ?? null,
        scenario: ref
          ? {
              scenarioId: ref.scenarioId,
              engineId: ref.engineId,
              engineVersion: ref.engineVersion,
              label: ref.label,
              predicted: ref.predicted,
              ...figuresByName(ref.predicted ?? []),
            }
          : null,
        inputs,
        inputsStatement:
          inputs === null
            ? "The inputs behind this decision could not be read. Say so — do not restate comps or values from memory."
            : "Every input marked operatorProvided is the operator's own selection or statement, frozen with the decision. " + NOT_A_VALUATION,
      },
    },
  };
}

/** The book tag and the dual-agency disclosure tracker the operator recorded on ONE deal. */
export async function paxGetDualAgencyRecord(
  orgId: number,
  { deal_id }: { deal_id?: unknown },
): Promise<AgentInvestorToolOutcome> {
  const dealId = wholeNumber(deal_id);
  if (dealId === null) {
    return {
      ok: false,
      refusal: {
        what: "That is not a deal number",
        why: "Dual-agency records are kept on a deal in this account, by its number",
        unlock: "Ask me for your deals and use the number shown there",
      },
    };
  }

  const { db } = await import("../db");
  const [deal] = await db
    .select({
      id: deals.id,
      propertyId: deals.propertyId,
      dealBook: deals.dealBook,
      dualAgencySide: deals.dualAgencySide,
      disclosureAcknowledgedAt: deals.disclosureAcknowledgedAt,
      disclosureDocRef: deals.disclosureDocRef,
    })
    .from(deals)
    .where(and(eq(deals.id, dealId), eq(deals.organizationId, orgId), liveDeal()))
    .limit(1);

  if (!deal) {
    return {
      ok: false,
      refusal: {
        what: "No deal with that number is in this account",
        why: "It may have been removed, or the number came from another account's list",
        unlock: "Ask me for your deals and pick the one you mean",
      },
    };
  }

  // NULL is what a deal always was before the tag existed: the client book.
  // Only an explicit 'own_investment' tag puts it in the agent's own book.
  const book = deal.dealBook === "own_investment" ? "own_investment" : "client";
  const side = deal.dualAgencySide ?? null;
  const acknowledgedAt = deal.disclosureAcknowledgedAt ?? null;
  const docRef = deal.disclosureDocRef ?? null;
  const anyTracker = side !== null || acknowledgedAt !== null || docRef !== null;

  return {
    ok: true,
    data: {
      coverage:
        "Coverage: this answer reads what THIS account's operator recorded on this one deal — its book tag and the dual-agency disclosure tracker. " +
        RECORD_ONLY,
      notCovered: DISCLOSURE_NOT_COVERED,
      dealId: deal.id,
      propertyId: deal.propertyId ?? null,
      book,
      bookStatement:
        deal.dealBook === "own_investment"
          ? "Tagged as the agent's own investment."
          : deal.dealBook === "client"
            ? "Tagged as a client deal."
            : "Not tagged; an untagged deal is a client deal.",
      dualAgency: {
        sideRepresented: side,
        disclosureAcknowledgedAt: acknowledgedAt,
        disclosureDocumentReference: docRef,
      },
      statement: anyTracker
        ? "These are the operator's own records. Report each as recorded; a field left empty was not recorded — do not fill it in."
        : "No dual-agency disclosure is recorded on this deal. Say exactly that — it does not mean a disclosure was or was not needed or given.",
    },
  };
}

export function agentInvestorOutcomeToResult(o: AgentInvestorToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
