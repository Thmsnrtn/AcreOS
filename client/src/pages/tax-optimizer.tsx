import { useState, useId } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { PageShell } from "@/components/page-shell";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  RefreshCw,
  FileText,
  Loader2,
  ArrowRightLeft,
  Calendar,
  ChevronRight,
  CheckCircle2,
  Scale,
  AlertTriangle,
  Clock,
} from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd } from "@/lib/format";
import { formatCalendarDate } from "@/lib/calendar-date";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";

interface TaxPosition {
  taxYear: number;
  totalRealizedGains: number;
  longTermGains: number;
  shortTermGains: number;
  /** Losses on the counted sales; no other figure subtracts them. */
  potentialLosses: number;
  salesCounted: number;
  /** Sales listed but in no total, because a figure is missing. */
  salesLeftOut: number;
  /** Deals of closed sales with no closing date. */
  salesWithoutDate: number[];
  estimatedFederalTax: number;
  estimatedNIIT: number;
  totalEstimatedTax: number;
  transactions: TaxTransaction[];
  recommendations: TaxRecommendation[];
  installmentSaleOpportunities: InstallmentSale[];
  exchange1031Candidates: Exchange1031[];
  disclaimer?: string;
  /** The tax-table year and how every estimate was computed (server-stated). */
  taxTable?: { year: number; basis: string };
}

/** The server refused: no tax tables on file for the requested year. */
type TaxTableRefusal = Error & { reason: "tax_table_not_on_file"; tableYears?: number[] };
function isTaxTableRefusal(err: unknown): err is TaxTableRefusal {
  return err instanceof Error && (err as { reason?: unknown }).reason === "tax_table_not_on_file";
}

/** A null figure is one nobody recorded; `notKnown` says what to enter. */
interface TaxTransaction {
  dealId: number;
  propertyAddress: string;
  saleProceeds: number | null;
  realizedGain: number | null;
  isLongTerm: boolean | null;
  estimatedTax: number | null;
  notKnown: string[];
  notes: string[];
}

interface TaxRecommendation {
  priority: "critical" | "high" | "medium" | "low";
  category: string;
  title: string;
  description: string;
  deadline?: string;
  actionItems: string[];
}

interface InstallmentSale {
  dealId: number;
  propertyAddress: string;
  totalGain: number;
}

interface Exchange1031 {
  dealId: number;
  propertyAddress: string;
  gain: number;
  estimatedTax: number;
  deadline45Day: string;
  deadline180Day: string;
  requiredReplacementValue: number;
}

interface DealerFactor {
  code: string;
  label: string;
  citation: string;
  score: number;
  detail: string;
}

interface DealerClassification {
  signal: "investor" | "ambiguous" | "likely_dealer" | "dealer";
  weightedScore: number;
  factors: DealerFactor[];
  stats: {
    salesLast12Months: number;
    salesLast24Months: number;
    medianHoldDays: number | null;
    shortHoldShare: number | null;
    averageActiveListings: number;
  };
  auditDefense: string[];
  dealerConsequences: string[];
}

interface RealEstateProfessionalResult {
  qualifies: boolean;
  passes50PctTest: boolean;
  passes750HourTest: boolean;
  realEstateHours: number;
  totalWorkHours: number;
  realEstateSharePct: number;
  consequences: string[];
  documentationRequirements: string[];
  qualifyingActivities: string[];
}

const PRIORITY_CONFIG = {
  critical: { label: "Critical", variant: "destructive" as const, color: "text-acr-neg" },
  high: { label: "High", variant: "default" as const, color: "text-acr-warn" },
  medium: { label: "Medium", variant: "secondary" as const, color: "text-acr-warn" },
  low: { label: "Low", variant: "outline" as const, color: "text-acr-accent" },
};

export default function TaxOptimizerPage() {
  useDocumentTitle("Tax optimizer");
  const { toast } = useToast();
  const yearSelectId = useId();
  const currentYear = new Date().getFullYear();
  const [taxYear, setTaxYear] = useState(currentYear.toString());

  const { data: position, isLoading, error, refetch } = useQuery<TaxPosition>({
    queryKey: ["/api/tax-optimizer/position", taxYear],
    queryFn: () =>
      fetch(`/api/tax-optimizer/position?year=${taxYear}`).then(async r => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw Object.assign(new Error(body?.message ?? `Failed to load tax position (${r.status})`), {
            reason: body?.details?.reason,
            tableYears: body?.details?.tableYears,
          });
        }
        return r.json();
      }),
    retry: (count, err) => !isTaxTableRefusal(err) && count < 3,
    // The page asks for a missing price or date: coming back must show it entered.
    refetchOnMount: "always",
  });

  // allow-no-invalidation: generated report renders from mutation.data — no cached query reads it
  const reportMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/tax-optimizer/report", { taxYear: parseInt(taxYear) }).then(r => r.json()),
    onSuccess: () => {
      toast({ title: "Report generated", description: "AI tax planning report ready." });
    },
    onError: (err: any) =>
      toast({
        title: "Couldn't generate AI report",
        description: `${err.message}. Your tax position is unchanged — try again.`,
        variant: "destructive",
      }),
  });

  if (isLoading) {
    return (
      <PageShell label="Tax optimizer">
        <div className="space-y-6" aria-busy="true" aria-label="Loading tax optimizer">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="space-y-2">
              <Skeleton className="h-7 w-44" />
              <Skeleton className="h-4 w-72" />
            </div>
            <div className="flex gap-2">
              <Skeleton className="h-9 w-32" />
              <Skeleton className="h-9 w-9" />
              <Skeleton className="h-9 w-28" />
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Card key={i}>
                <CardContent className="pt-5 space-y-2">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-7 w-28" />
                  <Skeleton className="h-3 w-20" />
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </PageShell>
    );
  }

  // A year with no tax tables on file is a refusal, not a failure: the page
  // stays usable (year picker, the two panels that don't use rates) and shows
  // no figures at all — never $0 placeholders.
  const refusal = isTaxTableRefusal(error) ? error : null;

  if (error && !refusal) {
    return (
      <PageShell label="Tax optimizer">
        <QueryErrorState
          error={error as Error}
          onRetry={() => refetch()}
          title="Couldn't load tax position"
        />
      </PageShell>
    );
  }

  const p = position;
  // With every sale left out, a total of $0 would be a claim nobody can back.
  const noneCounted = !!p && p.salesCounted === 0 && p.salesLeftOut > 0;
  const total = (amount: number | undefined) => (noneCounted ? "Not known" : usd(amount || 0, { noCents: true }));

  return (
    <PageShell label="Tax optimizer">
      <div className="flex items-center justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">Tax optimizer</h1>
          <p className="text-muted-foreground text-sm mt-0.5">Capital gains analysis, 1031 exchanges, and year-end tax planning.</p>
          {/* Standing disclaimer — computed tax figures are informational, not tax advice */}
          <RequiredDisclaimer type="financial" className="mt-3" />
          {p?.taxTable && (
            <p className="text-xs text-muted-foreground mt-2 max-w-2xl" data-testid="text-tax-table-basis">
              Tax year <span className="tabular-nums">{p.taxTable.year}</span>. {p.taxTable.basis}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Label htmlFor={yearSelectId} className="sr-only">Tax year</Label>
          <Select value={taxYear} onValueChange={setTaxYear}>
            <SelectTrigger id={yearSelectId} className="w-32 tabular-nums" aria-label="Tax year">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[currentYear, currentYear - 1, currentYear - 2].map(y => (
                <SelectItem key={y} value={y.toString()} className="tabular-nums">{y}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" size="sm" onClick={() => refetch()} aria-label="Refresh tax position">
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            onClick={() => reportMutation.mutate()}
            disabled={reportMutation.isPending || refusal !== null || noneCounted}
            aria-label={`Generate AI tax planning report for ${taxYear}`}
          >
            {reportMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" aria-hidden="true" /> : <FileText className="h-4 w-4 mr-2" aria-hidden="true" />}
            AI report
          </Button>
        </div>
      </div>

      {refusal ? (
        <Card className="mb-6" role="status" data-testid="card-tax-table-refusal">
          <CardContent className="pt-5 space-y-1">
            <p className="text-sm font-medium">No tax estimate for <span className="tabular-nums">{taxYear}</span></p>
            <p className="text-sm text-muted-foreground">{refusal.message}</p>
          </CardContent>
        </Card>
      ) : (<>
      <dl className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
        <Card>
          <CardContent className="pt-5">
            <dt className="text-sm text-muted-foreground">Total gains</dt>
            <dd className="text-2xl font-bold text-acr-pos tabular-nums">{total(p?.totalRealizedGains)}</dd>
            <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">Realized {taxYear}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <dt className="text-sm text-muted-foreground">Est. federal tax</dt>
            <dd className="text-2xl font-bold text-acr-neg tabular-nums">{total(p?.estimatedFederalTax)}</dd>
            <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">{noneCounted ? "NIIT not known" : `+${usd(p?.estimatedNIIT || 0, { noCents: true })} NIIT`}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <dt className="text-sm text-muted-foreground">Long-term gains</dt>
            <dd className="text-2xl font-bold tabular-nums">{total(p?.longTermGains)}</dd>
            <p className="text-xs text-muted-foreground mt-0.5">Estimated at <span className="tabular-nums">15</span>%</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-5">
            <dt className="text-sm text-muted-foreground">Total estimated tax</dt>
            <dd className="text-2xl font-bold text-acr-warn tabular-nums">{total(p?.totalEstimatedTax)}</dd>
            <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">Federal plus NIIT, {taxYear}</p>
          </CardContent>
        </Card>
      </dl>
      {p && (
        <div className="text-sm text-muted-foreground space-y-1 mb-6 tabular-nums" role="status" data-testid="text-sales-counted">
          <p>Counted from your closed sale deals.</p>
          {p.salesLeftOut > 0 && (
            <p className="text-acr-warn">
              {p.salesLeftOut} of {p.salesCounted + p.salesLeftOut} closed sales in {taxYear} {p.salesLeftOut === 1 ? "is" : "are"} left out of these figures, because something isn't recorded. The Transactions list says what to enter.
            </p>
          )}
          {p.salesWithoutDate.length > 0 && (
            <p className="text-acr-warn">
              {p.salesWithoutDate.length === 1 ? "One closed sale has" : `${p.salesWithoutDate.length} closed sales have`} no closing date, so the tax year isn't known. Enter the date on{" "}
              {p.salesWithoutDate.map((id, i) => (
                <span key={id}>{i > 0 && ", "}<Link href={`/deals/${id}`} className="underline">Deal #{id}</Link></span>
              ))}.
            </p>
          )}
          {p.potentialLosses > 0 && (
            <p>Losses of {usd(p.potentialLosses, { noCents: true })} are not subtracted from these figures.</p>
          )}
        </div>
      )}
      </>)}

      {reportMutation.data && (
        <Card className="mb-6 border-acr-accent dark:border-acr-accent" role="region" aria-label="AI tax planning report">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <FileText className="h-4 w-4 text-acr-accent" aria-hidden="true" />
              AI tax planning report — <span className="tabular-nums">{taxYear}</span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground whitespace-pre-wrap">{reportMutation.data.report}</p>
          </CardContent>
        </Card>
      )}

      <Tabs key={refusal ? "refused" : "position"} defaultValue={refusal ? "classification" : "recommendations"}>
        <TabsList>
          {!refusal && (<>
          <TabsTrigger value="recommendations">
            Recommendations (<span className="tabular-nums">{p?.recommendations?.length || 0}</span>)
          </TabsTrigger>
          <TabsTrigger value="transactions">
            Transactions (<span className="tabular-nums">{p?.transactions?.length || 0}</span>)
          </TabsTrigger>
          <TabsTrigger value="1031">
            1031 exchange (<span className="tabular-nums">{p?.exchange1031Candidates?.length || 0}</span>)
          </TabsTrigger>
          <TabsTrigger value="installment">
            Installment sales (<span className="tabular-nums">{p?.installmentSaleOpportunities?.length || 0}</span>)
          </TabsTrigger>
          </>)}
          <TabsTrigger value="classification">
            Dealer vs. investor
          </TabsTrigger>
          <TabsTrigger value="re-professional">
            §469 RE-pro test
          </TabsTrigger>
        </TabsList>

        {!refusal && (<>
        <TabsContent value="recommendations" className="mt-4">
          {!p?.recommendations?.length ? (
            <Card>
              <CardContent className="py-10 text-center">
                <CheckCircle2 className="h-10 w-10 text-acr-pos mx-auto mb-3" aria-hidden="true" />
                <p className="text-muted-foreground">No tax recommendations for <span className="tabular-nums">{taxYear}</span>.</p>
              </CardContent>
            </Card>
          ) : (
            <ol className="space-y-3" aria-label="Tax recommendations, ranked by priority">
              {p.recommendations.map((rec, i) => {
                const cfg = PRIORITY_CONFIG[rec.priority];
                return (
                  <li key={i}>
                    <Card role={rec.priority === "critical" ? "alert" : undefined}>
                      <CardContent className="pt-4">
                        <div className="flex items-start justify-between gap-3 flex-wrap">
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                              <Badge variant={cfg.variant}>{cfg.label}</Badge>
                              <span className="font-medium text-sm">{rec.title}</span>
                            </div>
                            <p className="text-sm text-muted-foreground mb-2">{rec.description}</p>
                            {rec.deadline && (
                              <p className="text-xs text-acr-warn flex items-center gap-1 mb-2 tabular-nums">
                                <Calendar className="h-3 w-3" aria-hidden="true" />
                                Deadline: {formatCalendarDate(rec.deadline)}
                              </p>
                            )}
                            <ul className="space-y-1" aria-label={`Action items for ${rec.title}`}>
                              {rec.actionItems.map((item, j) => (
                                <li key={j} className="flex items-start gap-1.5 text-xs text-muted-foreground">
                                  <ChevronRight className="h-3 w-3 mt-0.5 flex-shrink-0 text-acr-accent" aria-hidden="true" />
                                  {item}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  </li>
                );
              })}
            </ol>
          )}
        </TabsContent>

        <TabsContent value="transactions" className="mt-4">
          {!p?.transactions?.length ? (
            <Card>
              <CardContent className="py-10 text-center">
                <p className="text-muted-foreground">No closed sales found for <span className="tabular-nums">{taxYear}</span>.</p>
              </CardContent>
            </Card>
          ) : (
            <Card>
              <div role="region" aria-label="Capital gains transactions" tabIndex={0}>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">Property</TableHead>
                      <TableHead scope="col" className="text-right">Sale price</TableHead>
                      <TableHead scope="col" className="text-right">Gain/loss</TableHead>
                      <TableHead scope="col">Type</TableHead>
                      <TableHead scope="col" className="text-right">Est. tax</TableHead>
                      <TableHead scope="col">Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {p.transactions.map(tx => (
                      <TableRow key={tx.dealId}>
                        <th scope="row" className="font-medium max-w-[200px] truncate px-4 text-left"><Link href={`/deals/${tx.dealId}`} className="hover:underline">{tx.propertyAddress}</Link></th>
                        <TableCell className="text-right tabular-nums">{tx.saleProceeds === null ? "Not known" : usd(tx.saleProceeds, { noCents: true })}</TableCell>
                        <TableCell className={`text-right font-medium tabular-nums ${tx.realizedGain === null ? "text-muted-foreground" : tx.realizedGain >= 0 ? "text-acr-pos" : "text-acr-neg"}`}>
                          {tx.realizedGain === null ? "Not known" : usd(tx.realizedGain, { noCents: true, showSign: true })}
                        </TableCell>
                        <TableCell>
                          {tx.isLongTerm === null ? <span className="text-xs text-muted-foreground">Not known</span> : (
                            <Badge variant={tx.isLongTerm ? "default" : "secondary"} aria-label={tx.isLongTerm ? "Held long-term" : "Held short-term"}>
                              {tx.isLongTerm ? "LT" : "ST"}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right text-acr-neg tabular-nums">{tx.estimatedTax === null ? "Not estimated" : usd(tx.estimatedTax, { noCents: true })}</TableCell>
                        <TableCell className="min-w-[200px] text-xs">
                          {tx.notKnown.map((note) => <p key={note} className="text-acr-warn">{note}</p>)}
                          {tx.notes.map((note) => <p key={note} className="text-muted-foreground">{note}</p>)}
                          {tx.notKnown.length + tx.notes.length === 0 && <span className="text-muted-foreground">—</span>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="1031" className="mt-4 space-y-3">
          <p className="text-sm text-muted-foreground" data-testid="text-1031-rule">
            A 1031 exchange must be set up through a qualified intermediary before the sale closes. A sale that already closed without one can't use it. Property held for resale doesn't qualify.
          </p>
          {!p?.exchange1031Candidates?.length ? (
            <Card>
              <CardContent className="py-10 text-center">
                <ArrowRightLeft className="h-10 w-10 text-muted-foreground mx-auto mb-3" aria-hidden="true" />
                <p className="text-muted-foreground">No sale in <span className="tabular-nums">{taxYear}</span> could still be inside an exchange.</p>
                <p className="text-sm text-muted-foreground mt-1">Listed here: long-term gains over <span className="tabular-nums">$25,000</span> on sales that closed in the last <span className="tabular-nums">180</span> days.</p>
              </CardContent>
            </Card>
          ) : (
            <ul className="space-y-3" aria-label="Sales that could still be inside a 1031 exchange">
              {p.exchange1031Candidates.map((c, i) => (
                <li key={i}>
                  <Card>
                    <CardContent className="pt-4">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div>
                          <h3 className="font-medium">{c.propertyAddress}</h3>
                          <p className="text-sm text-muted-foreground mt-0.5 tabular-nums">
                            Gain: <span className="text-acr-pos font-medium">{usd(c.gain, { noCents: true })}</span>
                            {" · "}Est. tax on it: <span className="text-acr-accent font-medium">{usd(c.estimatedTax, { noCents: true })}</span>
                          </p>
                        </div>
                        <Badge variant="outline">Deal #<span className="tabular-nums">{c.dealId}</span></Badge>
                      </div>
                      <dl className="grid grid-cols-2 gap-3 mt-3 p-3 bg-acr-warn-soft dark:bg-acr-warn-soft/10 rounded-card">
                        <div>
                          <dt className="text-xs text-acr-warn dark:text-acr-warn font-medium">45-day ID deadline</dt>
                          <dd className="text-sm font-bold tabular-nums">{formatCalendarDate(c.deadline45Day)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-acr-warn dark:text-acr-warn font-medium">180-day close deadline</dt>
                          <dd className="text-sm font-bold tabular-nums">{formatCalendarDate(c.deadline180Day)}</dd>
                        </div>
                      </dl>
                      <p className="text-xs text-muted-foreground mt-2 tabular-nums">
                        These dates apply only if an exchange was set up before closing. The second comes sooner if your tax return is due first. To defer all of the gain, the replacement property must cost at least {usd(c.requiredReplacementValue, { noCents: true })} (the sale price less the sale's closing costs). All the cash from the sale must go into it, and any loan paid off must be replaced with a new loan or cash.
                      </p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>

        <TabsContent value="installment" className="mt-4 space-y-3">
          <p className="text-sm text-muted-foreground">
            When the buyer pays you over more than one tax year, the gain is usually taxed as the payments come in. A sale already paid in full can't be changed into an installment sale, and property held for resale usually doesn't qualify.
          </p>
          {!p?.installmentSaleOpportunities?.length ? (
            <Card>
              <CardContent className="py-10 text-center">
                <p className="text-muted-foreground">No installment sales found for <span className="tabular-nums">{taxYear}</span>.</p>
                <p className="text-sm text-muted-foreground mt-1">Listed here: sales with a gain where a note is recorded on the property.</p>
              </CardContent>
            </Card>
          ) : (
            <ul className="space-y-3" aria-label="Installment sales">
              {p.installmentSaleOpportunities.map((s, i) => (
                <li key={i}>
                  <Card>
                    <CardContent className="pt-4">
                      <h3 className="font-medium">{s.propertyAddress}</h3>
                      <p className="text-sm text-muted-foreground mt-1 tabular-nums">
                        Total gain: <span className="font-semibold text-acr-pos">{usd(s.totalGain, { noCents: true })}</span>. A note is recorded on this property. The figures above count the whole gain in {taxYear}.
                      </p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>

        </>)}

        <TabsContent value="classification" className="mt-4">
          <DealerClassificationPanel />
        </TabsContent>

        <TabsContent value="re-professional" className="mt-4">
          <RealEstateProfessionalPanel />
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}

const SIGNAL_LABEL: Record<DealerClassification["signal"], { label: string; tone: string }> = {
  investor: { label: "Investor (capital-asset treatment)", tone: "text-acr-pos" },
  ambiguous: { label: "Ambiguous — facts and circumstances", tone: "text-acr-warn" },
  likely_dealer: { label: "Likely dealer", tone: "text-acr-neg" },
  dealer: { label: "Dealer (§1221(a)(1) — ordinary income)", tone: "text-acr-neg" },
};

function DealerClassificationPanel() {
  const [hoursLast12, setHoursLast12] = useState<string>("");
  const [exclusiveRealEstate, setExclusiveRealEstate] = useState<boolean>(false);

  const { data, isLoading, error, refetch } = useQuery<DealerClassification>({
    queryKey: ["/api/tax-optimizer/dealer-classification", hoursLast12, exclusiveRealEstate],
    queryFn: () => {
      const params = new URLSearchParams();
      if (hoursLast12) params.set("hoursLast12", hoursLast12);
      params.set("exclusiveRealEstate", String(exclusiveRealEstate));
      return fetch(`/api/tax-optimizer/dealer-classification?${params}`).then(r => {
        if (!r.ok) throw new Error(`Failed (${r.status})`);
        return r.json();
      });
    },
  });

  if (isLoading) {
    return (
      <Card>
        <CardContent className="pt-5 space-y-3" aria-busy="true">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return <QueryErrorState error={error as Error} onRetry={() => refetch()} title="Couldn't load classification" />;
  }

  if (!data) return null;

  const sig = SIGNAL_LABEL[data.signal];

  return (
    <div className="space-y-4">
      <Alert variant={data.signal === "dealer" || data.signal === "likely_dealer" ? "destructive" : "default"}>
        <Scale className="h-4 w-4" aria-hidden="true" />
        <AlertTitle className="flex items-center gap-2">
          <span className={sig.tone}>{sig.label}</span>
        </AlertTitle>
        <AlertDescription className="mt-2 text-xs">
          Decision-support only — not legal advice. The IRS uses the totality of facts and circumstances
          (Suburban Realty, Winthrop, Malat v. Riddell). Your CPA / tax attorney makes the call.
        </AlertDescription>
      </Alert>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Inputs (self-reported)</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <Label className="text-xs" htmlFor="reps-hours-12mo">Hours in RE trade/business (last 12 mo)</Label>
              <Input
                id="reps-hours-12mo"
                type="number"
                inputMode="numeric"
                min={0}
                placeholder="e.g. 1800"
                value={hoursLast12}
                onChange={(e) => setHoursLast12(e.target.value)}
                className="tabular-nums"
              />
            </div>
            <div className="flex items-center gap-2 pt-5">
              <Checkbox
                id="exclusive-re"
                checked={exclusiveRealEstate}
                onCheckedChange={(v) => setExclusiveRealEstate(v === true)}
              />
              <Label htmlFor="exclusive-re" className="text-xs">
                Real estate is my only trade/business (no W-2, no other ventures)
              </Label>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Org statistics</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Sales (12mo)</dt>
              <dd className="font-semibold tabular-nums">{data.stats.salesLast12Months}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Sales (24mo)</dt>
              <dd className="font-semibold tabular-nums">{data.stats.salesLast24Months}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Median hold</dt>
              <dd className="font-semibold tabular-nums">{data.stats.medianHoldDays === null ? "Not known" : `${data.stats.medianHoldDays} days`}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Short-hold share</dt>
              <dd className="font-semibold tabular-nums">{data.stats.shortHoldShare === null ? "Not known" : `${Math.round(data.stats.shortHoldShare * 100)}%`}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Factor analysis (Suburban-Realty multi-factor test)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {data.factors.length === 0 && (
            <p className="text-sm text-muted-foreground">Not enough data — close a few deals and re-run.</p>
          )}
          <ol className="space-y-2" aria-label="Factor analysis">
            {data.factors.map((f) => (
              <li key={f.code} className="border-l-2 pl-3 py-1" style={{ borderColor: f.score > 10 ? "var(--acr-neg)" : f.score > 0 ? "var(--acr-warn)" : "var(--acr-pos)" }}>
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">{f.label}</p>
                    <p className="text-xs text-muted-foreground italic">{f.citation}</p>
                    <p className="text-xs mt-1">{f.detail}</p>
                  </div>
                  <Badge variant={f.score > 0 ? "destructive" : "default"} className="tabular-nums shrink-0">
                    {f.score > 0 ? "+" : ""}{f.score}
                  </Badge>
                </div>
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>

      <Card className="border-acr-neg/30">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-acr-neg" aria-hidden="true" />
            If the IRS asserts dealer status
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="space-y-1 text-xs">
            {data.dealerConsequences.map((c, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <ChevronRight className="h-3 w-3 mt-0.5 flex-shrink-0 text-acr-neg" aria-hidden="true" />
                <span>{c}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Audit-defense considerations (for investor argument)</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="space-y-1 text-xs">
            {data.auditDefense.map((c, i) => (
              <li key={i} className="flex items-start gap-1.5">
                <ChevronRight className="h-3 w-3 mt-0.5 flex-shrink-0 text-acr-accent" aria-hidden="true" />
                <span>{c}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}

function RealEstateProfessionalPanel() {
  const [realEstateHours, setRealEstateHours] = useState<string>("");
  const [totalHours, setTotalHours] = useState<string>("");
  const [hasLog, setHasLog] = useState<boolean>(false);
  const [result, setResult] = useState<RealEstateProfessionalResult | null>(null);

  // allow-no-invalidation: calculator result lands in component-local state (setResult)
  const mutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/tax-optimizer/re-professional", {
        realEstateHoursThisYear: parseInt(realEstateHours || "0", 10),
        totalWorkHoursThisYear: parseInt(totalHours || "0", 10),
        hasMaterialParticipationLog: hasLog,
      });
      return res.json() as Promise<RealEstateProfessionalResult>;
    },
    onSuccess: (data) => setResult(data),
  });

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">§469(c)(7) Real-Estate Professional Test</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-muted-foreground mb-3">
            Qualifying makes your rental losses NON-PASSIVE — deductible against ordinary income with no $25,000 cap.
            BOTH conditions must be met: more than 750 hours in real-property trades/businesses AND more than half of
            your total working hours in real property.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <Label className="text-xs" htmlFor="reps-re-hours-year">Real-estate hours this year</Label>
              <Input
                id="reps-re-hours-year"
                type="number"
                inputMode="numeric"
                min={0}
                placeholder="e.g. 1200"
                value={realEstateHours}
                onChange={(e) => setRealEstateHours(e.target.value)}
                className="tabular-nums"
              />
            </div>
            <div>
              <Label className="text-xs" htmlFor="reps-total-hours-year">Total work hours this year (all trades/businesses)</Label>
              <Input
                id="reps-total-hours-year"
                type="number"
                inputMode="numeric"
                min={0}
                placeholder="e.g. 2000"
                value={totalHours}
                onChange={(e) => setTotalHours(e.target.value)}
                className="tabular-nums"
              />
            </div>
          </div>
          <div className="flex items-center gap-2 mt-3">
            <Checkbox id="has-log" checked={hasLog} onCheckedChange={(v) => setHasLog(v === true)} />
            <Label htmlFor="has-log" className="text-xs">
              I keep a contemporaneous hours log (calendar / diary / app) — NOT a year-end estimate.
            </Label>
          </div>
          <Button className="mt-4" onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Clock className="h-4 w-4 mr-2" />}
            Evaluate
          </Button>
        </CardContent>
      </Card>

      {result && (
        <>
          <Alert variant={result.qualifies ? "default" : "destructive"}>
            <Scale className="h-4 w-4" aria-hidden="true" />
            <AlertTitle>
              {result.qualifies ? "You qualify as a Real-Estate Professional under §469(c)(7)" : "You do NOT qualify as a Real-Estate Professional"}
            </AlertTitle>
            <AlertDescription className="text-xs mt-2 grid grid-cols-2 gap-2">
              <div>
                <span className="text-muted-foreground">750-hour test: </span>
                <span className={result.passes750HourTest ? "text-acr-pos" : "text-acr-neg"}>
                  {result.passes750HourTest ? "PASS" : "FAIL"} ({result.realEstateHours} hours)
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">&gt;50% test: </span>
                <span className={result.passes50PctTest ? "text-acr-pos" : "text-acr-neg"}>
                  {result.passes50PctTest ? "PASS" : "FAIL"} ({result.realEstateSharePct}%)
                </span>
              </div>
            </AlertDescription>
          </Alert>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">Practical consequences</CardTitle></CardHeader>
            <CardContent>
              <ul className="space-y-1 text-xs">
                {result.consequences.map((c, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <ChevronRight className="h-3 w-3 mt-0.5 flex-shrink-0 text-acr-accent" aria-hidden="true" />
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">Documentation your CPA needs</CardTitle></CardHeader>
            <CardContent>
              <ul className="space-y-1 text-xs">
                {result.documentationRequirements.map((c, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <ChevronRight className="h-3 w-3 mt-0.5 flex-shrink-0 text-acr-warn" aria-hidden="true" />
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-sm">Qualifying activities (§469(c)(7)(C))</CardTitle></CardHeader>
            <CardContent>
              <div className="flex flex-wrap gap-1.5">
                {result.qualifyingActivities.map((a) => (
                  <Badge key={a} variant="outline" className="text-xs">{a}</Badge>
                ))}
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
