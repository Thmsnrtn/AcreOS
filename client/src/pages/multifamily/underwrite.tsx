/**
 * Underwrite the building — the multifamily vertical's decision desk
 * (Step 0 gap sheet multifamily.md, work items 2+3, bar (b)).
 *
 * Reached from the Rentals module (multifamily orgs), not a new door. The
 * numbers come from the `multifamily_noi` engine: the rent actually
 * collected, the valuation with its basis stated, and operating expenses
 * MEASURED from the chosen property's own expense records — derived by
 * the server, never typed here. Recording freezes them and the operator's
 * call under the multifamily pack, with the operator's own review date
 * (POST /api/multifamily/underwrite), so the outcome can later be graded
 * against what the building actually did.
 *
 * The preview is desk-scoped for the same reason: the shared workbench
 * preview can only run what the client sends, and a measured expense is
 * not the client's to send. The desk previews through
 * POST /api/multifamily/preview, which derives measured op-ex from the
 * ledger exactly as the decision route does — what is shown is what a
 * recording freezes.
 *
 * This desk underwrites NOI only — it makes no coverage claim, and none
 * is shown unless a debt payment was entered and the engine computed it.
 * With expenses unmeasured, a commercial building returns no NOI and the
 * desk shows that rather than a figure built on an assumed expense.
 */
import { useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { UnderwritingWorkbench } from "@/components/underwriting/UnderwritingWorkbench";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { MULTIFAMILY_NOI_FIELDS } from "@shared/economics/fields/multifamilyNoi";
import type { ScenarioMetric } from "@shared/economics/scenario";
import type { DecisionKind } from "@shared/decisions/snapshot";

function usd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `${cents < 0 ? "−" : ""}$${Math.abs(Math.round(cents / 100)).toLocaleString("en-US")}`;
}

function describeChoice(kind: DecisionKind, _inputs: Record<string, number | string>, metrics: ScenarioMetric[]): string {
  const noi = metrics.find((m) => m.id === "annual_noi")?.value;
  const cap = metrics.find((m) => m.id === "cap_rate")?.value;
  const capText = cap === null || cap === undefined ? "" : ` at a ${(cap * 100).toFixed(2)}% cap rate`;
  const verb = kind === "pass" ? "Pass" : kind === "hold" ? "Hold" : kind === "offer" ? "Offer" : "Acquire";
  if (noi === null || noi === undefined) {
    return `${verb} — no NOI on these figures: expenses are unmeasured`;
  }
  return `${verb} — NOI ${usd(noi)}/yr${capText} on the recorded figures`;
}

export default function MultifamilyUnderwritePage() {
  useDocumentTitle("Underwrite the building");
  const params = new URLSearchParams(useSearch());
  const initial = Number(params.get("propertyId"));
  return (
    <PageShell label="Underwrite the building">
      <div className="mx-auto max-w-3xl space-y-4 p-4">
        <div>
          <h1 className="text-xl font-semibold">Underwrite the building</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Start from the rent the building actually collects and the value you are measuring
            it against, with the value's basis stated. Operating expenses are measured from the
            property's own expense records by the server — they are never typed here, and
            unmeasured, a commercial building shows no NOI rather than an assumed one. Record
            your call and pick when you'll know how it went.
          </p>
        </div>
        <UnderwritingWorkbench
          engineId="multifamily_noi"
          fields={MULTIFAMILY_NOI_FIELDS}
          decideEndpoint="/api/multifamily/underwrite"
          previewEndpoint="/api/multifamily/preview"
          kinds={["acquire", "offer", "pass", "hold"]}
          headlineMetrics={["annual_noi", "cap_rate", "operating_expense_ratio", "gross_rent_multiplier", "total_cost"]}
          describeChoice={describeChoice}
          initialPropertyId={Number.isInteger(initial) && initial > 0 ? initial : null}
          testIdPrefix="underwrite-multifamily"
        />
      </div>
    </PageShell>
  );
}
