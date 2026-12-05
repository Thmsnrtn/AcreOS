/**
 * Work out the underwrite — the mobile-home vertical's decision desk
 * (Step 0 gap sheet mobile_home.md, work item 3, bar (b)).
 *
 * Reached from the Units panel's pads surface on /rentals, not a new
 * door. The numbers come from the `mobile_home_acquisition` engine: the
 * price the operator entered, the recorded pads at their recorded
 * occupancy, the recorded lot rent, the recorded park-owned-home mix and
 * its recorded home rent, recorded utility pass-through recovery, and
 * operating expenses MEASURED from the chosen property's own expense
 * records — derived by the server, never typed here (the one typed expense
 * is a labelled ratio override). The preview is desk-scoped for that reason:
 * POST /api/mobile-home/preview derives them exactly as the decision route
 * does, so what is shown is what a recording freezes. Recording
 * freezes them and the operator's call under the mobile_home pack, with
 * the operator's own review date (POST /api/mobile-home/underwrite), so
 * the outcome can later be graded against what the park actually did.
 *
 * Nothing here pulls a market lot rent, a market occupancy figure, a
 * comp or a valuation — there is no such source in AcreOS and the desk
 * invents none. The park-owned / tenant-owned mix and any home
 * designation are the operator's own record, stated as theirs: AcreOS
 * never checks a home against a title, DMV or chattel registry and the
 * desk never presents the designation as registry-checked. With
 * expenses unmeasured the engine returns no NOI, and the desk shows
 * that rather than a figure built on an assumed expense.
 */
import { useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { UnderwritingWorkbench } from "@/components/underwriting/UnderwritingWorkbench";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { MOBILE_HOME_ACQUISITION_FIELDS } from "@shared/economics/fields/mobileHomeAcquisition";
import type { ScenarioMetric } from "@shared/economics/scenario";
import type { DecisionKind } from "@shared/decisions/snapshot";

function usd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `${cents < 0 ? "−" : ""}$${Math.abs(Math.round(cents / 100)).toLocaleString("en-US")}`;
}

const VERB: Partial<Record<DecisionKind, string>> = {
  acquire: "Acquire",
  offer: "Offer",
  hold: "Hold",
  pass: "Pass",
};

function describeChoice(kind: DecisionKind, _inputs: Record<string, number | string>, metrics: ScenarioMetric[]): string {
  const verb = VERB[kind] ?? "Acquire";
  const noi = metrics.find((m) => m.id === "annual_noi")?.value;
  const cap = metrics.find((m) => m.id === "cap_rate")?.value;
  const capText = cap === null || cap === undefined ? "" : ` at a ${(cap * 100).toFixed(2)}% cap rate`;
  if (noi === null || noi === undefined) {
    return `${verb} — no NOI on these figures: expenses are unmeasured`;
  }
  return `${verb} — NOI ${usd(noi)}/yr${capText} on the recorded figures`;
}

export default function MobileHomeUnderwritePage() {
  useDocumentTitle("Work out the underwrite");
  const params = new URLSearchParams(useSearch());
  const initial = Number(params.get("propertyId"));
  return (
    <PageShell label="Work out the underwrite">
      <div className="mx-auto max-w-3xl space-y-4 p-4">
        <div>
          <h1 className="text-xl font-semibold">Work out the underwrite</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Start from the price you are underwriting and the park as you have it
            recorded: the pads and their recorded occupancy, the recorded lot rent,
            your recorded park-owned-home count and the home rent recorded for
            those homes, and the recovery on recorded utility billback statements.
            The park-owned / tenant-owned mix is your own record — it is not
            checked against any title or registry. Operating expenses are measured
            from the property's own expense records by the server — they are not
            typed here. With none recorded there is no NOI unless you give your own
            expense ratio, which the result labels as your judgement. Record
            your call and pick when you'll know how it went.
          </p>
        </div>
        <UnderwritingWorkbench
          engineId="mobile_home_acquisition"
          fields={MOBILE_HOME_ACQUISITION_FIELDS}
          decideEndpoint="/api/mobile-home/underwrite"
          previewEndpoint="/api/mobile-home/preview"
          kinds={["acquire", "offer", "hold", "pass"]}
          headlineMetrics={["annual_noi", "cap_rate", "cash_on_cash", "profit"]}
          describeChoice={describeChoice}
          initialPropertyId={Number.isInteger(initial) && initial > 0 ? initial : null}
          testIdPrefix="underwrite-mobile-home"
        />
      </div>
    </PageShell>
  );
}
