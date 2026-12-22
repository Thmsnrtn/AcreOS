/**
 * Underwrite a short-term rental — the STR vertical's decision desk
 * (Step 0 gap sheet short_term_rental.md, work items 2+3, bar (b)).
 *
 * Reached from the Bookings panel on /leases, not a new door. The numbers
 * come from the `str_acquisition` engine: the operator's OWN entered ADR,
 * occupancy, guest fees, cleaning cost, platform fee and fixed expenses.
 * There is no market-ADR or comps source behind this desk and none is
 * implied — every revenue assumption is declared in the scenario record
 * as the operator's own figure. Recording freezes the numbers and the
 * operator's call under the short_term_rental pack, with their own review
 * date (POST /api/short-term-rental/underwrite), so the outcome can later
 * be graded against what the property actually did.
 *
 * An absent assumption is refused by the engine, never defaulted: a
 * short-term rental underwritten on an occupancy nobody entered is a
 * fabrication, and this desk will not produce one.
 */
import { useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { UnderwritingWorkbench } from "@/components/underwriting/UnderwritingWorkbench";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { STR_ACQUISITION_FIELDS } from "@shared/economics/fields/strAcquisition";
import type { ScenarioMetric } from "@shared/economics/scenario";
import type { DecisionKind } from "@shared/decisions/snapshot";

function usd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `${cents < 0 ? "−" : ""}$${Math.abs(Math.round(cents / 100)).toLocaleString("en-US")}`;
}

function describeChoice(kind: DecisionKind, inputs: Record<string, number | string>, metrics: ScenarioMetric[]): string {
  const price = usd(inputs.purchasePriceCents as number | undefined);
  const coc = metrics.find((m) => m.id === "cash_on_cash")?.value;
  const cocText = coc === null || coc === undefined ? "" : ` (${(coc * 100).toFixed(1)}% cash-on-cash)`;
  if (kind === "pass") return `Pass at ${price}`;
  if (kind === "hold") return `Hold at ${price}${cocText}`;
  return `Acquire at ${price}${cocText}`;
}

export default function UnderwriteStrPage() {
  useDocumentTitle("Underwrite a short-term rental");
  const params = new URLSearchParams(useSearch());
  const initial = Number(params.get("propertyId"));
  return (
    <PageShell label="Underwrite a short-term rental">
      <div className="mx-auto max-w-3xl space-y-4 p-4">
        <div>
          <h1 className="text-xl font-semibold">Underwrite a short-term rental</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Run the numbers on a nightly-rental purchase or hold — on YOUR OWN assumptions:
            the nightly rate and occupancy you enter, your guest fees, cleaning costs and
            channel cut. Eighty Chains has no market nightly rate to offer you and invents none;
            a missing assumption stops the underwrite rather than being filled in. Record
            your call and pick when you'll know how it went, so the result can be compared
            with what you expected here.
          </p>
        </div>
        <UnderwritingWorkbench
          engineId="str_acquisition"
          fields={STR_ACQUISITION_FIELDS}
          decideEndpoint="/api/short-term-rental/underwrite"
          kinds={["acquire", "hold", "pass"]}
          headlineMetrics={["monthly_cash_flow", "cash_on_cash", "cap_rate", "dscr", "cash_required", "total_cost"]}
          describeChoice={describeChoice}
          initialPropertyId={Number.isInteger(initial) && initial > 0 ? initial : null}
          testIdPrefix="underwrite-str"
        />
      </div>
    </PageShell>
  );
}
