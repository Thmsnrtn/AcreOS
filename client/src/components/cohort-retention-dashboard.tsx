import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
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
import { QueryErrorState } from "@/components/query-error-state";
import { EmptyState } from "@/components/empty-state";
import { motion } from "@/lib/motion-features";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { SALES_BY_LEAD, SALES_MEAN, salesLeftOut, salesText } from "@/lib/sales-figures";
import { Users, DollarSign, TrendingUp, BarChart3, Calendar } from "lucide-react";

interface RetentionPoint {
  week: number;
  active: number;
  rate: number;
}

interface CohortData {
  label: string;
  cohortDate: string;
  signups: number;
  retention: RetentionPoint[];
  sales: number | null;
  salesCount: number;
  salesWithoutPrice: number;
  totalLeads: number;
  contacted: number;
  converted: number;
  contactRate: number;
  conversionRate: number;
}

interface CohortDashboardResponse {
  granularity: string;
  weeksBack: number;
  cohorts: CohortData[];
  salesWithoutLead: number;
  generatedAt: string;
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function formatCurrency(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function getRetentionColor(rate: number): string {
  if (rate >= 0.5) return "bg-acr-pos text-white";
  if (rate >= 0.3) return "bg-acr-pos text-white";
  if (rate >= 0.2) return "bg-acr-pos text-white";
  if (rate >= 0.1) return "bg-acr-pos-soft text-acr-pos-soft-ink";
  // A lighter wash than the band above keeps a visible step between the two.
  // Lighter, not darker: the -soft-ink is AA-pinned against the -soft wash, and
  // only a fainter wash keeps it there (a stronger one drops it under 4.5:1).
  if (rate > 0) return "bg-acr-pos/5 text-acr-pos-soft-ink";
  return "bg-muted text-muted-foreground";
}

function LoadingSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map((i) => (
          <Card key={i}>
            <CardHeader className="pb-2">
              <Skeleton className="h-4 w-24" />
            </CardHeader>
            <CardContent>
              <Skeleton className="h-8 w-16" />
              <Skeleton className="h-3 w-32 mt-2" />
            </CardContent>
          </Card>
        ))}
      </div>
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-48" />
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export function CohortRetentionDashboard() {
  const [granularity, setGranularity] = useState<"week" | "month">("week");
  const [weeksBack, setWeeksBack] = useState(12);

  const { data, isLoading, error, refetch } = useQuery<CohortDashboardResponse>({
    queryKey: ["/api/analytics/cohort-dashboard", granularity, weeksBack],
    queryFn: () =>
      fetch(`/api/analytics/cohort-dashboard?granularity=${granularity}&weeksBack=${weeksBack}`, {
        credentials: "include",
      }).then((r) => {
        if (!r.ok) throw new Error("Failed to fetch cohort data");
        return r.json();
      }),
  });

  if (error) {
    return (
      <QueryErrorState
        error={error as Error}
        onRetry={() => refetch()}
        title="Failed to load cohort retention data"
        testId="error-state-cohort-retention"
      />
    );
  }

  if (isLoading) {
    return <LoadingSkeleton />;
  }

  const cohorts = data?.cohorts ?? [];

  if (cohorts.length === 0) {
    return (
      <EmptyState
        icon={BarChart3}
        headline="No cohort data yet"
        subtitle="Cohort retention data will appear here once you have leads created over multiple weeks."
        // TODO(cta): cohort analytics — data is system-generated, no direct user action
        cta={{ label: "", _noOp: true }}
      />
    );
  }

  // Compute summary stats
  const totalSignups = cohorts.reduce((s, c) => s + c.signups, 0);
  const withSales = cohorts.filter((c) => c.salesCount > 0);
  const totalSales = withSales.length > 0 && withSales.every((c) => c.sales === null) ? null : withSales.reduce((s, c) => s + (c.sales ?? 0), 0);
  const leftOut = salesLeftOut({
    withoutPrice: cohorts.reduce((s, c) => s + c.salesWithoutPrice, 0),
    withoutLead: data?.salesWithoutLead,
  });
  const totalConverted = cohorts.reduce((s, c) => s + c.converted, 0);
  const avgConversionRate = totalSignups > 0 ? totalConverted / totalSignups : 0;
  const avgSalesPerLead = totalSales === null ? null : totalSignups > 0 ? totalSales / totalSignups : 0;

  // Determine max weeks across all cohorts for retention table columns
  const maxWeeks = Math.min(
    8,
    cohorts.reduce((max, c) => {
      const cMax = c.retention.reduce((m, r) => Math.max(m, r.week), 0);
      return Math.max(max, cMax);
    }, 0)
  );
  const weekColumns = Array.from({ length: maxWeeks + 1 }, (_, i) => i);

  return (
    <motion.div
      variants={staggerContainer}
      initial="hidden"
      animate="visible"
      className="space-y-6"
    >
      {/* Controls */}
      <motion.div variants={staggerItem} className="flex flex-wrap items-center gap-3">
        <Select value={granularity} onValueChange={(v) => setGranularity(v as "week" | "month")}>
          <SelectTrigger className="w-[140px]" aria-label="Select granularity">
            <Calendar className="h-4 w-4 mr-2" aria-hidden="true" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="week">Weekly</SelectItem>
            <SelectItem value="month">Monthly</SelectItem>
          </SelectContent>
        </Select>
        <Select value={String(weeksBack)} onValueChange={(v) => setWeeksBack(Number(v))}>
          <SelectTrigger className="w-[140px]" aria-label="Select lookback period">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="8">Last 8 {granularity === "month" ? "months" : "weeks"}</SelectItem>
            <SelectItem value="12">Last 12 {granularity === "month" ? "months" : "weeks"}</SelectItem>
            <SelectItem value="24">Last 24 {granularity === "month" ? "months" : "weeks"}</SelectItem>
          </SelectContent>
        </Select>
      </motion.div>

      {/* Summary Cards */}
      <motion.ul variants={staggerItem} aria-label="Cohort retention summary" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 list-none p-0 m-0">
        <li>
          <Card aria-label={`Total signups: ${totalSignups.toLocaleString()} across ${cohorts.length} cohorts`}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Total signups</CardTitle>
              <Users className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold tabular-nums" aria-hidden="true">{totalSignups.toLocaleString()}</div>
              <p className="text-xs text-muted-foreground m-0" aria-hidden="true">
                Across <span className="tabular-nums">{cohorts.length}</span> cohorts
              </p>
            </CardContent>
          </Card>
        </li>
        <li>
          <Card aria-label={`Sales: ${salesText(totalSales, formatCurrency)} on property bought from these leads`}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Sales</CardTitle>
              <DollarSign className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold tabular-nums" aria-hidden="true">{salesText(totalSales, formatCurrency)}</div>
              <p className="text-xs text-muted-foreground m-0" aria-hidden="true">
                On property bought from these leads
              </p>
            </CardContent>
          </Card>
        </li>
        <li>
          <Card aria-label={`Close rate: ${pct(avgConversionRate)} of these leads have a closed deal`}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Close rate</CardTitle>
              <TrendingUp className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold tabular-nums" aria-hidden="true">{pct(avgConversionRate)}</div>
              <p className="text-xs text-muted-foreground m-0" aria-hidden="true">
                Share of these leads with a closed deal
              </p>
            </CardContent>
          </Card>
        </li>
        <li>
          <Card aria-label={`Sales per lead: ${salesText(avgSalesPerLead, formatCurrency)} average across all cohorts`}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">Sales per lead</CardTitle>
              <BarChart3 className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold tabular-nums" aria-hidden="true">{salesText(avgSalesPerLead, formatCurrency)}</div>
              <p className="text-xs text-muted-foreground m-0" aria-hidden="true">
                Average across all cohorts
              </p>
            </CardContent>
          </Card>
        </li>
      </motion.ul>

      {/* Retention Heatmap Table */}
      <motion.div variants={staggerItem}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp className="h-5 w-5" aria-hidden="true" />
              Retention curves
            </CardTitle>
            <CardDescription>
              Share of each cohort last updated that many weeks after its leads were added
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table aria-label="Retention rates by cohort and week">
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-[120px]">Cohort</TableHead>
                    <TableHead className="text-right min-w-[60px]">Size</TableHead>
                    {weekColumns.map((w) => (
                      <TableHead key={w} className="text-center min-w-[60px]">
                        Wk <span className="tabular-nums">{w}</span>
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cohorts.map((cohort) => {
                    const retentionMap = new Map(
                      cohort.retention.map((r) => [r.week, r])
                    );
                    return (
                      <TableRow key={cohort.cohortDate}>
                        <TableCell className="font-medium whitespace-nowrap">
                          {cohort.label}
                        </TableCell>
                        <TableCell className="text-right">
                          <Badge variant="secondary" className="tabular-nums" aria-label={`${cohort.signups} signups`}>{cohort.signups}</Badge>
                        </TableCell>
                        {weekColumns.map((w) => {
                          const point = retentionMap.get(w);
                          const rate = point?.rate ?? 0;
                          return (
                            <TableCell key={w} className="text-center p-1" aria-label={point ? `Week ${w}: ${pct(rate)} last updated` : `Week ${w}: no data`}>
                              {point ? (
                                <span
                                  aria-hidden="true"
                                  className={`inline-block px-2 py-1 rounded text-xs font-medium tabular-nums ${getRetentionColor(rate)}`}
                                >
                                  {pct(rate)}
                                </span>
                              ) : (
                                <span aria-hidden="true" className="text-muted-foreground text-xs">-</span>
                              )}
                            </TableCell>
                          );
                        })}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </motion.div>

      {/* Sales & closes by cohort */}
      <motion.div variants={staggerItem}>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <DollarSign className="h-5 w-5" aria-hidden="true" />
              Sales and closed leads by cohort
            </CardTitle>
            <CardDescription data-testid="text-retention-sales-meaning">
              {[SALES_MEAN, SALES_BY_LEAD, ...leftOut].join(" ")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <Table aria-label="Sales and closed leads by cohort">
                <TableHeader>
                  <TableRow>
                    <TableHead>Cohort</TableHead>
                    <TableHead className="text-right">Leads</TableHead>
                    <TableHead className="text-right">Contacted</TableHead>
                    <TableHead className="text-right">Contact rate</TableHead>
                    <TableHead className="text-right">Closed</TableHead>
                    <TableHead className="text-right">Close rate</TableHead>
                    <TableHead className="text-right">Sales</TableHead>
                    <TableHead className="text-right">Sales/lead</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cohorts.map((cohort) => (
                    <TableRow key={cohort.cohortDate}>
                      <TableCell className="font-medium whitespace-nowrap">
                        {cohort.label}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{cohort.totalLeads}</TableCell>
                      <TableCell className="text-right tabular-nums">{cohort.contacted}</TableCell>
                      <TableCell className="text-right">
                        <span
                          className={`tabular-nums ${
                            cohort.contactRate >= 0.5
                              ? "text-acr-pos"
                              : cohort.contactRate >= 0.3
                                ? "text-acr-warn"
                                : "text-acr-neg"
                          }`}
                        >
                          {pct(cohort.contactRate)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{cohort.converted}</TableCell>
                      <TableCell className="text-right">
                        <span
                          className={`tabular-nums ${
                            cohort.conversionRate >= 0.1
                              ? "text-acr-pos"
                              : cohort.conversionRate >= 0.05
                                ? "text-acr-warn"
                                : "text-acr-neg"
                          }`}
                        >
                          {pct(cohort.conversionRate)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right font-medium tabular-nums">
                        {salesText(cohort.sales, formatCurrency)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {cohort.totalLeads > 0 && cohort.sales !== null
                          ? formatCurrency(cohort.sales / cohort.totalLeads)
                          : "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </motion.div>
  );
}
