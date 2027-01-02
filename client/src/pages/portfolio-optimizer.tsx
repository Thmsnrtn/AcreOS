import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { usd } from '@/lib/format';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';
import { CartesianChart, PieChart } from "@/components/ui/chart";

import {
  CHART_COLORS,
  chartColorVar,
  CHART_POS,
  CHART_NEG,
  CHART_WARN,
} from '@/lib/chart-colors';
import { format } from 'date-fns';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/empty-state';
import { QueryErrorState } from '@/components/query-error-state';
import {
  BarChart2,
  RefreshCw,
  AlertTriangle,
  Layers,
  DollarSign,
  Activity,
  MapPin,
  Shield,
} from 'lucide-react';

// P1 money-precision: K/M compact bands kept for hero portfolio numbers (Monte
// Carlo dashboards prioritize readability of $1.2M/$5K outcomes over cents).
// Sub-$1K fall-through swapped to canonical usd(noCents); negative values
// route through usd via abs+sign-prefix so the canonical formatter stays at the
// boundary.
function formatDollar(n: number) {
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(0)}K`;
  return `${sign}${usd(abs, { noCents: true })}`;
}

const signedPct1 = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

interface PortfolioMetrics {
  totalValue: number | null;
  totalProperties: number;
  propertiesWithoutValue: number;
  propertiesAtPurchasePrice: number;
  totalAcres: number;
  propertiesWithoutAcres: number;
}

interface Holding {
  propertyId: string;
  address: string;
  county: string;
  state: string;
  currentValue: number | null;
  valueSource: 'market_value' | 'purchase_price' | null;
}

interface SimulationRun {
  createdAt: string;
  timeHorizonMonths: number;
  /** Percent, both. */
  assumptions: { appreciationRate: { likely: number }; marketVolatility: number };
  results: {
    scenarios: Record<'pessimistic' | 'base' | 'optimistic', { value: number; roi: number }>;
    timeline: { year: number; values: Record<'p10' | 'p25' | 'p50' | 'p75' | 'p90', number> }[];
  };
}

interface Diversification {
  byState: { state: string; percentage: number }[];
  byPropertyType: { type: string; percentage: number }[];
  byAcreSize: { range: string; percentage: number }[];
  concentrationScore: number;
  notScored: ('type' | 'size')[];
  topRisks: string[];
}

function MetricCard({ label, value, sub, icon }: { label: string; value: string; sub?: string; icon: JSX.Element }) {
  return (
    <Card>
      <CardContent className="pt-5">
        <div className="flex items-start justify-between">
          <div>
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="text-2xl font-bold tabular-nums mt-0.5 m-0">{value}</dd>
            {sub && <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>}
          </div>
          <div className="text-muted-foreground" aria-hidden="true">{icon}</div>
        </div>
      </CardContent>
    </Card>
  );
}

export default function PortfolioOptimizerPage() {
  useDocumentTitle('Portfolio optimizer');
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [yearsForward, setYearsForward] = useState('5');

  const {
    data: metricsData,
    isLoading: metricsLoading,
    isError: metricsIsError,
    error: metricsError,
    refetch: refetchMetrics,
    isRefetching: metricsRefetching,
  } = useQuery<{ metrics: PortfolioMetrics | null; holdings: Holding[] }>({
    queryKey: ['portfolio-optimizer', 'metrics'],
    queryFn: async () => {
      const res = await fetch('/api/portfolio-optimizer/metrics', { credentials: 'include' });
      if (!res.ok) throw new Error(`${res.status}: Couldn't load portfolio metrics`);
      return res.json();
    },
  });

  const {
    data: simulationsData,
    isLoading: simsLoading,
    isError: simsIsError,
    error: simsError,
    refetch: refetchSims,
    isRefetching: simsRefetching,
  } = useQuery<{ simulations: SimulationRun[]; hasOldRuns: boolean }>({
    queryKey: ['portfolio-optimizer', 'simulations'],
    queryFn: async () => {
      const res = await fetch('/api/portfolio-optimizer/simulations', { credentials: 'include' });
      if (!res.ok) throw new Error(`${res.status}: Couldn't load simulation results`);
      return res.json();
    },
  });

  const {
    data: diversData,
    isLoading: diversLoading,
    isError: diversIsError,
    error: diversError,
    refetch: refetchDivers,
    isRefetching: diversRefetching,
  } = useQuery<{ diversification: Diversification | null }>({
    queryKey: ['portfolio-optimizer', 'diversification'],
    queryFn: async () => {
      const res = await fetch('/api/portfolio-optimizer/diversification', { credentials: 'include' });
      if (!res.ok) throw new Error(`${res.status}: Couldn't load diversification analysis`);
      return res.json();
    },
  });

  const simulateMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/portfolio-optimizer/simulate', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yearsForward: parseInt(yearsForward), numSimulations: 10000 }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || err.error || 'Simulation failed');
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: 'Simulation done', description: '10,000 runs, using the assumptions shown on the page.' });
      queryClient.invalidateQueries({ queryKey: ['portfolio-optimizer', 'simulations'] });
    },
    onError: (err: Error) => {
      toast({ title: "Couldn't run simulation", description: `${err.message} — your prior simulation results are still available.`, variant: 'destructive' });
    },
  });

  const metrics = metricsData?.metrics;
  const holdings = metricsData?.holdings ?? [];
  const latestSim = simulationsData?.simulations?.[0];
  const diversification = diversData?.diversification;

  // Build timeline chart data from latest simulation
  const timelineData = latestSim?.results.timeline.map((t) => ({
    year: `Y${t.year}`,
    p10: Math.round(t.values.p10),
    p25: Math.round(t.values.p25),
    p50: Math.round(t.values.p50),
    p75: Math.round(t.values.p75),
    p90: Math.round(t.values.p90),
  })) ?? [];

  // Shown in place of a tab's content when nothing owned has a value yet.
  const noValues = (testId: string) => (
    <EmptyState
      icon={Layers}
      headline="No property values yet"
      subtitle="Add a market value or a purchase price to a property you own, and this fills in."
      cta={{ label: 'Go to Properties', href: '/properties', 'data-testid': `${testId}-properties` }}
      testId={testId}
    />
  );
  // One answer for the two tabs drawn from the same read.
  const diversificationState = (testId: string) =>
    diversLoading ? (
      <Skeleton className="h-64 w-full" announceText="Loading how your value is spread" />
    ) : diversIsError ? (
      <QueryErrorState
        error={diversError as Error}
        onRetry={() => refetchDivers()}
        isRetrying={diversRefetching}
        title="Couldn't load how your value is spread"
        compact
      />
    ) : (
      noValues(testId)
    );

  return (
    <div className="container mx-auto p-6 space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-3xl font-bold flex items-center gap-2">
          <BarChart2 className="w-8 h-8 text-primary" aria-hidden="true" />
          Portfolio optimizer
        </h1>
        <p className="text-muted-foreground mt-1">
          See how the value of the land you own is spread, and what it could be worth under stated assumptions.
        </p>
      </div>

      {/* Metrics row */}
      {metricsLoading && (
        <div className="space-y-6" aria-busy="true" aria-label="Loading portfolio metrics">
          {/* Shaped like the metric cards + tab content this replaces. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {Array.from({ length: 2 }).map((_, i) => (
              <Card key={i}>
                <CardContent className="pt-5 space-y-2">
                  <Skeleton className="h-4 w-24" announce={i === 0} announceText="Loading portfolio metrics" />
                  <Skeleton className="h-8 w-28" announce={false} />
                  <Skeleton className="h-3 w-32" announce={false} />
                </CardContent>
              </Card>
            ))}
          </div>
          <Skeleton className="h-10 w-full max-w-2xl" announce={false} />
          <Card>
            <CardHeader>
              <Skeleton className="h-5 w-64" announce={false} />
              <Skeleton className="h-4 w-80 max-w-full" announce={false} />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-64 w-full" announce={false} />
            </CardContent>
          </Card>
        </div>
      )}

      {metricsIsError && !metricsLoading && (
        <QueryErrorState
          error={metricsError as Error}
          onRetry={() => refetchMetrics()}
          isRetrying={metricsRefetching}
          title="Couldn't load your portfolio"
        />
      )}

      {metrics && (
        <div className="space-y-2">
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 m-0">
            <MetricCard
              label="Portfolio value"
              value={metrics.totalValue === null ? '—' : formatDollar(metrics.totalValue)}
              sub={
                metrics.totalValue === null
                  ? 'No property you own has a value yet'
                  : `From ${plural(metrics.totalProperties - metrics.propertiesWithoutValue, 'property', 'properties')} with a value`
              }
              icon={<DollarSign className="w-5 h-5" aria-hidden="true" />}
            />
            <MetricCard
              label="Properties you own"
              value={metrics.totalProperties.toLocaleString()}
              sub={
                `${Math.round(metrics.totalAcres).toLocaleString()} acres` +
                (metrics.propertiesWithoutAcres > 0
                  ? ` (acreage missing on ${metrics.propertiesWithoutAcres.toLocaleString()})`
                  : '')
              }
              icon={<MapPin className="w-5 h-5" aria-hidden="true" />}
            />
          </dl>
          {metrics.propertiesWithoutValue > 0 && (
            <p className="text-sm text-muted-foreground" data-testid="text-left-out">
              {plural(metrics.propertiesWithoutValue, 'property has', 'properties have')} no market value or purchase price, so {metrics.propertiesWithoutValue === 1 ? 'it is' : 'they are'} left out of the values, charts and simulation below.
            </p>
          )}
          {metrics.propertiesAtPurchasePrice > 0 && (
            <p className="text-sm text-muted-foreground" data-testid="text-at-purchase-price">
              {plural(metrics.propertiesAtPurchasePrice, 'property is', 'properties are')} counted at the purchase price, because no market value is recorded.
            </p>
          )}
        </div>
      )}

      {!metrics && !metricsLoading && !metricsIsError && (
        <EmptyState
          icon={BarChart2}
          headline="No portfolio holdings yet"
          subtitle='Mark a property as "owned" and give it a value to see how your land is spread and to run a simulation.'
          cta={{
            label: 'Add your first property',
            href: '/properties',
            'data-testid': 'optimizer-empty-add-property',
          }}
          testId="optimizer-empty-state"
        />
      )}

      {metrics && (
        <RequiredDisclaimer type="financial" className="mb-4" />
      )}

      {metrics && (
        <Tabs defaultValue="monte-carlo">
          <TabsList className="flex-wrap">
            <TabsTrigger value="monte-carlo">Monte Carlo</TabsTrigger>
            <TabsTrigger value="diversification">Diversification</TabsTrigger>
            <TabsTrigger value="stress-test">Stress Test</TabsTrigger>
            <TabsTrigger value="attribution">By Property</TabsTrigger>
            <TabsTrigger value="comparison">Concentration</TabsTrigger>
          </TabsList>

          {/* ── MONTE CARLO ── */}
          <TabsContent value="monte-carlo" className="space-y-6">
            {metrics.totalValue !== null && (
            <div className="flex flex-wrap items-center gap-3">
              <Select value={yearsForward} onValueChange={setYearsForward}>
                <SelectTrigger className="w-28" aria-label="Years to simulate">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="3">3 years</SelectItem>
                  <SelectItem value="5">5 years</SelectItem>
                  <SelectItem value="10">10 years</SelectItem>
                  <SelectItem value="20">20 years</SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                onClick={() => simulateMutation.mutate()}
                disabled={simulateMutation.isPending}
              >
                <RefreshCw aria-hidden="true" className={`w-4 h-4 mr-2 ${simulateMutation.isPending ? 'animate-spin' : ''}`} />
                {simulateMutation.isPending ? 'Running 10,000 simulations…' : 'Run simulation'}
              </Button>
              {latestSim && (
                <span className="text-sm text-muted-foreground">
                  Last run: {format(new Date(latestSim.createdAt), 'MMM d, yyyy')}
                </span>
              )}
            </div>
            )}

            {simsLoading && (
              <div className="space-y-6" aria-busy="true" aria-label="Loading simulation results">
                {/* Shaped like the scenario cards + timeline chart below. */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <Card key={i}>
                      <CardHeader className="pb-2">
                        <Skeleton className="h-4 w-36" announce={i === 0} announceText="Loading simulation results" />
                      </CardHeader>
                      <CardContent className="space-y-2">
                        <Skeleton className="h-8 w-24" announce={false} />
                        <Skeleton className="h-4 w-20" announce={false} />
                      </CardContent>
                    </Card>
                  ))}
                </div>
                <Card>
                  <CardHeader>
                    <Skeleton className="h-5 w-72 max-w-full" announce={false} />
                  </CardHeader>
                  <CardContent>
                    <Skeleton className="h-72 w-full" announce={false} />
                  </CardContent>
                </Card>
              </div>
            )}

            {simsIsError && !simsLoading && (
              <QueryErrorState
                error={simsError as Error}
                onRetry={() => refetchSims()}
                isRetrying={simsRefetching}
                title="Couldn't load simulation results"
                compact
              />
            )}

            {!simsLoading && !simsIsError && (latestSim ? (
              <>
                {/* The rate and swing are the ones this run used, read from the
                    saved run, so the words cannot drift from the figures. */}
                <p className="text-sm text-muted-foreground" data-testid="text-simulation-assumptions">
                  These figures rest on assumptions, not on your market. Starting from {formatDollar(latestSim.results.timeline[0].values.p50)}, every property is assumed to gain about {latestSim.assumptions.appreciationRate.likely}% a year, and about two years in three are assumed to come within {latestSim.assumptions.marketVolatility} points of that. Read them as an illustration, not as a forecast of what your land will be worth.
                </p>
                {/* Scenario summary */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <Card className="border-acr-neg-soft dark:border-acr-neg-soft">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm text-acr-neg dark:text-acr-neg">Low (1 run in 10 ends below this)</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold">{formatDollar(latestSim.results.scenarios.pessimistic.value)}</div>
                      <div className="text-sm text-muted-foreground">{signedPct1(latestSim.results.scenarios.pessimistic.roi)} over {latestSim.timeHorizonMonths / 12} years</div>
                    </CardContent>
                  </Card>
                  <Card className="border-primary dark:border-primary/50">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm text-primary">Middle (half end below, half above)</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold">{formatDollar(latestSim.results.scenarios.base.value)}</div>
                      <div className="text-sm text-muted-foreground">{signedPct1(latestSim.results.scenarios.base.roi)} over {latestSim.timeHorizonMonths / 12} years</div>
                    </CardContent>
                  </Card>
                  <Card className="border-acr-pos-soft dark:border-acr-pos-soft">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-sm text-acr-pos dark:text-acr-pos">High (1 run in 10 ends above this)</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="text-2xl font-bold">{formatDollar(latestSim.results.scenarios.optimistic.value)}</div>
                      <div className="text-sm text-muted-foreground">{signedPct1(latestSim.results.scenarios.optimistic.roi)} over {latestSim.timeHorizonMonths / 12} years</div>
                    </CardContent>
                  </Card>
                </div>

                {/* Timeline chart */}
                {timelineData.length > 0 && (
                  <Card>
                    <CardHeader>
                      <CardTitle>Portfolio Value Distribution Over Time</CardTitle>
                      <CardDescription>
                        Shaded bands run from the low to the high end of the simulated runs
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div role="img" aria-label={`Portfolio value distribution over ${timelineData.length - 1} years with 10th–90th percentile bands from Monte Carlo simulation`}>
                      <div className="h-[300px]">
                        <CartesianChart
                          data={timelineData}
                          xKey="year"
                          margin={{ top: 10, right: 10, left: 80 }}
                          grid
                          legend
                          yTickFormatter={(v) => formatDollar(v)}
                          series={[
                            // Percentile fan: one themed color per band, translucent
                            // fills so overlapping bands read as a distribution.
                            { key: "p90", label: "P90th %ile", kind: "area", stackId: "a", color: chartColorVar(0), fill: chartColorVar(0), fillOpacity: 0.12, valueFormatter: (v) => formatDollar(v) },
                            { key: "p75", label: "P75th %ile", kind: "area", stackId: "b", color: chartColorVar(1), fill: chartColorVar(1), fillOpacity: 0.16, valueFormatter: (v) => formatDollar(v) },
                            { key: "p50", label: "P50th %ile", kind: "area", stackId: "c", color: chartColorVar(2), fill: chartColorVar(2), fillOpacity: 0.2, strokeWidth: 2, valueFormatter: (v) => formatDollar(v) },
                            { key: "p25", label: "P25th %ile", kind: "area", stackId: "d", color: chartColorVar(3), fill: chartColorVar(3), fillOpacity: 0.16, valueFormatter: (v) => formatDollar(v) },
                            { key: "p10", label: "P10th %ile", kind: "area", stackId: "e", color: chartColorVar(4), fill: chartColorVar(4), fillOpacity: 0.12, valueFormatter: (v) => formatDollar(v) },
                          ]}
                        />
                      </div>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </>
            ) : metrics.totalValue === null ? (
              noValues('optimizer-sims-no-values')
            ) : (
              <EmptyState
                icon={Activity}
                headline={simulationsData?.hasOldRuns ? 'Run it again to see the right figures' : 'No simulation yet'}
                subtitle={
                  simulationsData?.hasOldRuns
                    ? 'Your earlier simulations grew your land far too fast, so their figures were wrong and are no longer shown. A new run puts that right.'
                    : 'Run 10,000 simulated futures to see a low, middle and high value for the land you own, under assumptions stated beside the result.'
                }
                cta={{
                  label: simulateMutation.isPending ? 'Running simulations…' : 'Run simulation',
                  onClick: () => simulateMutation.mutate(),
                  'data-testid': 'optimizer-empty-simulate',
                }}
                actionIcon={RefreshCw}
                testId="optimizer-sims-empty"
              />
            ))}
          </TabsContent>

          {/* ── DIVERSIFICATION ── */}
          <TabsContent value="diversification" className="space-y-6">
            {diversification ? (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* By State */}
                  <Card>
                    <CardHeader>
                      <CardTitle>By State</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div role="img" aria-label={`Portfolio distribution by state across ${diversification.byState.length} states: ${diversification.byState.map((s) => `${s.state} ${s.percentage.toFixed(0)}%`).join(", ")}`}>
                      <div className="h-[200px]">
                        <PieChart
                          data={diversification.byState}
                          dataKey="percentage"
                          nameKey="state"
                          outerRadius={80}
                          label={(slice) => `${slice.name} ${slice.value.toFixed(0)}%`}
                          tooltipValueLabel="Share"
                          valueFormatter={(v) => `${v.toFixed(1)}%`}
                        />
                      </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* By Property Type */}
                  <Card>
                    <CardHeader>
                      <CardTitle>By Property Type</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-3">
                        {diversification.byPropertyType.map(({ type, percentage }) => (
                          <div key={type} className="space-y-1">
                            <div className="flex justify-between text-sm">
                              <span>{type}</span>
                              <span className="text-muted-foreground">{percentage.toFixed(1)}%</span>
                            </div>
                            <Progress value={percentage} className="h-2" aria-label={`${type} share of value`} />
                          </div>
                        ))}
                      </div>
                    </CardContent>
                  </Card>

                  {/* By Acre Size */}
                  <Card>
                    <CardHeader>
                      <CardTitle>By Acreage Range</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <div role="img" aria-label={`Portfolio distribution by acreage range across ${diversification.byAcreSize.length} buckets`}>
                      <div className="h-[200px]">
                        <CartesianChart
                          data={diversification.byAcreSize}
                          xKey="range"
                          fontSize={11}
                          grid
                          yTickFormatter={(v) => `${v.toFixed(0)}%`}
                          series={[
                            { key: "percentage", label: "Share", kind: "bar", color: CHART_COLORS[2], valueFormatter: (v) => `${v.toFixed(1)}%` },
                          ]}
                        />
                      </div>
                      </div>
                    </CardContent>
                  </Card>

                  {/* Concentration score */}
                  <Card>
                    <CardHeader>
                      <CardTitle>Diversification Score</CardTitle>
                      <CardDescription>0 means it is all in one place. Higher means more spread out.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      <div className="flex items-center gap-4">
                        <div className="text-5xl font-bold text-primary">
                          {Math.round(diversification.concentrationScore)}
                        </div>
                        <div className="text-sm text-muted-foreground">/ 100</div>
                      </div>
                      <Progress value={diversification.concentrationScore} className="h-3" aria-label="Diversification score" />

                      {diversification.notScored.length > 0 && (
                        <p className="text-sm text-muted-foreground" data-testid="text-not-scored">
                          {diversification.notScored.map((d) => (d === 'type' ? 'Zoning' : 'Acreage')).join(' and ')} isn't recorded on every property, so the score leaves {diversification.notScored.length === 1 ? 'it' : 'them'} out.
                        </p>
                      )}

                      {diversification.topRisks.length > 0 && (
                        <div className="space-y-2 pt-2">
                          <p className="text-sm font-medium text-acr-warn dark:text-acr-warn flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> Where it is concentrated
                          </p>
                          {diversification.topRisks.map((r: string, i: number) => (
                            <p key={i} className="text-sm text-muted-foreground">• {r}</p>
                          ))}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </>
            ) : (
              diversificationState('optimizer-diversification-empty')
            )}
          </TabsContent>

          {/* ── STRESS TEST ── */}
          <TabsContent value="stress-test" className="space-y-6">
            <StressTestTab totalValue={metrics?.totalValue} />
          </TabsContent>

          {/* ── BY PROPERTY ── */}
          <TabsContent value="attribution" className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>What makes up the total</CardTitle>
                <CardDescription>Each property you own and its share of the portfolio value</CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="divide-y divide-border" data-testid="list-by-property">
                  {holdings.map((h) => (
                    <li key={h.propertyId} className="py-3 flex items-start justify-between gap-3" data-testid={`row-holding-${h.propertyId}`}>
                      <div className="min-w-0">
                        <p className="font-medium truncate">{h.address || `Property ${h.propertyId}`}</p>
                        <p className="text-xs text-muted-foreground">{h.county}, {h.state}</p>
                      </div>
                      <div className="text-right shrink-0">
                        {h.currentValue === null || metrics.totalValue === null ? (
                          <p className="text-sm text-muted-foreground">No value recorded</p>
                        ) : (
                          <>
                            <p className="font-medium tabular-nums">{formatDollar(h.currentValue)}</p>
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {((h.currentValue / metrics.totalValue) * 100).toFixed(1)}% of total
                              {h.valueSource === 'purchase_price' ? ' · purchase price' : ''}
                            </p>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── CONCENTRATION vs EQUAL-WEIGHT BENCHMARK ── */}
          <TabsContent value="comparison" className="space-y-6">
            <Card>
              <CardHeader>
                <CardTitle>Current Allocation vs Equal-Weight Benchmark</CardTitle>
                <CardDescription>
                  Your concentration by state beside an equal-weight spread — the wider the gap, the more concentrated you are in that state
                </CardDescription>
              </CardHeader>
              <CardContent>
                {diversification ? (
                  <div role="img" aria-label={`Current allocation vs equal-weight benchmark by state across ${diversification.byState.length} states`}>
                  <div className="h-[300px]">
                    <CartesianChart
                      data={diversification.byState.map((d, _i, arr) => ({
                        label: d.state,
                        current: Math.round(d.percentage),
                        // An even spread across the states already held.
                        benchmark: Math.round(100 / arr.length),
                      }))}
                      xKey="label"
                      fontSize={11}
                      margin={{ top: 10, right: 10 }}
                      grid
                      legend
                      yTickFormatter={(v) => `${v}%`}
                      series={[
                        { key: "current", label: "Current %", kind: "bar", color: CHART_COLORS[0], valueFormatter: (v) => `${v}%` },
                        { key: "benchmark", label: "Equal-weight %", kind: "bar", color: CHART_COLORS[1], valueFormatter: (v) => `${v}%` },
                      ]}
                    />
                  </div>
                  </div>
                ) : (
                  diversificationState('optimizer-comparison-empty')
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

// ─── Stress Test Component ────────────────────────────────────────────────────

const STRESS_SCENARIOS = [
  {
    id: "recession_mild",
    label: "Mild Recession",
    description: "Land prices fall 12% and credit tightens",
    priceImpact: -0.12,
    color: CHART_WARN,
  },
  {
    id: "recession_severe",
    label: "Severe Recession",
    description: "Land prices fall 30% and the market freezes",
    priceImpact: -0.30,
    color: CHART_NEG,
  },
  {
    id: "rate_shock",
    label: "Interest Rate Shock",
    description: "Land prices fall 15% as borrowing gets costly",
    priceImpact: -0.15,
    color: CHART_COLORS[3],
  },
  {
    id: "drought",
    label: "Agricultural Drought",
    description: "Land prices fall 20% after a long drought",
    priceImpact: -0.20,
    color: CHART_COLORS[1],
  },
  {
    id: "inflation_surge",
    label: "Inflation Surge",
    description: "Land prices rise 8% with everything else",
    priceImpact: 0.08,
    color: CHART_POS,
  },
];

function StressTestTab({ totalValue: measured }: { totalValue: number | null | undefined }) {
  const [selectedScenario, setSelectedScenario] = useState(STRESS_SCENARIOS[0]);

  // The stress test applies a scenario to THIS portfolio's measured value —
  // the page's own /metrics read (roadmap W10.1). It used to GET
  // /api/portfolio-optimizer/simulate, a route that only exists as POST, so
  // the read always failed and the tab stress-tested an invented $500,000.
  const totalValue = Number(measured);
  if (!(totalValue > 0)) {
    return (
      <EmptyState
        icon={Activity}
        headline="No portfolio value to stress-test yet"
        subtitle="The stress test applies each scenario to your portfolio's value. Mark a property as owned with a value, and it appears here."
        cta={{ label: "Go to Properties", href: "/properties", "data-testid": "stress-test-empty-properties" }}
        testId="stress-test-empty"
      />
    );
  }
  const stressedValue = totalValue * (1 + selectedScenario.priceImpact);
  const loss = totalValue - stressedValue;
  const lossPercent = Math.abs(selectedScenario.priceImpact * 100).toFixed(0);

  const barData = STRESS_SCENARIOS.map(s => ({
    name: s.label.split(" ").slice(0, 2).join(" "),
    impact: Math.round(s.priceImpact * 100),
    color: s.color,
  }));

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground" data-testid="text-stress-assumptions">
        Each scenario is a "what if". The percentages are ones we picked to show the size of a change, not forecasts and not past results.
      </p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Scenario selector */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Select Stress Scenario</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {STRESS_SCENARIOS.map(s => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedScenario(s)}
                  aria-pressed={selectedScenario.id === s.id}
                  className={`w-full text-left p-3 rounded-card border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    selectedScenario.id === s.id ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40 active:bg-muted/60"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <div className="w-3 h-3 rounded-full flex-shrink-0" style={{ backgroundColor: s.color }} aria-hidden="true" />
                    <span className="text-sm font-medium">{s.label}</span>
                    <span className={`text-sm ml-auto font-semibold ${s.priceImpact < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
                      {s.priceImpact > 0 ? "+" : ""}{(s.priceImpact * 100).toFixed(0)}%
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5 ml-5">{s.description}</p>
                </button>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Stress test results */}
        <div className="space-y-3">
          <Card className={selectedScenario.priceImpact < 0 ? "border-acr-neg-soft dark:border-acr-neg-soft" : "border-acr-pos-soft dark:border-acr-pos-soft"}>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">{selectedScenario.label} Impact</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">Current Value</p>
                  <p className="text-xl font-bold">{formatDollar(totalValue)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Stressed Value</p>
                  <p className={`text-xl font-bold ${selectedScenario.priceImpact < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
                    {formatDollar(stressedValue)}
                  </p>
                </div>
              </div>
              <div className="p-3 bg-muted/40 rounded-card">
                <p className="text-sm font-medium">
                  {selectedScenario.priceImpact < 0 ? "Portfolio Loss:" : "Portfolio Gain:"}
                  <span className={`ml-2 ${selectedScenario.priceImpact < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
                    {selectedScenario.priceImpact < 0 ? "-" : "+"}{formatDollar(Math.abs(loss))} ({lossPercent}%)
                  </span>
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Mitigation Strategies</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-1.5">
                {selectedScenario.priceImpact < -0.2 && (
                  <li className="text-xs flex items-start gap-1.5">
                    <Shield className="h-3 w-3 text-acr-accent flex-shrink-0 mt-0.5" />
                    Build cash reserves (6-12 months of expenses)
                  </li>
                )}
                <li className="text-xs flex items-start gap-1.5">
                  <Shield className="h-3 w-3 text-acr-accent flex-shrink-0 mt-0.5" />
                  Diversify across states to reduce geographic concentration
                </li>
                <li className="text-xs flex items-start gap-1.5">
                  <Shield className="h-3 w-3 text-acr-accent flex-shrink-0 mt-0.5" />
                  Prioritize seller-financed notes for stable cash flow
                </li>
                {selectedScenario.id === "rate_shock" && (
                  <li className="text-xs flex items-start gap-1.5">
                    <Shield className="h-3 w-3 text-acr-accent flex-shrink-0 mt-0.5" />
                    Lock in fixed-rate financing before rate increases
                  </li>
                )}
                {selectedScenario.id === "recession_severe" && (
                  <li className="text-xs flex items-start gap-1.5">
                    <Shield className="h-3 w-3 text-acr-accent flex-shrink-0 mt-0.5" />
                    Identify distressed sellers — opportunistic buying window
                  </li>
                )}
              </ul>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Scenario comparison chart */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">All Scenarios Comparison</CardTitle>
        </CardHeader>
        <CardContent>
          <div role="img" aria-label={`All scenarios price impact comparison across ${barData.length} scenarios: ${barData.map(b => `${b.name} ${b.impact}%`).join(", ")}`}>
          <div className="h-[200px]">
            <CartesianChart
              data={barData}
              xKey="name"
              fontSize={11}
              grid
              yTickFormatter={(v) => `${v}%`}
              series={[
                {
                  key: "impact",
                  label: "Price Impact",
                  kind: "bar",
                  fillForDatum: (d) => String(d.color),
                  valueFormatter: (v) => `${v}%`,
                },
              ]}
            />
          </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
