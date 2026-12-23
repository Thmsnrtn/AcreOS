/**
 * The persona-dependent parts of the /properties list, pulled out of the page
 * so they can be rendered on their own: the headline, the bulk locate button,
 * the filter tools and the facts on a card. Wording comes from the persona
 * vocabulary registry; which land-only tools appear comes from propertyListFit.
 */
import type { ReactNode } from "react";
import { DollarSign, Flame, Loader2, Map as MapIcon, Ruler, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { GisFilters, type GisFilterState } from "@/components/gis-filters";
import { usePersona, useTerm } from "@/hooks/use-persona";
import { plural, usd } from "@/lib/format";
import { propertyListNoun, propertyListTools } from "@/lib/propertyListFit";
import { readScores } from "@shared/property/hazardRisk";

export function PropertyListHeading({ count, HeadingTag }: { count: number | null; HeadingTag: "h1" | "h2" }) {
  const eyebrow = useTerm("properties.eyebrow");
  const noun = propertyListNoun(usePersona());
  return (
    <div>
      <div className="acr-eyebrow">{eyebrow}</div>
      <HeadingTag className="acr-cc-greeting" data-testid="text-page-title">
        {count != null && count > 0 ? (
          <>
            {plural(count, noun)}
            <span className="acr-cc-greeting-soft"> across your portfolio.</span>
          </>
        ) : (
          <>
            No {noun === "property" ? "properties" : `${noun}s`} yet.
            <span className="acr-cc-greeting-soft"> Add one to start tracking.</span>
          </>
        )}
      </HeadingTag>
    </div>
  );
}

export function FetchBoundariesButton({ onClick, pending }: { onClick: () => void; pending: boolean }) {
  const label = useTerm("properties.locate.label");
  const aria = useTerm("properties.locate.aria");
  return (
    <Button
      variant="outline"
      onClick={onClick}
      disabled={pending}
      className="min-h-[44px] pointer-fine:md:min-h-9"
      aria-label={pending ? "Looking up property locations" : aria}
      data-testid="button-fetch-all-parcels"
    >
      {pending ? <Loader2 className="w-4 h-4 md:mr-2 animate-spin" /> : <MapIcon className="w-4 h-4 md:mr-2" />}
      <span className="hidden md:inline">{pending ? "Fetching..." : label}</span>
    </Button>
  );
}

export function PropertyListFilterTools(props: {
  gisFilters: GisFilterState;
  onGisChange: (f: GisFilterState) => void;
  gisActiveCount: number;
  onShare: () => string;
  onGisReset: () => void;
  distressFilter: string;
  onDistressChange: (v: string) => void;
}): ReactNode {
  const tools = propertyListTools(usePersona());
  return (
    <>
      {tools.gisFilters && (
        <GisFilters
          filters={props.gisFilters}
          onChange={props.onGisChange}
          activeFilterCount={props.gisActiveCount}
          onShare={props.onShare}
          onReset={props.onGisReset}
        />
      )}
      {tools.distress && (
        <Select value={props.distressFilter} onValueChange={props.onDistressChange}>
          <SelectTrigger className="h-8 w-[160px]" aria-label="Filter by distress score" data-testid="select-distress-filter">
            <SelectValue placeholder="Distress Score" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any">Distress: Any</SelectItem>
            <SelectItem value="high">High (70+)</SelectItem>
            <SelectItem value="medium">Medium (40–69)</SelectItem>
            <SelectItem value="low">Low (&lt;40)</SelectItem>
            <SelectItem value="none">No Score</SelectItem>
          </SelectContent>
        </Select>
      )}
    </>
  );
}

export interface PropertyCardFactsProps {
  property: {
    id: number;
    sizeAcres?: string | null;
    marketValue?: string | null;
    purchasePrice?: string | null;
    createdAt?: string | Date | null;
    enrichmentData?: unknown;
  };
  /** Sum of the property's ACTIVE leases' monthly rent, in cents; absent when no lease. */
  monthlyRentCents?: number | null;
  /** The lease list could not be read: rent is unknown, which is not "no rent". */
  rentUnreadable?: boolean;
  daysInPortfolio?: number | null;
}

function distressScore(property: PropertyCardFactsProps["property"]): number | null {
  const scores = readScores(property.enrichmentData as Parameters<typeof readScores>[0]);
  return scores.overallScore ?? scores.investmentScore ?? null;
}

export function PropertyCardFacts({ property, monthlyRentCents, rentUnreadable = false, daysInPortfolio }: PropertyCardFactsProps) {
  const tools = propertyListTools(usePersona());
  const market = Number(property.marketValue);
  const acres = Number(property.sizeAcres);
  const paid = Number(property.purchasePrice);
  const score = tools.distress ? distressScore(property) : null;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <Ruler className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{tools.perAcre ? `${property.sizeAcres} Acres` : `${property.sizeAcres}-acre lot`}</span>
        </div>
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <DollarSign className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="tabular-nums">
            {market > 0 ? usd(property.marketValue as string, { noCents: true }) : <span title="No market value on file yet">—</span>}
          </span>
        </div>
        {!tools.perAcre && (paid > 0 || rentUnreadable || (monthlyRentCents ?? 0) > 0) && (
          <div className="flex items-center gap-3 col-span-2 pt-1 border-t border-border/50 tabular-nums">
            {paid > 0 && <span data-testid={`text-paid-${property.id}`}>Paid {usd(paid, { noCents: true })}</span>}
            {rentUnreadable && (
              <span className="text-muted-foreground" data-testid={`text-rent-unreadable-${property.id}`}>
                Rent couldn't be loaded
              </span>
            )}
            {!rentUnreadable && (monthlyRentCents ?? 0) > 0 && (
              <span className="text-acr-pos font-medium" data-testid={`text-rent-${property.id}`}>
                Rent {usd((monthlyRentCents as number) / 100, { noCents: true })}/mo
              </span>
            )}
            {daysInPortfolio != null && <span className="ml-auto text-muted-foreground">{daysInPortfolio}d in portfolio</span>}
          </div>
        )}
        {tools.perAcre && market > 0 && acres > 0 && (
          <div className="flex items-center gap-1.5 col-span-2 pt-1 border-t border-border/50">
            <TrendingUp className="w-3.5 h-3.5 text-acr-pos" aria-hidden="true" />
            <span className="text-acr-pos font-medium tabular-nums">{usd(Math.round(market / acres), { noCents: true })}/acre</span>
            {daysInPortfolio != null && <span className="ml-auto text-muted-foreground">{daysInPortfolio}d in portfolio</span>}
          </div>
        )}
      </div>
      {score != null && (
        <div className="mt-2">
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium border ${
              score >= 70 ? "bg-acr-neg-soft text-acr-neg-soft-ink border-acr-neg/30" : score >= 40 ? "bg-acr-warn-soft text-acr-warn-soft-ink border-acr-warn/30" : "bg-acr-pos-soft text-acr-pos-soft-ink border-acr-pos-soft"
            }`}
            data-testid={`badge-distress-${property.id}`}
          >
            <Flame className="w-3 h-3" aria-hidden="true" />
            Distress {score >= 70 ? "High" : score >= 40 ? "Medium" : "Low"} {score}
          </span>
        </div>
      )}
    </>
  );
}
