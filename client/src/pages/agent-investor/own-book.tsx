/**
 * Own-book desk — the agent_investor vertical's decision desk (bar (b),
 * Step 0 gap sheet agent_investor.md, work item 5).
 *
 * Reached from the Deals door (agent_investor orgs only), not a new door. It
 * decides the agent's OWN purchase, never a client's. The numbers come from
 * the `agent_own_book_valuation` engine through the shared preview, valued
 * only from comps the operator selected and/or an AVM value they hold — this
 * page fetches no comp and no valuation. Recording sends the same inputs to
 * POST /api/agent-investor/own-book/decide, which recomputes them, freezes
 * the scenario and records the call under the agent_investor pack with the
 * operator's own review date, so the profit can later be graded.
 *
 * Records a decision; computes no commission, sends nothing, moves no money.
 */
import { useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { UnderwritingWorkbench } from "@/components/underwriting/UnderwritingWorkbench";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { AGENT_OWN_BOOK_VALUATION_FIELDS, withCompCount } from "@shared/economics/fields/agentOwnBookValuation";
import type { ScenarioMetric } from "@shared/economics/scenario";
import type { DecisionKind } from "@shared/decisions/snapshot";

function usd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `${cents < 0 ? "−" : ""}$${Math.abs(Math.round(cents / 100)).toLocaleString("en-US")}`;
}

function describeChoice(kind: DecisionKind, _inputs: Record<string, number | string>, metrics: ScenarioMetric[]): string {
  const value = metrics.find((m) => m.id === "estimated_value")?.value;
  const mao = metrics.find((m) => m.id === "max_allowable_offer")?.value;
  const verb = kind === "pass" ? "Pass" : kind === "offer" ? "Offer" : "Acquire";
  return `${verb} for my own book — estimated value ${usd(value)}, most I'd offer ${usd(mao)}`;
}

export default function AgentOwnBookPage() {
  useDocumentTitle("Own-book desk");
  const params = new URLSearchParams(useSearch());
  const initial = Number(params.get("propertyId"));
  return (
    <PageShell label="Own-book desk">
      <div className="mx-auto max-w-3xl space-y-4 p-4">
        <div>
          <h1 className="text-xl font-semibold">Own-book desk</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            For a property you would buy yourself, not for a client. Enter the comps you selected
            and/or an AVM value you hold, the asking price and your own margin. The value is an
            estimate from exactly what you entered — nothing is fetched. Record your call and pick
            when you'll know how it went.
          </p>
        </div>
        <UnderwritingWorkbench
          engineId="agent_own_book_valuation"
          fields={AGENT_OWN_BOOK_VALUATION_FIELDS}
          completeInputs={withCompCount}
          decideEndpoint="/api/agent-investor/own-book/decide"
          kinds={["acquire", "offer", "pass"]}
          headlineMetrics={["estimated_value", "max_allowable_offer", "profit", "estimated_value_low", "estimated_value_high"]}
          describeChoice={describeChoice}
          initialPropertyId={Number.isInteger(initial) && initial > 0 ? initial : null}
          testIdPrefix="underwrite-agent-own-book"
        />
      </div>
    </PageShell>
  );
}
