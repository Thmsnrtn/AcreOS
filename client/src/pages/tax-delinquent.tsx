import { useState, useId } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd } from "@/lib/format";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, DollarSign, Calendar, TrendingUp, Filter, MapPin } from "lucide-react";
import { PageSkeleton } from "@/components/page-skeleton";
import { TaxDelinquentImporter } from "@/components/tax-delinquent-importer";

interface DelinquentLead {
  id: number;
  ownerName: string;
  // The parcel's place. "" = the list did not say.
  propertyAddress: string;
  county: string;
  stateCode: string;
  // Nullable fields are honest unknowns — the server refuses to fabricate
  // (no more taxOwed × 8 "property value"). Render "—" / "no assessed value
  // on file" instead of a number when null.
  yearsDelinquent: number | null;
  taxOwedCents: number | null;
  propertyValueCents: number | null;
  equityPercent: number | null;
  valueProvenance: "assessed" | "none";
  daysUntilTaxSale?: number;
  /** null = neither years delinquent nor a sale date is on file. */
  risk: "critical" | "high" | "medium" | "low" | null;
  /** null = not scored yet. */
  score: number | null;
}

interface DelinquentListSummary {
  total: number;
  critical: number;
  avgEquityPercent: number | null;
  withEquity: number;
}

const RISK_CONFIG = {
  critical: { color: "text-acr-neg-soft-ink", bg: "bg-acr-neg-soft", badge: "destructive" as const },
  high: { color: "text-acr-warn-soft-ink", bg: "bg-acr-warn-soft", badge: "secondary" as const },
  medium: { color: "text-acr-warn-soft-ink", bg: "bg-acr-warn-soft", badge: "outline" as const },
  low: { color: "text-acr-accent", bg: "bg-acr-accent/10", badge: "outline" as const },
};

export default function TaxDelinquentPage() {
  useDocumentTitle("Tax-delinquent pipeline");
  const qc = useQueryClient();
  const [importerOpen, setImporterOpen] = useState(false);
  // The county page links here with ?state=TN.
  const search = useSearch();
  const [stateFilter, setStateFilter] = useState(() => new URLSearchParams(search).get("state") ?? "");
  const [riskFilter, setRiskFilter] = useState<string>("all");
  const stateFilterId = useId();

  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ leads: DelinquentLead[]; total: number; summary: DelinquentListSummary }>({
    queryKey: ["/api/tax-delinquent", stateFilter, riskFilter],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (stateFilter) params.set("state", stateFilter);
      if (riskFilter !== "all") params.set("risk", riskFilter);
      // Throws on a non-2xx answer: a failed read is not an empty list.
      const res = await apiRequest("GET", `/api/tax-delinquent?${params}`);
      return res.json();
    },
  });

  // Import is the real CSV importer (POST /api/leads/import/tax-delinquent),
  // whose rows carry the tax_delinquent tag this list reads. There is no
  // per-county scraper, so the page no longer offers a one-click "import"
  // that imported nothing. Refresh this list when the importer closes.
  const onImporterOpenChange = (open: boolean) => {
    setImporterOpen(open);
    if (!open) qc.invalidateQueries({ queryKey: ["/api/tax-delinquent"] });
  };

  const leads = data?.leads ?? [];
  // The tiles describe the WHOLE filtered list, not the page on screen: the
  // server summarises every row the list is drawn from (DelinquentListSummary).
  // Avg equity is over leads with a REAL (assessed-value-derived) equity figure
  // only; leads without one are excluded, never counted as 0%.
  const summary = data?.summary;
  const avgEquity = summary?.avgEquityPercent ?? null;
  const total = data?.total ?? 0;

  return (
    <PageShell>
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl md:text-3xl font-bold" data-testid="text-tax-delinquent-title">
            Tax-delinquent pipeline
          </h1>
          <p className="text-muted-foreground text-sm md:text-base">
            Find motivated sellers through property tax delinquency records.
          </p>
        </div>
        <div className="flex gap-2">
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/tax/bid-desk" data-testid="tax-bid-desk-link">
              Work out a max bid
            </Link>
          </Button>
          <Button onClick={() => setImporterOpen(true)} className="min-h-11">
            Import county CSV
          </Button>
        </div>
      </div>
      <TaxDelinquentImporter open={importerOpen} onOpenChange={onImporterOpenChange} />

      <dl className="grid grid-cols-3 gap-3">
        <Card>
          <CardContent className="p-4">
            <dt className="text-xs text-muted-foreground mb-1">Total leads</dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="tile-total-leads">{summary?.total ?? "—"}</dd>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-acr-neg mb-1">
              <AlertTriangle className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">Critical</span>
            </dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="tile-critical">{summary?.critical ?? "—"}</dd>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-muted-foreground mb-1">
              <TrendingUp className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">Avg equity</span>
            </dt>
            {!summary ? (
              <dd className="text-2xl font-bold" data-testid="tile-avg-equity">—</dd>
            ) : avgEquity !== null ? (
              <dd className="text-2xl font-bold tabular-nums" data-testid="tile-avg-equity">
                {avgEquity}%
                {summary && summary.withEquity < summary.total && (
                  <span className="block text-xs font-normal text-muted-foreground">
                    {summary.withEquity} of {summary.total} with assessed value
                  </span>
                )}
              </dd>
            ) : (
              <dd className="text-2xl font-bold" data-testid="tile-avg-equity" aria-label="Average equity unavailable: no assessed values on file">
                —
                <span className="block text-xs font-normal text-muted-foreground">no assessed values on file</span>
              </dd>
            )}
          </CardContent>
        </Card>
      </dl>

      <div className="flex flex-wrap gap-2 items-center">
        <Filter className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
        <Label htmlFor={stateFilterId} className="sr-only">Filter by state</Label>
        <Input
          id={stateFilterId}
          placeholder="Filter by state (e.g. TX)"
          value={stateFilter}
          onChange={e => setStateFilter(e.target.value.toUpperCase())}
          className="w-32 uppercase"
          maxLength={2}
          autoCapitalize="characters"
          autoComplete="address-level1"
          autoCorrect="off"
          spellCheck={false}
        />
        <div role="group" aria-label="Filter by risk level" className="flex flex-wrap gap-2">
          {["all", "critical", "high", "medium", "low"].map(risk => (
            <Button
              key={risk}
              type="button"
              variant={riskFilter === risk ? "default" : "outline"}
              size="sm"
              className="text-xs min-h-9"
              onClick={() => setRiskFilter(risk)}
              aria-pressed={riskFilter === risk}
            >
              {risk === "all" ? "All" : risk.charAt(0).toUpperCase() + risk.slice(1)}
            </Button>
          ))}
        </div>
      </div>

      {isError ? (
        <QueryErrorFor q={{ error, refetch, isRefetching }} what="delinquent leads" />
      ) : isLoading ? (
        <PageSkeleton variant="list" rows={6} announceText="Loading delinquent leads" />
      ) : leads.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center">
            <AlertTriangle className="w-8 h-8 text-muted-foreground mx-auto mb-2" aria-hidden="true" />
            <p className="text-muted-foreground text-sm">No tax-delinquent leads found.</p>
          </CardContent>
        </Card>
      ) : (
        <>
        {total > leads.length && (
          <p className="text-xs text-muted-foreground" data-testid="text-tax-delinquent-shown">
            Showing {leads.length} of {total}: highest score first, then highest risk.
          </p>
        )}
        <ul className="space-y-2" aria-label="Tax-delinquent leads">
          {leads.map(lead => {
            const place = [lead.county, lead.stateCode].filter(Boolean).join(", ");
            return (
              <li key={lead.id}>
                <Card>
                  <CardContent className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1 flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-sm">{lead.ownerName}</span>
                          {lead.risk !== null ? (
                            <Badge variant={RISK_CONFIG[lead.risk].badge} className="text-xs capitalize">{lead.risk}</Badge>
                          ) : (
                            <Badge variant="outline" className="text-xs">Risk not known</Badge>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {lead.score !== null ? <>Score: <span className="tabular-nums">{lead.score}</span></> : <>Not scored yet</>}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <MapPin className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            {lead.propertyAddress || "No property address on file"}
                            {" · "}
                            {place || "county not on file"}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          <span className={lead.taxOwedCents !== null ? "text-acr-neg" : "text-muted-foreground"}>
                            <DollarSign className="w-3 h-3 inline" aria-hidden="true" />
                            {lead.taxOwedCents !== null ? (
                              <>
                                <span className="tabular-nums">{usd(lead.taxOwedCents / 100)}</span> owed
                              </>
                            ) : (
                              <>— no amount on file</>
                            )}
                            {lead.yearsDelinquent !== null && (
                              <> (<span className="tabular-nums">{lead.yearsDelinquent}</span>yr)</>
                            )}
                          </span>
                          {lead.equityPercent !== null ? (
                            <span>
                              <TrendingUp className="w-3 h-3 inline mr-0.5" aria-hidden="true" />
                              <span className="tabular-nums">{lead.equityPercent}%</span> equity
                            </span>
                          ) : (
                            <span className="text-muted-foreground">
                              <TrendingUp className="w-3 h-3 inline mr-0.5" aria-hidden="true" />
                              — equity (no assessed value on file)
                            </span>
                          )}
                          {lead.daysUntilTaxSale !== undefined && (
                            <span className={lead.daysUntilTaxSale <= 60 ? "text-acr-neg" : "text-muted-foreground"}>
                              <Calendar className="w-3 h-3 inline mr-0.5" aria-hidden="true" />
                              Tax sale in <span className="tabular-nums">{lead.daysUntilTaxSale}</span>d
                            </span>
                          )}
                        </div>
                        {lead.equityPercent !== null && (
                          <div>
                            <div className="flex justify-between text-xs mb-0.5">
                              <span className="text-muted-foreground">Equity</span>
                              <span className="tabular-nums">{lead.equityPercent}%</span>
                            </div>
                            <Progress
                              value={lead.equityPercent}
                              className="h-1"
                              aria-label={`${lead.ownerName} equity: ${lead.equityPercent}%`}
                            />
                          </div>
                        )}
                      </div>
                      <Button asChild size="sm" variant="outline" className="ml-3 flex-shrink-0 min-h-9">
                        <Link href={`/leads/${lead.id}`} aria-label={`Open ${lead.ownerName}'s lead record`}>
                          Open lead
                        </Link>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
        </>
      )}
    </PageShell>
  );
}
