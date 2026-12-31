import { useState } from 'react';
import { Link } from 'wouter';
import { RequiredDisclaimer } from '@/components/required-disclaimer';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Skeleton } from '@/components/ui/skeleton';
import { QueryErrorState } from '@/components/query-error-state';
import { useToast } from '@/hooks/use-toast';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { usd } from '@/lib/format';
import { CartesianChart } from "@/components/ui/chart";
import { chartColor } from "@/lib/chartPalette";
import { EmptyState } from "@/components/empty-state";
import {
  DollarSign,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  RefreshCw,
  Activity,
  Shield,
  CheckCircle,
  Zap,
} from 'lucide-react';

function formatDollar(n: number) {
  // Compact display for chart axes + KPI cards. M/K bands round
  // intentionally for screen real estate; sub-$1K falls through to usd()
  // so cents are preserved (cash-flow projections can show partial-dollar
  // monthly nets that previously rounded silently).
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return usd(n, { noCents: true });
}

const URGENCY_STYLES: Record<string, string> = {
  critical: 'bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft/30 dark:text-acr-neg-soft-ink',
  high: 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink',
  medium: 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink',
  low: 'bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent',
};

const IMPACT_STYLES: Record<string, string> = {
  high: 'text-acr-neg dark:text-acr-neg',
  medium: 'text-acr-warn dark:text-acr-warn',
  low: 'text-acr-warn dark:text-acr-warn',
};

const PATTERN_STYLES: Record<string, { label: string; color: string; icon: JSX.Element }> = {
  consistent: { label: 'Consistent', color: 'bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink', icon: <CheckCircle className="w-4 h-4" aria-hidden="true" /> },
  improving: { label: 'Improving', color: 'bg-acr-accent/15 text-acr-accent dark:bg-acr-accent/30 dark:text-acr-accent', icon: <TrendingUp className="w-4 h-4" aria-hidden="true" /> },
  declining: { label: 'Declining', color: 'bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink', icon: <TrendingDown className="w-4 h-4" aria-hidden="true" /> },
  erratic: { label: 'Erratic', color: 'bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft/30 dark:text-acr-neg-soft-ink', icon: <AlertTriangle className="w-4 h-4" aria-hidden="true" /> },
};

function humanize(s: string): string {
  if (!s) return '';
  const spaced = s.replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export default function CashFlowPage() {
  useDocumentTitle('Cash flow forecaster');
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [forecastId, setForecastId] = useState<number | null>(null);

  // Portfolio summary
  const { data: summaryData, isLoading: summaryLoading, isError: summaryError, error: summaryErrorObj, isFetching: summaryFetching, refetch: refetchSummary } = useQuery({
    queryKey: ['cash-flow', 'portfolio', 'summary'],
    queryFn: async () => {
      const res = await fetch('/api/cash-flow/portfolio/summary', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch portfolio summary');
      return res.json();
    },
  });

  // The notes the customer bought are not in this forecast; this says so when
  // there are any. Same read, same cache as the Portfolio tab.
  const { data: books, isError: booksError, isLoading: booksLoading } = useQuery<{ byBook?: { acquired?: { totalNotes: number } } }>({
    queryKey: ['/api/finance/portfolio-summary'],
    queryFn: async () => {
      const res = await fetch('/api/finance/portfolio-summary', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch portfolio summary');
      return res.json();
    },
  });

  // High risk notes
  const { data: highRiskData, isError: highRiskError, error: highRiskErrorObj, isFetching: highRiskFetching, refetch: refetchHighRisk } = useQuery({
    queryKey: ['cash-flow', 'portfolio', 'high-risk'],
    queryFn: async () => {
      const res = await fetch('/api/cash-flow/portfolio/high-risk', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch high risk notes');
      return res.json();
    },
  });

  // Insights for current forecast
  const { data: insightsData } = useQuery({
    queryKey: ['cash-flow', 'insights', forecastId],
    queryFn: async () => {
      const res = await fetch(`/api/cash-flow/forecast/${forecastId}/insights`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch insights');
      return res.json();
    },
    enabled: !!forecastId,
  });

  // Actual vs projected
  const { data: accuracyData } = useQuery({
    queryKey: ['cash-flow', 'accuracy'],
    queryFn: async () => {
      const res = await fetch('/api/cash-flow/forecast/actual-vs-projected?periodMonths=6', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch accuracy data');
      return res.json();
    },
  });

  // 24-month portfolio timeline
  const { data: portfolioTimelineData } = useQuery({
    queryKey: ['cash-flow', 'portfolio', 'timeline'],
    queryFn: async () => {
      const res = await fetch('/api/cash-flow/portfolio/timeline?months=24', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch portfolio timeline');
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const generateMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/cash-flow/forecast', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodMonths: 12 }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        // The error envelope is { error, message, ... } where `error` is a machine
        // code (BAD_REQUEST) and `message` is the human sentence — prefer the latter.
        throw new Error(err.message || err.error || 'Forecast failed');
      }
      return res.json();
    },
    onSuccess: (data) => {
      setForecastId(data.forecast?.id);
      toast({ title: 'Forecast generated', description: '12-month cash flow projection ready.' });
      queryClient.invalidateQueries({ queryKey: ['cash-flow'] });
      refetchSummary();
    },
    onError: (err: Error) => {
      toast({
        title: "Couldn't generate forecast",
        description: `${err.message} — your existing forecast (if any) is unchanged. Try again in a moment.`,
        variant: 'destructive',
      });
    },
  });

  const summary = summaryData?.summary;
  const highRisk = highRiskData?.highRisk ?? [];
  const acquiredCount = books?.byBook?.acquired?.totalNotes ?? 0;
  // Nothing of their own to project, but notes they bought: $0 across the page
  // would read as an empty book.
  const nothingProjected = !!summary && (summary.monthlyBreakdown?.length ?? 0) === 0;
  const onlyAcquired = nothingProjected && acquiredCount > 0;
  const waiting = summaryLoading || (nothingProjected && booksLoading);
  const insights = insightsData?.insights ?? [];
  const accuracy = accuracyData?.comparison;

  const monthlyChartData = summary?.monthlyBreakdown?.map((m: any) => ({
    month: m.month,
    Income: Math.round(m.income),
    Expenses: Math.round(m.expenses),
    'Net cash flow': Math.round(m.net),
  })) ?? [];

  // Income breakdown pie data
  const incomeBreakdown = summary
    ? Object.entries(summary.incomeBySource).map(([source, amount]: [string, any]) => ({
        name: source.replace(/_/g, ' '),
        value: Math.round(amount),
      }))
    : [];

  // Portfolio health gauge
  const monthlyNetCashFlow = summary?.totalMonthlyNet ?? 0;
  const monthlyObligations = summary?.totalMonthlyExpenses ?? 0;
  const coverageRatio = monthlyObligations > 0 ? (monthlyNetCashFlow + monthlyObligations) / monthlyObligations : null;
  const cashFlowHealthPct = coverageRatio ? Math.min(100, Math.max(0, (coverageRatio - 0.8) * 100)) : null;
  const runwayMonths = summary?.cashReserves && monthlyNetCashFlow < 0
    ? Math.floor(summary.cashReserves / Math.abs(monthlyNetCashFlow))
    : null;

  return (
    <div className="container mx-auto p-6 space-y-6">
      <RequiredDisclaimer type="financial" />
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div>
          {/* §1.3: section H1 — dual class + Tailwind utility. */}
          <h1 className="acr-cc-greeting text-hero flex items-center gap-2">
            <Activity className="w-8 h-8 text-primary" aria-hidden="true" />
            Cash flow forecaster
          </h1>
          <p className="text-muted-foreground mt-1">
            How much cash is coming in, when it arrives, and where the risk is — projected 12 months out.
          </p>
        </div>
        <Button
          onClick={() => generateMutation.mutate()}
          disabled={generateMutation.isPending}
          className="min-h-11"
        >
          <RefreshCw
            className={`w-4 h-4 mr-2 ${generateMutation.isPending ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          {generateMutation.isPending ? 'Forecasting…' : 'Generate forecast'}
        </Button>
      </div>

      {/* Portfolio Cash Flow Health Banner */}
      {summary && !onlyAcquired && cashFlowHealthPct !== null && (
        <section
          role="status"
          aria-live="polite"
          className={`rounded-xl border p-4 ${monthlyNetCashFlow >= 0 ? "bg-acr-pos-soft border-acr-pos-soft dark:bg-acr-pos-soft/20 dark:border-acr-pos-soft" : "bg-acr-neg-soft border-acr-neg-soft dark:bg-acr-neg-soft/20 dark:border-acr-neg-soft"}`}
        >
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Shield
                className={`w-4 h-4 ${monthlyNetCashFlow >= 0 ? "text-acr-pos" : "text-acr-neg"}`}
                aria-hidden="true"
              />
              <span className="font-semibold text-sm">Portfolio cash flow health</span>
            </div>
            <div className="flex items-center gap-3">
              {coverageRatio !== null && (
                <span className="text-xs text-muted-foreground">
                  Coverage ratio: <span className="font-bold text-foreground tabular-nums">{coverageRatio.toFixed(2)}x</span>
                </span>
              )}
              {runwayMonths !== null && (
                <Badge variant="destructive" className="text-xs">
                  <span className="tabular-nums">{runwayMonths}</span> mo runway
                </Badge>
              )}
            </div>
          </div>
          <div
            className="w-full bg-background/60 rounded-full h-3 overflow-hidden"
            role="progressbar"
            aria-label="Portfolio cash flow health"
            aria-valuenow={Math.round(cashFlowHealthPct)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={`h-full rounded-full transition-all duration-700 ${monthlyNetCashFlow >= 0 ? "bg-acr-pos" : "bg-acr-neg"}`}
              style={{ width: `${cashFlowHealthPct}%` }}
            />
          </div>
          <p className="text-xs text-muted-foreground mt-1.5">
            {monthlyNetCashFlow >= 0
              ? `Positive cash flow of ${formatDollar(monthlyNetCashFlow)}/mo · Your portfolio is generating surplus income.`
              : `Negative cash flow of ${formatDollar(Math.abs(monthlyNetCashFlow))}/mo · Expenses exceed income — review high-risk notes.`}
          </p>
        </section>
      )}

      {!onlyAcquired && (acquiredCount > 0 || booksError) && (
        <p className="text-sm text-muted-foreground" data-testid="forecast-excludes-acquired">
          {acquiredCount > 0
            ? `The ${acquiredCount === 1 ? 'note' : `${acquiredCount} notes`} you acquired ${acquiredCount === 1 ? "isn't" : "aren't"} in this forecast. `
            : "Notes you acquired aren't in this forecast. "}
          <Link href="/notes" className="underline underline-offset-2">Open your acquired notes</Link>
        </p>
      )}

      {/* Portfolio KPIs */}
      {onlyAcquired ? (
        <Card data-testid="forecast-only-acquired">
          <CardHeader className="pb-2">
            <CardTitle className="acr-section-h2 text-section-h2">Acquired notes aren't in this forecast</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              It covers the loans you wrote yourself and the properties you own, and there is nothing to project from those.
              The {acquiredCount === 1 ? 'note' : `${acquiredCount} notes`} you acquired {acquiredCount === 1 ? 'is' : 'are'} on the Acquired notes page.
            </p>
            <Button asChild variant="outline" className="mt-3 min-h-11">
              <Link href="/notes">Open your acquired notes</Link>
            </Button>
          </CardContent>
        </Card>
      ) : summary && !waiting ? (
        <dl className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center gap-2 mb-1">
                <TrendingUp className="w-4 h-4 text-acr-pos" aria-hidden="true" />
                <dt className="text-sm text-muted-foreground">Projected income</dt>
              </div>
              <dd className="text-2xl font-bold text-acr-pos tabular-nums">{formatDollar(summary.totalProjectedIncome)}</dd>
              <p className="text-xs text-muted-foreground mt-0.5">Next 12 months</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center gap-2 mb-1">
                <TrendingDown className="w-4 h-4 text-acr-neg" aria-hidden="true" />
                <dt className="text-sm text-muted-foreground">Projected expenses</dt>
              </div>
              <dd className="text-2xl font-bold text-acr-neg tabular-nums">{formatDollar(summary.totalProjectedExpenses)}</dd>
              <p className="text-xs text-muted-foreground mt-0.5">Next 12 months</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center gap-2 mb-1">
                <DollarSign className="w-4 h-4 text-primary" aria-hidden="true" />
                <dt className="text-sm text-muted-foreground">Net cash flow</dt>
              </div>
              <dd className={`text-2xl font-bold tabular-nums ${summary.netCashFlow >= 0 ? 'text-acr-pos' : 'text-acr-neg'}`}>
                {formatDollar(summary.netCashFlow)}
              </dd>
              <p className="text-xs text-muted-foreground mt-0.5">Next 12 months</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-4">
              <div className="flex items-center gap-2 mb-1">
                <AlertTriangle className="w-4 h-4 text-acr-warn" aria-hidden="true" />
                <dt className="text-sm text-muted-foreground">High-risk notes</dt>
              </div>
              <dd className="text-2xl font-bold text-acr-warn tabular-nums">{summary.highRiskNoteCount}</dd>
              <p className="text-xs text-muted-foreground mt-0.5">
                Avg risk score: <span className="tabular-nums">{summary.averagePaymentRiskScore == null ? "—" : `${Math.round(summary.averagePaymentRiskScore)}%`}</span>
              </p>
            </CardContent>
          </Card>
        </dl>
      ) : waiting ? (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4" aria-busy="true">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i}>
              <CardContent className="pt-4 space-y-2">
                <Skeleton className="h-4 w-28" announce={i === 0} announceText="Loading cash flow forecast" />
                <Skeleton className="h-8 w-24" announce={false} />
                <Skeleton className="h-3 w-20" announce={false} />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : summaryError ? (
        <QueryErrorState
          error={summaryErrorObj as Error}
          onRetry={() => refetchSummary()}
          isRetrying={summaryFetching}
          title="Couldn't load cash flow forecast"
          description="Your forecast data is unchanged. Retry, or generate a new forecast above."
          testId="cash-flow-summary-error"
        />
      ) : (
        /* Canonical EmptyState — no bespoke centred-div. */
        <EmptyState
          icon={Activity}
          headline="No forecast data yet"
          subtitle="Generate a forecast to see your 12-month cash flow projection with payment health analysis."
          cta={{
            label: "Generate forecast",
            onClick: () => generateMutation.mutate(),
          }}
          actionIcon={null}
        />
      )}

      {summary && !onlyAcquired && !waiting && (
        <Tabs defaultValue="timeline">
          <TabsList>
            <TabsTrigger value="timeline">Portfolio timeline</TabsTrigger>
            <TabsTrigger value="breakdown">Income breakdown</TabsTrigger>
            <TabsTrigger value="risk">
              High-risk notes{highRiskData && <> (<span className="tabular-nums">{highRisk.length}</span>)</>}
            </TabsTrigger>
            {insights.length > 0 && (
              <TabsTrigger value="insights">
                AI insights (<span className="tabular-nums">{insights.length}</span>)
              </TabsTrigger>
            )}
            {accuracy && <TabsTrigger value="accuracy">Forecast accuracy</TabsTrigger>}
          </TabsList>

          {/* ── TIMELINE ── */}
          <TabsContent value="timeline" className="space-y-4">
            {/* 24-month portfolio income timeline with uncertainty band */}
            {portfolioTimelineData?.timeline && portfolioTimelineData.timeline.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="acr-section-h2 text-section-h2">24-month income projection</CardTitle>
                  <CardDescription>
                    Expected monthly income across all active notes and owned properties.
                    Scheduled note payments (weighted by payment history) and rent from active leases. A note's payments stop when it is paid off or matures; a balance still owed at maturity is not counted. The shaded band is an illustrative ±25% sensitivity, not a calibrated forecast range. Triangles mark months a note matures.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div
                    role="img"
                    aria-label={`24-month income projection across ${portfolioTimelineData.timeline.length} months. Note maturity months are marked; the band is an illustrative ±25% sensitivity, not a calibrated range.`}
                  >
                  <div className="h-[300px]">
                    <CartesianChart
                      data={portfolioTimelineData.timeline}
                      xKey="month"
                      fontSize={10}
                      margin={{ left: 80 }}
                      animate={false}
                      yTickFormatter={(v) => formatDollar(v)}
                      tooltipLabelFormatter={(label, datum) =>
                        datum.isBalloon
                          ? `${label} — a note matures (any remaining balance is not modelled here)`
                          : String(label ?? "")
                      }
                      series={[
                        // Flat 5%-opacity band between low + high — no gradient.
                        {
                          key: "incomeHigh",
                          label: "Illustrative +25%",
                          kind: "area",
                          color: "var(--acr-brand)",
                          strokeWidth: 0,
                          fill: "var(--acr-brand)",
                          fillOpacity: 0.05,
                          dot: false,
                          valueFormatter: (v) => formatDollar(v),
                        },
                        {
                          key: "incomeLow",
                          label: "Low estimate",
                          kind: "area",
                          color: "var(--acr-bg, white)",
                          strokeWidth: 0,
                          fill: "var(--acr-bg, white)",
                          fillOpacity: 1,
                          dot: false,
                          valueFormatter: (v) => formatDollar(v),
                        },
                        // 1px solid stroke for income — no fill.
                        {
                          key: "income",
                          label: "Weighted scheduled income",
                          kind: "area",
                          color: "var(--acr-brand)",
                          strokeWidth: 1,
                          fill: "none",
                          dot: false,
                          valueFormatter: (v) => formatDollar(v),
                        },
                      ]}
                      overlay={(layout) => (
                        <>
                          {/* Balloon months — single small triangle below the
                              x-axis, painted at the month's x-coordinate; the
                              tooltip already names the amount. */}
                          {portfolioTimelineData.timeline.map((row: any, i: number) =>
                            row?.isBalloon ? (
                              <g
                                key={`balloon-${i}`}
                                role="img"
                                aria-label={`Note maturity month ${row.month}`}
                              >
                                <polygon
                                  points={`${layout.xCenter(i) - 4},${layout.plotBottom + 16} ${layout.xCenter(i) + 4},${layout.plotBottom + 16} ${layout.xCenter(i)},${layout.plotBottom + 9}`}
                                  fill="var(--acr-warn)"
                                />
                              </g>
                            ) : null,
                          )}
                        </>
                      )}
                    />
                  </div>
                  </div>
                  <p className="text-xs text-muted-foreground mt-2">
                    <span aria-hidden="true">▲</span>
                    <span className="ml-1">Triangles below the axis mark note maturity months. The band is an illustrative ±25% sensitivity.</span>
                  </p>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="acr-section-h2 text-section-h2">Monthly cash flow projection</CardTitle>
                <CardDescription>Projected income, expenses, and net cash flow over the next 12 months.</CardDescription>
              </CardHeader>
              <CardContent>
                <div
                  role="img"
                  aria-label={`Monthly income vs. expenses bar chart over ${monthlyChartData.length} months. Total income ${formatDollar(monthlyChartData.reduce((s: number, m: any) => s + (m.Income || 0), 0))}, total expenses ${formatDollar(monthlyChartData.reduce((s: number, m: any) => s + (m.Expenses || 0), 0))}.`}
                >
                  <div className="h-[320px]">
                    <CartesianChart
                      data={monthlyChartData}
                      xKey="month"
                      fontSize={11}
                      margin={{ left: 80 }}
                      grid
                      legend
                      yTickFormatter={(v) => formatDollar(v)}
                      referenceLines={[{ y: 0, stroke: chartColor(3) }]}
                      series={[
                        { key: "Income", kind: "bar", color: chartColor(0), valueFormatter: (v) => formatDollar(v) },
                        { key: "Expenses", kind: "bar", color: chartColor(4), valueFormatter: (v) => formatDollar(v) },
                      ]}
                    />
                  </div>
                </div>

                {/* Net cash flow area */}
                <div
                  role="img"
                  aria-label={`Net cash flow area chart over ${monthlyChartData.length} months. Total net ${formatDollar(monthlyChartData.reduce((s: number, m: any) => s + (m['Net cash flow'] || 0), 0))}.`}
                  className="mt-4"
                >
                  <div className="h-[160px]">
                    <CartesianChart
                      data={monthlyChartData}
                      xKey="month"
                      fontSize={11}
                      margin={{ left: 80 }}
                      grid
                      yTickFormatter={(v) => formatDollar(v)}
                      referenceLines={[{ y: 0, stroke: chartColor(3) }]}
                      series={[
                        {
                          key: "Net cash flow",
                          label: "Net cash flow",
                          kind: "area",
                          color: chartColor(5),
                          fill: chartColor(6),
                          strokeWidth: 2,
                          valueFormatter: (v) => formatDollar(v),
                        },
                      ]}
                    />
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── BREAKDOWN ── */}
          <TabsContent value="breakdown" className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <Card>
                <CardHeader>
                  <CardTitle className="acr-section-h2 text-section-h2">Income by source</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <ul className="space-y-3" aria-label="Income by source">
                    {incomeBreakdown.map((item) => {
                      const pct = (item.value / summary.totalProjectedIncome) * 100;
                      const label = humanize(item.name);
                      return (
                        <li key={item.name} className="space-y-1">
                          <div className="flex justify-between text-sm">
                            <span>{label}</span>
                            <span className="font-medium tabular-nums">{formatDollar(item.value)}</span>
                          </div>
                          <Progress
                            value={pct}
                            className="h-2"
                            role="progressbar"
                            aria-valuenow={Math.round(pct)}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${label}: ${formatDollar(item.value)}, ${pct.toFixed(1)}% of projected income`}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="acr-section-h2 text-section-h2">Expenses by category</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <ul className="space-y-3" aria-label="Expenses by category">
                    {Object.entries(summary.expensesByCategory).map(([cat, amt]: [string, any]) => {
                      const pct = (amt / summary.totalProjectedExpenses) * 100;
                      const label = humanize(cat);
                      return (
                        <li key={cat} className="space-y-1">
                          <div className="flex justify-between text-sm">
                            <span>{label}</span>
                            <span className="font-medium text-acr-neg tabular-nums">{formatDollar(amt)}</span>
                          </div>
                          <Progress
                            value={pct}
                            className="h-2"
                            role="progressbar"
                            aria-valuenow={Math.round(pct)}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`${label}: ${formatDollar(amt)}, ${pct.toFixed(1)}% of projected expenses`}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* ── HIGH-RISK NOTES ── */}
          <TabsContent value="risk" className="space-y-4">
            {highRiskError ? (
              <QueryErrorState
                error={highRiskErrorObj as Error}
                onRetry={() => refetchHighRisk()}
                isRetrying={highRiskFetching}
                compact
                title="Couldn't load high-risk notes"
                description="Your notes are unchanged. Try again."
                testId="cash-flow-high-risk-error"
              />
            ) : !highRiskData ? (
              <Skeleton className="h-24 w-full" />
            ) : highRisk.length === 0 ? (
              /* Canonical EmptyState — _noOp: true because this is a good-news zero-state; no CTA needed. */
              // TODO(cta): when note filtering ships, add "View all notes" CTA here.
              <EmptyState
                icon={Shield}
                headline="No high-risk notes"
                subtitle="Portfolio looks healthy — no notes have triggered the risk threshold."
                cta={{ label: "", _noOp: true }}
                actionIcon={null}
              />
            ) : (
              <ul className="space-y-4" aria-label="High-risk notes">
                {highRisk.map(({ note, riskScore, riskFactors }: any) => (
                  <li key={note.id}>
                    <Card className="border-acr-warn-soft dark:border-acr-warn-soft">
                      <CardContent className="pt-4 pb-4">
                        <div className="flex items-start justify-between gap-4">
                          <div className="flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <p className="font-medium">Note <span className="tabular-nums">#{note.id}</span></p>
                              <Badge
                                className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft/30 dark:text-acr-warn-soft-ink"
                                aria-label={`Risk score ${riskScore.toFixed(0)} percent`}
                              >
                                Risk: <span className="tabular-nums ml-1">{riskScore.toFixed(0)}%</span>
                              </Badge>
                              {note.paymentPattern && (
                                <Badge className={PATTERN_STYLES[note.paymentPattern]?.color || ''}>
                                  {PATTERN_STYLES[note.paymentPattern]?.icon}
                                  <span className="ml-1">{PATTERN_STYLES[note.paymentPattern]?.label || note.paymentPattern}</span>
                                </Badge>
                              )}
                            </div>
                            <p className="text-sm text-muted-foreground mt-1">
                              Balance: <span className="tabular-nums">{note.balance ? formatDollar(note.balance) : '—'}</span> ·
                              Rate: <span className="tabular-nums">{note.interestRate ?? '—'}%</span>
                            </p>
                          </div>
                        </div>

                        {riskFactors?.length > 0 && (
                          <ul className="mt-3 space-y-2" aria-label="Risk factors">
                            {riskFactors.slice(0, 3).map((f: any, i: number) => (
                              <li key={i} className="flex items-start gap-2 text-sm">
                                <span className={`shrink-0 font-medium ${IMPACT_STYLES[f.impact]}`}>
                                  {f.impact.toUpperCase()}
                                </span>
                                <span className="text-muted-foreground">{f.factor}</span>
                                {f.mitigation && (
                                  <span className="text-xs text-acr-pos dark:text-acr-pos ml-1">
                                    → {f.mitigation}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
          </TabsContent>

          {/* ── INSIGHTS ── */}
          {insights.length > 0 && (
            <TabsContent value="insights" className="space-y-4">
              <ul className="space-y-4" aria-label="AI insights">
                {insights.map((insight: any, i: number) => (
                  <li key={i}>
                    <Card>
                      <CardContent className="pt-4 pb-4">
                        <div className="flex items-start gap-3">
                          <div
                            aria-hidden="true"
                            className={`p-1.5 rounded ${insight.urgency === 'critical' || insight.urgency === 'high' ? 'bg-acr-neg-soft' : 'bg-acr-accent/10'}`}
                          >
                            <Zap className={`w-4 h-4 ${insight.urgency === 'critical' || insight.urgency === 'high' ? 'text-acr-neg' : 'text-acr-accent'}`} />
                          </div>
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <Badge className={URGENCY_STYLES[insight.urgency] || ''}>
                                {humanize(insight.urgency)}
                              </Badge>
                              <span className="text-xs text-muted-foreground">{humanize(insight.type ?? '')}</span>
                            </div>
                            <p className="text-sm">{insight.message}</p>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            </TabsContent>
          )}

          {/* ── ACCURACY ── */}
          {accuracy && (
            <TabsContent value="accuracy" className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle className="acr-section-h2 text-section-h2">Forecast accuracy — last 6 months</CardTitle>
                  <CardDescription>
                    Overall accuracy: <span className="tabular-nums">{(accuracy.overallAccuracy * 100).toFixed(1)}%</span>
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {accuracy.forecasts?.length > 0 ? (
                    <ul className="space-y-4" aria-label="Historical forecast comparisons">
                      {accuracy.forecasts.map((f: any) => (
                        <li key={f.forecastId} className="space-y-2 pb-4 border-b last:border-b-0">
                          <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Forecast <span className="tabular-nums">#{f.forecastId}</span></span>
                            <span className={`tabular-nums ${Math.abs(f.variancePercent) < 10 ? 'text-acr-pos' : 'text-acr-warn'}`}>
                              Income variance: {f.variancePercent.toFixed(1)}%
                            </span>
                          </div>
                          <dl className="grid grid-cols-2 gap-4 text-sm">
                            <div>
                              <dt className="text-muted-foreground">Projected income</dt>
                              <dd className="font-medium tabular-nums">{formatDollar(f.projectedIncome)}</dd>
                            </div>
                            <div>
                              <dt className="text-muted-foreground">Actual income</dt>
                              <dd className="font-medium tabular-nums">{formatDollar(f.actualIncome)}</dd>
                            </div>
                          </dl>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-muted-foreground text-sm">No historical comparison data available yet.</p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>
          )}
        </Tabs>
      )}
    </div>
  );
}
