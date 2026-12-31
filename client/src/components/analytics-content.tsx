import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { centsFromDecimal, formatCents } from "@shared/finance/cents";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DollarSign,
  TrendingUp,
  TrendingDown,
  Users,
  FileText,
  Download,
  BarChart3,
  PieChart,
  Activity,
  Clock,
  Target,
  ArrowRight
} from "lucide-react";
import { CartesianChart, PieChart as KitPieChart } from "@/components/ui/chart";
import { chartColor, chartPalette } from "@/lib/chartPalette";
import { NO_REPLIES_LOGGED } from "@shared/outreach/campaignReplies";
import { todayForInput } from "@/lib/calendar-date";
// CVD-safe Wong palette (WCAG 2.2 SC 1.4.11). Pair with strokeDash/shape for grayscale.
const COLORS = chartPalette;

function formatCurrency(value: number): string {
  if (value >= 1000000) {
    return `$${(value / 1000000).toFixed(1)}M`;
  } else if (value >= 1000) {
    return `$${(value / 1000).toFixed(1)}K`;
  }
  return `$${value.toFixed(0)}`;
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

/** An average of nothing is not $0. */
const averageText = (dollars: number | null | undefined) => (dollars == null ? "—" : formatCurrency(dollars));

interface KPICardProps {
  title: string;
  value: string | number;
  /** What the figure covers, when the title does not say. */
  hint?: string;
  change?: number;
  icon: React.ReactNode;
  loading?: boolean;
}

function KPICard({ title, value, hint, change, icon, loading }: KPICardProps) {
  if (loading) {
    return (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-4 w-4" />
        </CardHeader>
        <CardContent>
          <Skeleton className="h-8 w-32 mb-2" />
          <Skeleton className="h-3 w-16" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid={`kpi-card-${title.toLowerCase().replace(/\s+/g, '-')}`}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
        <div className="h-4 w-4 text-muted-foreground">{icon}</div>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value}</div>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        {change !== undefined && (
          <div className={`text-xs flex items-center gap-1 ${change >= 0 ? 'text-acr-pos' : 'text-acr-neg'}`}>
            {change >= 0 ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
            {change >= 0 ? '+' : ''}{formatPercent(change)} from last period
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const RANGE_LABELS: Record<string, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "1y": "Last 365 days",
};

export function AnalyticsContent() {
  const [dateRange, setDateRange] = useState("30d");

  const { data: executive, isLoading: loadingExecutive } = useQuery<{
    totalRevenue: number;
    revenueChange?: number;
    activeNotesValue: number;
    notesValueChange?: number;
    dealsInPipeline: number;
    dealsChange?: number;
    newLeadCloseRate: number | null;
    hasBoughtNotes: boolean;
  }>({
    queryKey: [`/api/analytics/executive?range=${dateRange}`],
  });

  const { data: revenue, isLoading: loadingRevenue } = useQuery<{
    revenueOverTime: { date: string; revenue: number }[];
    totalRevenue: number;
    receivedLast30Days: number;
  }>({
    queryKey: [`/api/analytics/revenue?range=${dateRange}`],
  });

  const { data: leads, isLoading: loadingLeads } = useQuery<{
    totalLeads: number;
    newLeads: number;
    convertedLeads: number;
    conversionRate: number;
    leadsBySource: { source: string; count: number }[];
    leadsByStatus: { status: string; count: number }[];
  }>({
    queryKey: [`/api/analytics/leads?range=${dateRange}`],
  });

  const { data: deals, isLoading: loadingDeals } = useQuery<{
    totalDeals: number;
    wonDeals: number;
    lostDeals: number;
    winRate: number;
    dealsByStage: { stage: string; count: number; value: number }[];
    avgPurchasePrice: number | null;
    avgSalePrice: number | null;
  }>({
    queryKey: [`/api/analytics/deals?range=${dateRange}`],
  });

  const { data: campaigns, isLoading: loadingCampaigns } = useQuery<{
    campaigns: { id: number; name: string; sent: number; responses: number; responseRate: number | null; roi: number }[];
    totalSent: number;
    totalResponses: number;
    avgResponseRate: number | null;
  }>({
    queryKey: [`/api/analytics/campaigns?range=${dateRange}`],
  });

  const { data: pipeline, isLoading: loadingPipeline } = useQuery<{
    stageValues: { stage: string; value: number; count: number }[];
    totalValue: number;
  }>({
    queryKey: ['/api/analytics/pipeline'],
  });

  const { data: velocity, isLoading: loadingVelocity } = useQuery<{
    avgDaysPerStage: { stage: string; avgDays: number }[];
    avgTotalDays: number | null;
    bottleneckStage: string | null;
  }>({
    queryKey: [`/api/analytics/velocity?range=${dateRange}`],
  });

  const { data: conversions, isLoading: loadingConversions } = useQuery<{
    stageConversions: { fromStage: string; toStage: string; rate: number }[];
    overallWinRate: number;
    lossReasons: { reason: string; count: number }[];
    sampleSize?: number;
  }>({
    queryKey: [`/api/analytics/conversions?range=${dateRange}`],
  });

  // Export the analytics the page already holds, as CSV, generated client-side.
  //
  // This button used to `window.open('/api/export/report?type=executive&format=pdf')`.
  // That endpoint never worked: GET /api/export/:entityType is registered first
  // and rejected "report" as an unknown entity type, so the browser tab showed
  // raw 400 JSON. The route it fell through to was itself a placeholder that only
  // ever returned {"message":"PDF export is a premium feature…"}. There was no
  // real report export to wire up — so rather than resurrect a stub or open a
  // broken tab, this exports the data RangeMeridian already has loaded on this page.
  // Real, honest, and no server round-trip. (A true multi-page PDF export can
  // replace this later; server/services/reportPdfService.ts is the starting
  // point, but it currently has no analytics generator and no mounted route.)
  const handleExportReport = () => {
    const rows: string[][] = [["Section", "Metric", "Value"]];
    const push = (section: string, metric: string, value: unknown) => {
      if (value === undefined || value === null) return;
      rows.push([section, metric, String(value)]);
    };

    if (executive) {
      push("Executive", "Period", RANGE_LABELS[dateRange]);
      push("Executive", "Note payments received", executive.totalRevenue);
      push("Executive", "Note payments change %", executive.revenueChange);
      push("Executive", "Active notes value", executive.activeNotesValue);
      push("Executive", "Notes value change %", executive.notesValueChange);
      push("Executive", "Deals in pipeline", executive.dealsInPipeline);
      push("Executive", "Deals change %", executive.dealsChange);
      push("Executive", "Leads added in the period with a closed deal %", executive.newLeadCloseRate);
      if (executive.hasBoughtNotes) push("Executive", "Notes you bought", "Not in these figures");
    }
    if (revenue) {
      push("Note payments", "Received in the last 30 days", revenue.receivedLast30Days);
    }
    if (leads) {
      push("Leads", "Total leads", leads.totalLeads);
      push("Leads", "New leads", leads.newLeads);
      push("Leads", "Leads marked closed", leads.convertedLeads);
      push("Leads", "Leads marked closed %", leads.conversionRate);
      for (const s of leads.leadsBySource ?? []) push("Leads by source", s.source, s.count);
    }
    if (deals) {
      push("Deals", "Total deals", deals.totalDeals);
      push("Deals", "Won deals", deals.wonDeals);
      push("Deals", "Lost deals", deals.lostDeals);
      push("Deals", "Win rate %", deals.winRate);
      push("Deals", "Average purchase price", deals.avgPurchasePrice ?? "None recorded");
      push("Deals", "Average sale price", deals.avgSalePrice ?? "None recorded");
      for (const d of deals.dealsByStage ?? []) push("Deals by stage", d.stage, d.count);
    }

    // Every field is a number or a short server-provided label, but quote and
    // escape defensively so a stray comma or quote in a source name cannot
    // corrupt the file.
    const csv = rows
      .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `rangemeridian-analytics-${dateRange}-${todayForInput()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const leadSourceData = leads?.leadsBySource?.map((s, i) => ({
    ...s,
    fill: COLORS[i % COLORS.length],
  })) || [];

  const stageLabels: Record<string, string> = {
    lead: 'Lead',
    negotiation: 'Negotiation',
    due_diligence: 'Due Diligence',
    under_contract: 'Under Contract',
    closed: 'Closed',
    pending: 'Pending',
    dead: 'Lost',
    cancelled: 'Cancelled',
  };

  return (
    <div className="space-y-6 md:space-y-8" data-testid="analytics-content">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl md:text-2xl font-bold" data-testid="text-analytics-subtitle">Reports & Analytics</h2>
          <p className="text-muted-foreground text-sm md:text-base">Track your business performance and insights</p>
        </div>
        <div className="flex items-center gap-2 md:gap-3 flex-wrap">
          <Select value={dateRange} onValueChange={setDateRange} data-testid="select-date-range">
            <SelectTrigger className="w-28 md:w-32 min-h-[44px]">
              <SelectValue placeholder="Date Range" />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(RANGE_LABELS).map(([value, label]) => (
                <SelectItem key={value} value={value}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={handleExportReport} data-testid="button-export-report" className="min-h-[44px]" disabled={!executive && !revenue && !leads && !deals} title="Download the analytics on this page as CSV">
            <Download className="h-4 w-4 mr-2" />
            <span className="hidden sm:inline">Export Report</span>
            <span className="sm:hidden">Export</span>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-3 md:gap-4">
        <KPICard
          title="Note Payments Received"
          value={executive ? formatCurrency(executive.totalRevenue) : "—"}
          hint={RANGE_LABELS[dateRange]}
          change={executive?.revenueChange}
          icon={<DollarSign className="h-4 w-4" />}
          loading={loadingExecutive}
        />
        <KPICard
          title="Active Notes Value"
          value={formatCurrency(executive?.activeNotesValue || 0)}
          change={executive?.notesValueChange}
          icon={<FileText className="h-4 w-4" />}
          loading={loadingExecutive}
        />
        <KPICard
          title="Deals in Pipeline"
          value={executive?.dealsInPipeline || 0}
          change={executive?.dealsChange}
          icon={<BarChart3 className="h-4 w-4" />}
          loading={loadingExecutive}
        />
        <KPICard
          title="New Leads Closed"
          value={executive?.newLeadCloseRate == null ? "—" : formatPercent(executive.newLeadCloseRate)}
          hint={executive?.newLeadCloseRate === null ? "No leads added in this period" : "Of the leads added in this period, the share with a closed deal"}
          icon={<Target className="h-4 w-4" />}
          loading={loadingExecutive}
        />
      </div>

      {executive?.hasBoughtNotes && (
        <p className="text-sm text-muted-foreground" data-testid="text-bought-notes-elsewhere">
          Notes you bought, and the payments on them, are not in these figures. They are on{" "}
          <Link href="/notes" className="underline">the notes you bought page</Link>.
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Activity className="h-5 w-5" />
              Note Payments Over Time
            </CardTitle>
            {revenue && (
              <CardDescription data-testid="text-note-payments-30-days">
                {formatCents(centsFromDecimal(revenue.receivedLast30Days))} received in the last 30 days
              </CardDescription>
            )}
          </CardHeader>
          <CardContent>
            {loadingRevenue ? (
              <Skeleton className="h-64 w-full" />
            ) : (
              <div
                role="img"
                aria-label={`Note payments over time line chart, ${revenue?.revenueOverTime?.length ?? 0} days with a payment`}
              >
                <div className="h-[300px]">
                  <CartesianChart
                    data={revenue?.revenueOverTime || []}
                    xKey="date"
                    grid
                    yTickFormatter={(v) => formatCurrency(v)}
                    series={[
                      {
                        key: "revenue",
                        label: "Received",
                        kind: "line",
                        color: chartColor(1),
                        strokeWidth: 2,
                        dot: false,
                        valueFormatter: (v) => formatCurrency(v),
                      },
                    ]}
                  />
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <PieChart className="h-5 w-5" />
              Lead Sources
            </CardTitle>
          </CardHeader>
          <CardContent>
            {loadingLeads ? (
              <Skeleton className="h-64 w-full" />
            ) : leadSourceData.length > 0 ? (
              <div
                role="img"
                aria-label={`Lead sources pie chart: ${leadSourceData.map(d => `${d.source} ${d.count}`).join(", ")}`}
              >
                <div className="h-[300px]">
                  <KitPieChart
                    data={leadSourceData}
                    dataKey="count"
                    nameKey="source"
                    outerRadius={80}
                    colorFor={(entry) =>
                      typeof entry.fill === "string" ? entry.fill : undefined
                    }
                    label={(slice) => `${slice.name}: ${slice.value}`}
                    legend
                  />
                </div>
              </div>
            ) : (
              <div className="h-64 flex items-center justify-center text-muted-foreground">
                No lead data available
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5" />
              Deal Pipeline by Stage
            </CardTitle>
          </CardHeader>
          <CardContent>
            {loadingDeals ? (
              <Skeleton className="h-64 w-full" />
            ) : (
              <div
                role="img"
                aria-label={`Deal pipeline value by stage bar chart: ${(deals?.dealsByStage ?? []).map(d => `${stageLabels[d.stage] || d.stage} ${formatCurrency(d.value)}`).join(", ")}`}
              >
                <div className="h-[300px]">
                  <CartesianChart
                    data={deals?.dealsByStage?.map(d => ({
                      ...d,
                      stageName: stageLabels[d.stage] || d.stage,
                    })) || []}
                    xKey="stageName"
                    grid
                    yTickFormatter={(v) => formatCurrency(v)}
                    series={[
                      {
                        key: "value",
                        kind: "bar",
                        color: chartColor(2),
                        valueFormatter: (v) => formatCurrency(v),
                      },
                    ]}
                  />
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="h-5 w-5" />
              Average Days per Stage
            </CardTitle>
          </CardHeader>
          <CardContent>
            {loadingVelocity ? (
              <Skeleton className="h-64 w-full" />
            ) : (velocity?.avgDaysPerStage?.length ?? 0) === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center text-sm text-muted-foreground">
                <Clock className="h-8 w-8 mb-3 opacity-40" />
                <p className="font-medium">Per-stage timing not available yet</p>
                <p className="mt-1 max-w-xs">
                  Stage-by-stage durations aren&apos;t tracked yet. Once deals
                  move through stages over time, this breakdown will populate.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <div
                  role="img"
                  aria-label={`Average days per pipeline stage horizontal bar chart: ${(velocity?.avgDaysPerStage ?? []).map(d => `${stageLabels[d.stage] || d.stage} ${d.avgDays} days`).join(", ")}${velocity?.bottleneckStage ? `; bottleneck at ${stageLabels[velocity.bottleneckStage] || velocity.bottleneckStage}` : ""}`}
                >
                  <div className="h-[200px]">
                    <CartesianChart
                      layout="vertical"
                      data={velocity?.avgDaysPerStage?.map(d => ({
                        ...d,
                        stageName: stageLabels[d.stage] || d.stage,
                        isBottleneck: d.stage === velocity?.bottleneckStage,
                      })) || []}
                      xKey="stageName"
                      grid
                      series={[
                        { key: "avgDays", kind: "bar", color: chartColor(3) },
                      ]}
                    />
                  </div>
                </div>
                {velocity?.bottleneckStage && (
                  <div className="flex items-center gap-2 text-sm">
                    <Badge variant="destructive">Bottleneck</Badge>
                    <span className="text-muted-foreground">
                      {stageLabels[velocity.bottleneckStage] || velocity.bottleneckStage} takes longest ({velocity.avgDaysPerStage.find(s => s.stage === velocity.bottleneckStage)?.avgDays || 0} days)
                    </span>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 md:gap-6">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Target className="h-5 w-5" />
              Stage Conversion Rates
            </CardTitle>
          </CardHeader>
          <CardContent>
            {loadingConversions ? (
              <Skeleton className="h-48 w-full" />
            ) : (
              <div className="space-y-4">
                {(conversions?.stageConversions?.length ?? 0) === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Per-stage conversion rates aren&apos;t tracked yet. The
                    overall win rate below is computed from real won and lost
                    deals.
                  </p>
                )}
                {conversions?.stageConversions?.map((conv, i) => (
                  <div key={i} className="flex items-center gap-3">
                    <Badge variant="outline" className="min-w-24 justify-center">
                      {stageLabels[conv.fromStage] || conv.fromStage}
                    </Badge>
                    <ArrowRight className="h-4 w-4 text-muted-foreground" />
                    <Badge variant="outline" className="min-w-24 justify-center">
                      {stageLabels[conv.toStage] || conv.toStage}
                    </Badge>
                    <div className="flex-1 bg-secondary rounded-full h-3 overflow-hidden">
                      <div 
                        className="bg-primary h-full rounded-full transition-all"
                        style={{ width: `${conv.rate}%` }}
                      />
                    </div>
                    <span className="text-sm font-medium min-w-12 text-right">
                      {formatPercent(conv.rate)}
                    </span>
                  </div>
                ))}
                <div className="pt-4 border-t flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Overall Win Rate</span>
                  <span className="text-lg font-bold text-acr-pos">
                    {formatPercent(conversions?.overallWinRate || 0)}
                  </span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Pipeline Summary</CardTitle>
          </CardHeader>
          <CardContent>
            {loadingPipeline ? (
              <Skeleton className="h-48 w-full" />
            ) : (
              <div className="space-y-4">
                <div className="text-center pb-4 border-b">
                  <div className="text-3xl font-bold text-primary">
                    {formatCurrency(pipeline?.totalValue || 0)}
                  </div>
                  <p className="text-sm text-muted-foreground">Total Pipeline Value</p>
                </div>
                {pipeline?.stageValues?.map((stage, i) => (
                  <div key={i} className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <div 
                        className="w-3 h-3 rounded-full"
                        style={{ backgroundColor: COLORS[i % COLORS.length] }}
                      />
                      <span className="text-sm">{stageLabels[stage.stage] || stage.stage}</span>
                    </div>
                    <div className="text-right">
                      <span className="font-medium">{formatCurrency(stage.value)}</span>
                      <span className="text-xs text-muted-foreground ml-2">({stage.count} deals)</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="h-5 w-5" />
            Campaign Performance
          </CardTitle>
        </CardHeader>
        <CardContent>
          {loadingCampaigns ? (
            <Skeleton className="h-32 w-full" />
          ) : campaigns?.campaigns && campaigns.campaigns.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th scope="col" className="text-left py-2 px-3">Campaign</th>
                    <th scope="col" className="text-right py-2 px-3">Sent</th>
                    <th scope="col" className="text-right py-2 px-3">Responses</th>
                    <th scope="col" className="text-right py-2 px-3">Response Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {campaigns.campaigns.slice(0, 5).map((campaign) => (
                    <tr key={campaign.id} className="border-b last:border-b-0">
                      <td className="py-2 px-3 font-medium">{campaign.name}</td>
                      <td className="text-right py-2 px-3">{campaign.sent.toLocaleString()}</td>
                      <td className="text-right py-2 px-3">{campaign.responses > 0 ? campaign.responses.toLocaleString() : NO_REPLIES_LOGGED}</td>
                      <td className="text-right py-2 px-3">
                        {campaign.responseRate === null ? "—" : (
                          <Badge variant={campaign.responseRate > 10 ? "default" : "secondary"}>
                            {formatPercent(campaign.responseRate)}
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-muted/50">
                  <tr>
                    <td className="py-2 px-3 font-bold">Total</td>
                    <td className="text-right py-2 px-3 font-bold">{campaigns.totalSent.toLocaleString()}</td>
                    <td className="text-right py-2 px-3 font-bold">{campaigns.totalResponses > 0 ? campaigns.totalResponses.toLocaleString() : NO_REPLIES_LOGGED}</td>
                    <td className="text-right py-2 px-3">
                      {campaigns.avgResponseRate === null ? "—" : <Badge>{formatPercent(campaigns.avgResponseRate)}</Badge>}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              No campaign data available
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Quick Stats</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 md:gap-4">
            <div className="text-center p-4 bg-muted/50 rounded-card">
              <div className="text-2xl font-bold">{leads?.totalLeads || 0}</div>
              <p className="text-sm text-muted-foreground">Total Leads</p>
            </div>
            <div className="text-center p-4 bg-muted/50 rounded-card">
              <div className="text-2xl font-bold">{deals?.wonDeals || 0}</div>
              <p className="text-sm text-muted-foreground">Won Deals</p>
            </div>
            <div className="text-center p-4 bg-muted/50 rounded-card">
              <div className="text-2xl font-bold" data-testid="text-avg-purchase-price">{averageText(deals?.avgPurchasePrice)}</div>
              <p className="text-sm text-muted-foreground">Avg Purchase Price</p>
            </div>
            <div className="text-center p-4 bg-muted/50 rounded-card">
              <div className="text-2xl font-bold" data-testid="text-avg-sale-price">{averageText(deals?.avgSalePrice)}</div>
              <p className="text-sm text-muted-foreground">Avg Sale Price</p>
            </div>
            <div className="text-center p-4 bg-muted/50 rounded-card">
              <div className="text-2xl font-bold" data-testid="text-avg-days-to-close">{velocity?.avgTotalDays ?? "—"}</div>
              <p className="text-sm text-muted-foreground">Avg Days to Close</p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
