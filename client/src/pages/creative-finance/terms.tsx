/**
 * Structure the terms — the creative_finance vertical's decision desk
 * (bar (b), Step 0 gap sheet creative_finance.md).
 *
 * Reached from the Creative finance module (creative_finance orgs only), not a
 * new door. The numbers come from the `creative_finance_terms` engine through
 * the shared preview: the wrap spread each month, the balloon, the interest
 * the wrap earns, and the spread through the balloon. Recording sends the same
 * nine terms to POST /api/creative-finance/decide, which recomputes them,
 * freezes the scenario and records the operator's call under the
 * creative_finance pack with the operator's own review date.
 *
 * The existing-loan figures are the operator's statement, recorded as such.
 * This desk makes no Dodd-Frank, ability-to-repay or other determination,
 * originates nothing and moves no money.
 */
import { useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { UnderwritingWorkbench } from "@/components/underwriting/UnderwritingWorkbench";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { CREATIVE_FINANCE_TERMS_FIELDS } from "@shared/economics/fields/creativeFinanceTerms";
import type { ScenarioMetric } from "@shared/economics/scenario";
import type { DecisionKind } from "@shared/decisions/snapshot";

function usd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `${cents < 0 ? "−" : ""}$${Math.abs(Math.round(cents / 100)).toLocaleString("en-US")}`;
}

function describeChoice(kind: DecisionKind, _inputs: Record<string, number | string>, metrics: ScenarioMetric[]): string {
  const spread = metrics.find((m) => m.id === "monthly_cash_flow")?.value;
  const profit = metrics.find((m) => m.id === "profit")?.value;
  const verb = kind === "pass" ? "Pass" : kind === "offer" ? "Offer" : "Finance";
  return `${verb} — wrap spread ${usd(spread)}/mo, ${usd(profit)} through the balloon on the stated terms`;
}

export default function CreativeFinanceTermsPage() {
  useDocumentTitle("Structure the terms");
  const params = new URLSearchParams(useSearch());
  const initial = Number(params.get("propertyId"));
  return (
    <PageShell label="Structure the terms">
      <div className="mx-auto max-w-3xl space-y-4 p-4">
        <div>
          <h1 className="text-xl font-semibold">Structure the terms</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Enter the wrap you are proposing and the existing loan as you know it. The engine shows
            the spread you keep each month and through the balloon. The existing-loan figures are
            recorded as your statement — Eighty Chains has not checked them with the servicer. This is
            arithmetic on terms, not a legal or lending determination. Record your call and pick
            when you'll know how it went.
          </p>
        </div>
        <UnderwritingWorkbench
          engineId="creative_finance_terms"
          fields={CREATIVE_FINANCE_TERMS_FIELDS}
          decideEndpoint="/api/creative-finance/decide"
          decideInputsKey="terms"
          kinds={["finance", "offer", "pass"]}
          headlineMetrics={["monthly_cash_flow", "profit", "balloon_amount", "total_interest", "total_cost"]}
          describeChoice={describeChoice}
          initialPropertyId={Number.isInteger(initial) && initial > 0 ? initial : null}
          testIdPrefix="underwrite-creative-finance"
        />
      </div>
    </PageShell>
  );
}
