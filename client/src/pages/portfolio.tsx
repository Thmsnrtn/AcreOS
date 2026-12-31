import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { useState } from "react";
import { Link } from "wouter";
import { PageShell } from "@/components/page-shell";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { usd } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { EmptyState } from "@/components/empty-state";
import { useToast } from "@/hooks/use-toast";
import { 
  DollarSign, 
  TrendingUp, 
  Percent, 
  FileText, 
  AlertTriangle, 
  Clock, 
  CheckCircle,
  BarChart3,
  Calendar,
  Bell,
  Shield,
  AlertCircle,
  Info,
  X,
  Scan,
  MapPin,
  Gavel,
  Leaf,
  Building,
  Receipt
} from "lucide-react";
import { CartesianChart } from "@/components/ui/chart";

interface PortfolioSummary {
  totalNotes: number;
  activeNotes: number;
  totalPortfolioValue: number;
  totalMonthlyPayment: number;
  totalOriginalPrincipal: number;
  averageInterestRate: number;
  statusBreakdown: { status: string; count: number; value: number }[];
  /** The notes the customer bought: their own book, never in the figures above. */
  byBook?: {
    acquired?: {
      totalNotes: number;
      activeNotes: number;
      totalPortfolioValue: number;
      totalMonthlyPayment: number;
      delinquentCount: number;
    };
  };
}

interface DelinquencyData {
  delinquencyRate: number;
  atRiskAmount: number;
  totalDelinquentNotes: number;
  agingBuckets: {
    current: { count: number; value: number };
    days30: { count: number; value: number };
    days60: { count: number; value: number };
    /** 61–90 days; absent from a response cached before 2026-12-20. */
    days90?: { count: number; value: number };
    days90Plus: { count: number; value: number };
    /** Open notes with no due date — not claimed current (ruling 2026-12-20, item 5). */
    unknown?: { count: number; value: number };
  };
  totalPrincipalCollected: number;
  totalInterestCollected: number;
  monthlyBreakdown: { month: string; principal: number; interest: number }[];
}

interface ProjectionsData {
  totalLent: number;
  /** Principal and interest received on those loans. */
  totalCollected: number;
  /** null when nothing has been lent. */
  collectedPctOfLent: number | null;
  projectedIncome: { month: string; expectedPayments: number; principal: number; interest: number }[];
  /** Lump sums due at maturity by the last projected month; not in the monthly figures. */
  dueAtMaturity?: { notes: number; amount: number };
  amortizationSummary: {
    /** null when a note's payment would never pay it off. */
    totalExpectedInterest: number | null;
    totalPaymentsRemaining: number | null;
    activeNotes: number;
  };
}

interface PortfolioAlert {
  id: number;
  organizationId: number;
  propertyId: number | null;
  alertType: string;
  severity: string;
  title: string;
  description: string;
  recommendedAction?: string;
  metadata?: Record<string, any>;
  status: string;
  createdAt: string;
  property?: {
    id: number;
    parcelNumber?: string;
    county?: string;
    state?: string;
  };
}

/** `GET /api/ai/portfolio/alerts?withTotal=1`: the page plus counts over every match. */
interface PortfolioAlertsPage {
  alerts: PortfolioAlert[];
  total: number;
  bySeverity: Record<string, number>;
}

interface ComplianceRule {
  id: number;
  state: string;
  county?: string;
  ruleType: string;
  ruleName: string;
  ruleDescription?: string;
  isActive: boolean;
}

interface ComplianceCheck {
  id: number;
  propertyId: number;
  ruleId: number;
  status: string;
  checkDescription?: string;
  findings?: {
    isCompliant: boolean;
    issues?: string[];
    requiredActions?: string[];
  };
}

const ALERT_TYPE_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  tax_due: Receipt,
  market_change: TrendingUp,
  competitor_activity: Building,
  maintenance: AlertTriangle,
  document_expiring: FileText,
  compliance: Shield,
};

const SEVERITY_STYLES: Record<string, { bg: string; text: string; border: string }> = {
  critical: { bg: "bg-acr-neg-soft dark:bg-acr-neg-soft", text: "text-acr-neg-soft-ink dark:text-acr-neg-soft-ink", border: "border-acr-neg/30 dark:border-acr-neg/30" },
  high: { bg: "bg-acr-warn-soft dark:bg-acr-warn-soft", text: "text-acr-warn-soft-ink dark:text-acr-warn-soft-ink", border: "border-acr-warn/30 dark:border-acr-warn/30" },
  medium: { bg: "bg-acr-warn-soft dark:bg-acr-warn-soft", text: "text-acr-warn-soft-ink dark:text-acr-warn-soft-ink", border: "border-acr-warn/30 dark:border-acr-warn/30" },
  low: { bg: "bg-acr-brand-soft", text: "text-acr-brand-soft-ink", border: "border-acr-brand/30" },
};

// Theme-respondent status colors. CSS variables resolve at render so charts
// re-tint when the user switches themes.
const STATUS_COLORS: Record<string, string> = {
  active: "var(--acr-pos)",
  delinquent: "var(--acr-chart-b)",
  paid_off: "var(--acr-brand)",
  defaulted: "var(--acr-neg)",
  pending: "var(--acr-warn)",
};

const STATUS_LABELS: Record<string, string> = {
  active: "Active",
  delinquent: "Delinquent",
  paid_off: "Paid off",
  defaulted: "Defaulted",
  pending: "Pending",
};

// P1 money-precision: canonical usd() preserves cents; portfolio dashboards
// hide cents on display via { noCents: true } since these are aggregate roll-ups.
function formatCurrency(value: number): string {
  return usd(value, { noCents: true });
}

function formatPercent(value: number): string {
  return `${value.toFixed(2)}%`;
}

// `embedded` — mounted inside the /money door's Portfolio tab (money.tsx),
// which already renders the app shell. See PageShellProps.embedded (T0-9).
export default function PortfolioPage({ embedded = false }: { embedded?: boolean }) {
  useDocumentTitle("Portfolio analytics");
  // Parent page (money.tsx) owns the H1 when embedded.
  const HeadingTag = embedded ? ("h2" as const) : ("h1" as const);
  const [pendingDismiss, setPendingDismiss] = useState<PortfolioAlert | null>(null);
  const { data: summary, isLoading: summaryLoading, isError: summaryError, error: summaryErrorObj, isFetching: summaryFetching, refetch: refetchSummary } = useQuery<PortfolioSummary>({
    queryKey: ["/api/finance/portfolio-summary"],
    queryFn: async () => {
      const res = await fetch("/api/finance/portfolio-summary", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch portfolio summary");
      return res.json();
    },
  });

  const { data: delinquency, isLoading: delinquencyLoading, isError: delinquencyError, error: delinquencyErrorObj, isFetching: delinquencyFetching, refetch: refetchDelinquency } = useQuery<DelinquencyData>({
    queryKey: ["/api/finance/delinquency"],
    queryFn: async () => {
      const res = await fetch("/api/finance/delinquency", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch delinquency data");
      return res.json();
    },
  });

  const { data: projections, isLoading: projectionsLoading, isError: projectionsError, error: projectionsErrorObj, isFetching: projectionsFetching, refetch: refetchProjections } = useQuery<ProjectionsData>({
    queryKey: ["/api/finance/projections"],
    queryFn: async () => {
      const res = await fetch("/api/finance/projections", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch projections");
      return res.json();
    },
  });

  // Its own key under the alerts prefix: the founder AI console caches the
  // bare array at ["/api/ai/portfolio/alerts"], and this read is a different
  // shape (the page plus counts over every active alert). The prefix still
  // means a scan or dismiss invalidates both.
  const { data: alertsPage, isLoading: alertsLoading, isError: alertsError, error: alertsErrorObj, isFetching: alertsFetching, refetch: refetchAlerts } = useQuery<PortfolioAlertsPage>({
    queryKey: ["/api/ai/portfolio/alerts", "active-with-total"],
    queryFn: async () => {
      const res = await fetch("/api/ai/portfolio/alerts?status=active&withTotal=1", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch alerts");
      return res.json();
    },
  });

  const { data: complianceRules, isLoading: rulesLoading, isError: rulesError, error: rulesErrorObj, isFetching: rulesFetching, refetch: refetchRules } = useQuery<ComplianceRule[]>({
    queryKey: ["/api/ai/compliance/rules"],
    queryFn: async () => {
      const res = await fetch("/api/ai/compliance/rules", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch compliance rules");
      return res.json();
    },
  });

  const { toast } = useToast();

  const scanMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/ai/portfolio/scan", {});
      return res.json();
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/ai/portfolio/alerts"] });
      const count = data.alertsGenerated || 0;
      toast({
        title: "Portfolio scan complete",
        description: `${count} new alert${count === 1 ? "" : "s"} generated.`,
      });
    },
    onError: () => {
      toast({
        title: "Couldn't scan portfolio",
        description: "Existing alerts are unchanged. Try again or check the system status.",
        variant: "destructive",
      });
    },
  });

  const dismissMutation = useMutation({
    mutationFn: async (alertId: number) => {
      const res = await apiRequest("PATCH", `/api/ai/portfolio/alerts/${alertId}`, { action: "dismiss" });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ai/portfolio/alerts"] });
      toast({
        title: "Alert dismissed",
        description: "It will no longer appear in your active alerts.",
      });
    },
    onError: () => {
      toast({
        title: "Couldn't dismiss alert",
        description: "The alert is still active. Try again.",
        variant: "destructive",
      });
    },
  });

  const isLoading = summaryLoading || delinquencyLoading || projectionsLoading;
  // The summary, delinquency, and projections queries collectively drive the
  // KPI cards and every financial chart on this page. If any of them fail,
  // surface one recoverable error in place of the financial sections rather
  // than rendering empty/zeroed cards that look like real data.
  const financialsError = summaryError || delinquencyError || projectionsError;
  const financialsErrorObj = (summaryErrorObj || delinquencyErrorObj || projectionsErrorObj) as Error | null;
  const financialsFetching = summaryFetching || delinquencyFetching || projectionsFetching;
  const refetchFinancials = () => {
    refetchSummary();
    refetchDelinquency();
    refetchProjections();
  };

  // The list is the worst-first page the server returns (at most 50); every
  // figure below is counted over all active alerts (DEFECT-0171).
  const activeAlerts = alertsPage?.alerts.filter(a => a.status === "active") || [];
  const bySeverity = alertsPage?.bySeverity ?? {};
  const activeTotal = alertsPage?.total ?? activeAlerts.length;
  const criticalAlerts = bySeverity.critical ?? 0;
  const highAlerts = bySeverity.high ?? 0;
  const mediumAlerts = (bySeverity.medium ?? 0) + (bySeverity.warning ?? 0);
  const lowAlerts = (bySeverity.low ?? 0) + (bySeverity.info ?? 0);
  const shownAlerts = Math.min(activeAlerts.length, 5);
  const moreAlerts = activeTotal - shownAlerts;

  // The notes the customer bought are a second book, shown under its own name.
  // With no loan of their own, every serviced figure would read zero over a
  // book that is not empty, so those sections give way to the acquired one.
  const acquired = summary?.byBook?.acquired;
  const hasAcquired = (acquired?.totalNotes ?? 0) > 0;
  const onlyAcquired = summary?.totalNotes === 0 && hasAcquired;
  const showServiced = !financialsError && !onlyAcquired;

  const pieChartData = summary?.statusBreakdown
    .filter(s => s.count > 0)
    .map(s => ({
      name: STATUS_LABELS[s.status] || s.status,
      value: s.count,
      color: STATUS_COLORS[s.status] || "var(--muted-foreground)",
    })) || [];

  const agingChartData = delinquency ? [
    { bucket: "Current", count: delinquency.agingBuckets.current.count, value: delinquency.agingBuckets.current.value },
    { bucket: "30 Days", count: delinquency.agingBuckets.days30.count, value: delinquency.agingBuckets.days30.value },
    { bucket: "60 Days", count: delinquency.agingBuckets.days60.count, value: delinquency.agingBuckets.days60.value },
    { bucket: "90 Days", count: delinquency.agingBuckets.days90?.count ?? 0, value: delinquency.agingBuckets.days90?.value ?? 0 },
    { bucket: "90+ Days", count: delinquency.agingBuckets.days90Plus.count, value: delinquency.agingBuckets.days90Plus.value },
  ] : [];

  return (
    <PageShell label="Portfolio" embedded={embedded}>
        
          <div>
            {/* §1.3: page H1 — dual class + Tailwind utility. */}
            <HeadingTag className="acr-cc-greeting text-hero" data-testid="text-portfolio-title">Portfolio analytics</HeadingTag>
            <p className="text-muted-foreground">Performance metrics and projections for your note portfolio — at a glance.</p>
          </div>

          <section aria-labelledby="portfolio-overview-heading">
            <h2 id="portfolio-overview-heading" className="acr-section-h2 text-section-h2 mb-4">Portfolio overview</h2>
            {financialsError ? (
              <QueryErrorState
                error={financialsErrorObj}
                onRetry={refetchFinancials}
                isRetrying={financialsFetching}
                title="Couldn't load portfolio analytics"
                description="Your notes and payment records are unchanged. Retry to load the financial overview, charts, and projections."
                testId="portfolio-financials-error"
              />
            ) : onlyAcquired ? (
              <p className="text-sm text-muted-foreground" data-testid="text-portfolio-only-acquired">
                You haven't written any loans of your own yet, so there are no figures for them here. The notes you acquired are below.
              </p>
            ) : (
            <dl className="grid grid-cols-1 md:grid-cols-4 gap-4 m-0">
              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-acr-pos/10">
                      <DollarSign className="w-5 h-5 text-acr-pos" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Total portfolio value</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-24" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-total-portfolio-value">
                          {formatCurrency(summary?.totalPortfolioValue || 0)}
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-acr-pos-soft">
                      <TrendingUp className="w-5 h-5 text-acr-pos" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Monthly cash flow</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-24" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums text-acr-pos m-0" data-testid="text-monthly-cashflow">
                          {formatCurrency(summary?.totalMonthlyPayment || 0)}
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-acr-brand-soft">
                      <Percent className="w-5 h-5 text-acr-brand" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Avg interest rate</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-24" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-avg-interest-rate">
                          {summary && summary.activeNotes > 0 ? formatPercent(summary.averageInterestRate) : "—"}
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-primary/10">
                      <FileText className="w-5 h-5 text-primary" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Active notes</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-16" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-active-notes-count">
                          {summary?.activeNotes || 0}
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </dl>
            )}
            {!financialsError && acquired && hasAcquired && (
              <Card className="mt-4" data-testid="portfolio-acquired-book">
                <CardHeader className="pb-2">
                  <CardTitle className="acr-section-h2 text-section-h2">Acquired book</CardTitle>
                  {!onlyAcquired && (
                    <CardDescription>The other figures on this page cover the loans you wrote yourself. These notes aren't in them.</CardDescription>
                  )}
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    {acquired.activeNotes} active of {acquired.totalNotes} acquired notes ·{" "}
                    {usd(acquired.totalPortfolioValue)} outstanding ·{" "}
                    {usd(acquired.totalMonthlyPayment)}/mo scheduled
                    {acquired.delinquentCount > 0 ? ` · ${acquired.delinquentCount} past due` : ""}
                  </p>
                  <Button asChild variant="outline" className="mt-3 min-h-11">
                    <Link href="/notes" data-testid="link-portfolio-acquired-book">Open your acquired notes</Link>
                  </Button>
                </CardContent>
              </Card>
            )}
          </section>

          <section data-testid="section-portfolio-alerts">
            <RequiredDisclaimer type="ai" className="mb-3" />
            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <Bell className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                    <CardTitle className="acr-section-h2 text-section-h2">Portfolio alerts</CardTitle>
                    {!alertsLoading && activeTotal > 0 && (
                      <Badge variant="secondary" className="bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft dark:text-acr-neg-soft-ink" aria-live="polite" aria-label={`${activeTotal} active alert${activeTotal === 1 ? "" : "s"}`} data-testid="badge-portfolio-alerts-active">
                        <span className="tabular-nums">{activeTotal.toLocaleString()}</span> active
                      </Badge>
                    )}
                  </div>
                  <Button
                    size="sm"
                    onClick={() => scanMutation.mutate()}
                    disabled={scanMutation.isPending}
                    data-testid="button-scan-portfolio"
                    aria-label="Scan portfolio for new alerts"
                  >
                    <Scan className="w-4 h-4 mr-2" aria-hidden="true" />
                    {scanMutation.isPending ? "Scanning…" : "Scan portfolio"}
                  </Button>
                </div>
                <CardDescription>Active alerts and issues requiring attention across your portfolio.</CardDescription>
              </CardHeader>
              <CardContent>
                {alertsLoading ? (
                  <div className="space-y-3">
                    <Skeleton className="h-24 w-full" />
                    <Skeleton className="h-24 w-full" />
                  </div>
                ) : alertsError ? (
                  <QueryErrorState
                    error={alertsErrorObj as Error}
                    onRetry={() => refetchAlerts()}
                    isRetrying={alertsFetching}
                    compact
                    title="Couldn't load alerts"
                    description="Your portfolio alerts couldn't be loaded. Try again."
                    testId="portfolio-alerts-error"
                  />
                ) : activeTotal === 0 ? (
                  /* Canonical EmptyState — celebratory tone for a healthy zero state. */
                  // TODO(cta): "View dismissed alerts" filter could go here when dismissal history ships.
                  <EmptyState
                    icon={CheckCircle}
                    headline="No active alerts"
                    subtitle="Your portfolio is looking healthy. Run a portfolio scan above to check for new issues."
                    tone="celebratory"
                    cta={{ label: "", _noOp: true }}
                    actionIcon={null}
                  />
                ) : (
                  <div className="space-y-3">
                    <ul className="flex flex-wrap gap-2 mb-4 list-none p-0 m-0" aria-label="Alerts by severity">
                      {criticalAlerts > 0 && (
                        <li><Badge className="bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft dark:text-acr-neg-soft-ink" aria-label={`${criticalAlerts} critical alert${criticalAlerts === 1 ? "" : "s"}`}>
                          <AlertCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                          <span className="tabular-nums">{criticalAlerts}</span> critical
                        </Badge></li>
                      )}
                      {highAlerts > 0 && (
                        <li><Badge className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink" aria-label={`${highAlerts} high-severity alert${highAlerts === 1 ? "" : "s"}`}>
                          <AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />
                          <span className="tabular-nums">{highAlerts}</span> high
                        </Badge></li>
                      )}
                      {mediumAlerts > 0 && (
                        <li><Badge className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink" aria-label={`${mediumAlerts} medium-severity alert${mediumAlerts === 1 ? "" : "s"}`}>
                          <Info className="w-3 h-3 mr-1" aria-hidden="true" />
                          <span className="tabular-nums">{mediumAlerts}</span> medium
                        </Badge></li>
                      )}
                      {lowAlerts > 0 && (
                        <li><Badge className="bg-acr-brand-soft text-acr-brand-soft-ink" aria-label={`${lowAlerts} low-severity alert${lowAlerts === 1 ? "" : "s"}`}>
                          <Info className="w-3 h-3 mr-1" aria-hidden="true" />
                          <span className="tabular-nums">{lowAlerts}</span> low
                        </Badge></li>
                      )}
                    </ul>
                    <ul className="space-y-3 list-none p-0 m-0" aria-label="Active portfolio alerts">
                      {activeAlerts.slice(0, 5).map((alert) => {
                        const AlertIcon = ALERT_TYPE_ICONS[alert.alertType] || AlertTriangle;
                        const severityStyle = SEVERITY_STYLES[alert.severity] || SEVERITY_STYLES.medium;
                        return (
                          <li
                            key={alert.id}
                            className={`p-4 rounded-card border ${severityStyle.bg} ${severityStyle.border}`}
                            data-testid={`alert-item-${alert.id}`}
                            role={alert.severity === "critical" ? "alert" : undefined}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex items-start gap-3">
                                <div className={`p-2 rounded-card ${severityStyle.bg}`}>
                                  <AlertIcon className={`w-4 h-4 ${severityStyle.text}`} aria-hidden="true" />
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <h4 className={`font-medium ${severityStyle.text}`}>{alert.title}</h4>
                                    <Badge variant="outline" className={`text-xs ${severityStyle.text} ${severityStyle.border}`} aria-label={`Severity: ${alert.severity}`}>
                                      {alert.severity.charAt(0).toUpperCase() + alert.severity.slice(1)}
                                    </Badge>
                                  </div>
                                  <p className="text-sm text-muted-foreground mt-1">{alert.description}</p>
                                  {alert.property && (
                                    <div className="flex items-center gap-1 mt-2 text-xs text-muted-foreground">
                                      <MapPin className="w-3 h-3" aria-hidden="true" />
                                      <span>{alert.property.county}, {alert.property.state}</span>
                                      {alert.property.parcelNumber && (
                                        <span className="ml-1">({alert.property.parcelNumber})</span>
                                      )}
                                    </div>
                                  )}
                                  {alert.recommendedAction && (
                                    <div className="mt-2 p-2 rounded bg-muted/50">
                                      <p className="text-xs font-medium">Recommended action:</p>
                                      <p className="text-xs text-muted-foreground">{alert.recommendedAction}</p>
                                    </div>
                                  )}
                                </div>
                              </div>
                              <Button
                                size="icon"
                                variant="ghost"
                                onClick={() => setPendingDismiss(alert)}
                                disabled={dismissMutation.isPending}
                                aria-label={`Dismiss ${alert.severity} alert: ${alert.title}`}
                                data-testid={`button-dismiss-alert-${alert.id}`}
                              >
                                <X className="w-4 h-4" aria-hidden="true" />
                              </Button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                    {moreAlerts > 0 && (
                      <p className="text-sm text-muted-foreground text-center pt-2" data-testid="text-portfolio-alerts-more">
                        And <span className="tabular-nums">{moreAlerts.toLocaleString()}</span> more alert{moreAlerts === 1 ? "" : "s"}…
                      </p>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </section>

          <section data-testid="section-compliance-dashboard">
            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <Shield className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <CardTitle className="acr-section-h2 text-section-h2">Compliance dashboard</CardTitle>
                </div>
                <CardDescription>Overview of compliance rules and property compliance status.</CardDescription>
              </CardHeader>
              <CardContent>
                {rulesLoading ? (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4" role="status" aria-label="Loading compliance rules">
                    <Skeleton className="h-24 w-full" />
                    <Skeleton className="h-24 w-full" />
                    <Skeleton className="h-24 w-full" />
                  </div>
                ) : rulesError ? (
                  <QueryErrorState
                    error={rulesErrorObj as Error}
                    onRetry={() => refetchRules()}
                    isRetrying={rulesFetching}
                    compact
                    title="Couldn't load compliance rules"
                    description="The compliance dashboard couldn't load. Try again."
                    testId="portfolio-compliance-error"
                  />
                ) : (
                  <>
                    <dl className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6 m-0">
                      <div className="p-4 rounded-card bg-muted/50">
                        <div className="flex items-center gap-2 mb-2">
                          <Gavel className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                          <dt className="text-sm text-muted-foreground">Total rules</dt>
                        </div>
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-total-rules">
                          {complianceRules?.length || 0}
                        </dd>
                      </div>
                      <div className="p-4 rounded-card bg-acr-pos-soft dark:bg-acr-pos-soft">
                        <div className="flex items-center gap-2 mb-2">
                          <CheckCircle className="w-4 h-4 text-acr-pos" aria-hidden="true" />
                          <dt className="text-sm text-muted-foreground">Active rules</dt>
                        </div>
                        <dd className="text-2xl font-bold tabular-nums text-acr-pos m-0" data-testid="text-active-rules">
                          {complianceRules?.filter(r => r.isActive).length || 0}
                        </dd>
                      </div>
                      <div className="p-4 rounded-card bg-acr-brand-soft">
                        <div className="flex items-center gap-2 mb-2">
                          <Leaf className="w-4 h-4 text-acr-brand" aria-hidden="true" />
                          <dt className="text-sm text-muted-foreground">Rule types</dt>
                        </div>
                        <dd className="text-2xl font-bold tabular-nums text-acr-brand m-0" data-testid="text-rule-types">
                          {new Set(complianceRules?.map(r => r.ruleType)).size || 0}
                        </dd>
                      </div>
                    </dl>
                    {complianceRules && complianceRules.length > 0 ? (
                      <div className="space-y-2">
                        <h4 className="text-sm font-medium mb-3">Rule-types breakdown</h4>
                        <ul className="flex flex-wrap gap-2 list-none p-0 m-0">
                          {Array.from(new Set(complianceRules.map(r => r.ruleType))).map(type => {
                            const count = complianceRules.filter(r => r.ruleType === type).length;
                            return (
                              <li key={type}>
                                <Badge variant="secondary" data-testid={`badge-rule-type-${type}`} aria-label={`${type.charAt(0).toUpperCase() + type.slice(1)}: ${count} rule${count === 1 ? "" : "s"}`}>
                                  {type.charAt(0).toUpperCase() + type.slice(1)}: <span className="tabular-nums ml-1">{count}</span>
                                </Badge>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center py-6 text-muted-foreground" role="status">
                        <Shield className="w-10 h-10 mb-2 opacity-50" aria-hidden="true" />
                        <p className="text-sm">No compliance rules configured yet.</p>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </section>

          {/* A failed read shows its error above; it never reads as $0 here. */}
          {showServiced && (<>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <BarChart3 className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <CardTitle className="acr-section-h2 text-section-h2">Portfolio by status</CardTitle>
                </div>
                <CardDescription>Sorted by count, largest first.</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <div className="h-64 flex items-center justify-center" role="status" aria-label="Loading status chart">
                    <div className="w-full space-y-2 px-2">
                      <Skeleton className="h-5 w-3/4" />
                      <Skeleton className="h-5 w-2/3" />
                      <Skeleton className="h-5 w-1/2" />
                      <Skeleton className="h-5 w-1/3" />
                    </div>
                  </div>
                ) : pieChartData.length > 0 ? (
                  <div
                    className="h-64"
                    data-testid="chart-status-pie"
                    role="img"
                    aria-label={`Notes by status, sorted by count descending: ${[...pieChartData].sort((a,b) => b.value - a.value).map(d => `${d.name} ${d.value}`).join(", ")}`}
                  >
                    <CartesianChart
                      layout="vertical"
                      data={[...pieChartData].sort((a, b) => b.value - a.value)}
                      xKey="name"
                      margin={{ top: 4, right: 36, bottom: 4, left: 96 }}
                      hideValueTicks
                      series={[
                        {
                          key: "value",
                          label: "Notes",
                          kind: "bar",
                          color: "var(--acr-brand)",
                          valueLabel: { fill: "var(--acr-ink-2)", fontSize: 12 },
                        },
                      ]}
                    />
                  </div>
                ) : (
                  <div className="h-64 flex items-center justify-center text-muted-foreground" role="status">
                    No notes to display.
                  </div>
                )}
              </CardContent>
            </Card>

            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <CardTitle className="acr-section-h2 text-section-h2">Delinquency metrics</CardTitle>
                </div>
                <CardDescription>Payment status and risk analysis.</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <div className="space-y-4" role="status" aria-label="Loading delinquency data">
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                  </div>
                ) : (
                  <div className="space-y-4">
                    <dl className="grid grid-cols-2 gap-4 m-0">
                      <div className="p-4 rounded-card bg-muted/50">
                        <dt className="text-sm text-muted-foreground">Delinquency rate</dt>
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-delinquency-rate">
                          {formatPercent(delinquency?.delinquencyRate || 0)}
                        </dd>
                      </div>
                      <div className="p-4 rounded-card bg-muted/50">
                        <dt className="text-sm text-muted-foreground">At-risk amount</dt>
                        <dd className="text-2xl font-bold tabular-nums text-acr-neg m-0" data-testid="text-at-risk-amount">
                          {formatCurrency(delinquency?.atRiskAmount || 0)}
                        </dd>
                      </div>
                    </dl>
                    <div>
                      <p className="text-sm font-medium mb-2">Aging buckets</p>
                      <ul className="flex flex-wrap gap-2 list-none p-0 m-0" aria-label="Notes by aging bucket">
                        <li><Badge variant="secondary" className="bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft dark:text-acr-pos-soft-ink" aria-label={`Current: ${delinquency?.agingBuckets.current.count || 0}`}>
                          <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                          Current: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.current.count || 0}</span>
                        </Badge></li>
                        <li><Badge variant="secondary" className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink" aria-label={`30 days late: ${delinquency?.agingBuckets.days30.count || 0}`}>
                          <Clock className="w-3 h-3 mr-1" aria-hidden="true" />
                          30 days: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.days30.count || 0}</span>
                        </Badge></li>
                        <li><Badge variant="secondary" className="bg-acr-warn-soft text-acr-warn-soft-ink dark:bg-acr-warn-soft dark:text-acr-warn-soft-ink" aria-label={`60 days late: ${delinquency?.agingBuckets.days60.count || 0}`}>
                          <Clock className="w-3 h-3 mr-1" aria-hidden="true" />
                          60 days: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.days60.count || 0}</span>
                        </Badge></li>
                        <li><Badge variant="secondary" className="bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft dark:text-acr-neg-soft-ink" aria-label={`90 days late: ${delinquency?.agingBuckets.days90?.count ?? 0}`} data-testid="badge-aging-90">
                          <AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />
                          90 days: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.days90?.count ?? 0}</span>
                        </Badge></li>
                        <li><Badge variant="secondary" className="bg-acr-neg-soft text-acr-neg-soft-ink dark:bg-acr-neg-soft dark:text-acr-neg-soft-ink" aria-label={`90+ days late: ${delinquency?.agingBuckets.days90Plus.count || 0}`}>
                          <AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />
                          90+ days: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.days90Plus.count || 0}</span>
                        </Badge></li>
                        {(delinquency?.agingBuckets.unknown?.count ?? 0) > 0 && (
                          <li><Badge variant="outline" className="text-muted-foreground" aria-label={`No due date: ${delinquency?.agingBuckets.unknown?.count ?? 0}`} data-testid="badge-aging-no-due-date">
                            No due date: <span className="tabular-nums ml-1">{delinquency?.agingBuckets.unknown?.count ?? 0}</span>
                          </Badge></li>
                        )}
                      </ul>
                    </div>
                    <div
                      data-testid="chart-aging-buckets"
                      className="h-40"
                      role="img"
                      aria-label={`Aging buckets bar chart: ${agingChartData.map(d => `${d.bucket} ${formatCurrency(d.value)}`).join(", ")}`}
                    >
                      <CartesianChart
                        data={agingChartData}
                        xKey="bucket"
                        fontSize={12}
                        grid
                        yTickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`}
                        series={[
                          { key: "value", kind: "bar", color: "var(--acr-brand)", valueFormatter: (v) => formatCurrency(v) },
                        ]}
                      />
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <section aria-labelledby="principal-interest-heading">
            <h2 id="principal-interest-heading" className="acr-section-h2 text-section-h2 mb-4">Principal vs interest breakdown</h2>
            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <BarChart3 className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <CardTitle className="acr-section-h2 text-section-h2">Monthly collections (last 12 months)</CardTitle>
                </div>
                <CardDescription>Breakdown of principal and interest payments received.</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <Skeleton className="h-64 w-full" />
                ) : (
                  <div
                    className="h-64"
                    data-testid="chart-principal-interest"
                    role="img"
                    aria-label={`Monthly collections bar chart: ${(delinquency?.monthlyBreakdown || []).slice(-3).map(m => `${m.month} principal ${formatCurrency(m.principal)} interest ${formatCurrency(m.interest)}`).join("; ")}${(delinquency?.monthlyBreakdown?.length || 0) > 3 ? "; more months in chart" : ""}`}
                  >
                    <CartesianChart
                      data={delinquency?.monthlyBreakdown || []}
                      xKey="month"
                      fontSize={11}
                      grid
                      legend
                      yTickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`}
                      series={[
                        { key: "principal", label: "Principal", kind: "bar", stackId: "a", color: "var(--acr-brand)", valueFormatter: (v) => formatCurrency(v) },
                        { key: "interest", label: "Interest", kind: "bar", stackId: "a", color: "var(--acr-pos)", valueFormatter: (v) => formatCurrency(v) },
                      ]}
                    />
                  </div>
                )}
                <dl className="flex justify-center gap-8 mt-4 text-sm m-0">
                  <div>
                    <dt className="text-muted-foreground inline">Total principal collected: </dt>
                    <dd className="font-semibold tabular-nums inline m-0" data-testid="text-total-principal-collected">
                      {formatCurrency(delinquency?.totalPrincipalCollected || 0)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground inline">Total interest collected: </dt>
                    <dd className="font-semibold tabular-nums text-acr-pos inline m-0" data-testid="text-total-interest-collected">
                      {formatCurrency(delinquency?.totalInterestCollected || 0)}
                    </dd>
                  </div>
                </dl>
              </CardContent>
            </Card>
          </section>

          <section aria-labelledby="lent-collected-heading">
            <h2 id="lent-collected-heading" className="acr-section-h2 text-section-h2 mb-4">Lent and collected</h2>
            <dl className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6 m-0">
              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-acr-brand-soft">
                      <DollarSign className="w-5 h-5 text-acr-brand" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Amount lent</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-24" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-total-lent">
                          {projections?.totalLent == null ? "—" : formatCurrency(projections.totalLent)}
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    <div className="p-3 rounded-xl bg-acr-pos/10">
                      <TrendingUp className="w-5 h-5 text-acr-pos" aria-hidden="true" />
                    </div>
                    <div>
                      <dt className="text-sm text-muted-foreground">Collected so far</dt>
                      {isLoading ? (
                        <Skeleton className="h-8 w-24" />
                      ) : (
                        <dd className="text-2xl font-bold tabular-nums text-acr-pos m-0" data-testid="text-total-collected">
                          {projections?.totalCollected == null ? "—" : formatCurrency(projections.totalCollected)}
                        </dd>
                      )}
                      {!isLoading && projections?.collectedPctOfLent != null && (
                        <dd className="text-xs text-muted-foreground tabular-nums m-0 mt-1" data-testid="text-collected-pct">
                          {projections.collectedPctOfLent}% of the amount lent, principal and interest together
                        </dd>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </dl>
          </section>

          <section aria-labelledby="projected-income-heading">
            <h2 id="projected-income-heading" className="acr-section-h2 text-section-h2 mb-4">Projected income (next 12 months)</h2>
            <Card className="floating-window">
              <CardHeader className="pb-2">
                <div className="flex items-center gap-2">
                  <Calendar className="w-5 h-5 text-muted-foreground" aria-hidden="true" />
                  <CardTitle className="acr-section-h2 text-section-h2">Income projections</CardTitle>
                </div>
                <CardDescription>Scheduled principal and interest on your active notes, starting next month. Each note pays down month by month and stops when it is paid off.</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <Skeleton className="h-64 w-full" />
                ) : (
                  <div
                    className="h-64"
                    data-testid="chart-projected-income"
                    role="img"
                    aria-label={`Projected income area chart: ${(projections?.projectedIncome || []).slice(0, 3).map(m => `${m.month} principal ${formatCurrency(m.principal)} interest ${formatCurrency(m.interest)}`).join("; ")}${(projections?.projectedIncome?.length || 0) > 3 ? "; more months in chart" : ""}`}
                  >
                    <CartesianChart
                      data={projections?.projectedIncome || []}
                      xKey="month"
                      fontSize={11}
                      grid
                      legend
                      yTickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`}
                      series={[
                        { key: "principal", label: "Principal", kind: "area", stackId: "1", color: "var(--acr-brand)", fill: "var(--acr-brand)", fillOpacity: 0.6, valueFormatter: (v) => formatCurrency(v) },
                        { key: "interest", label: "Interest", kind: "area", stackId: "1", color: "var(--acr-pos)", fill: "var(--acr-pos)", fillOpacity: 0.6, valueFormatter: (v) => formatCurrency(v) },
                      ]}
                    />
                  </div>
                )}
                {!isLoading && projections && (
                  <p className="mt-3 text-sm text-muted-foreground tabular-nums" data-testid="text-projected-total">
                    {formatCurrency(projections.projectedIncome.reduce((sum, m) => sum + Math.round(m.expectedPayments * 100), 0) / 100)} over the 12 months.
                    {projections.dueAtMaturity && projections.dueAtMaturity.notes > 0 && (
                      <>
                        {" "}Not included: {formatCurrency(projections.dueAtMaturity.amount)} owed in full on{" "}
                        {projections.dueAtMaturity.notes === 1 ? "1 note" : `${projections.dueAtMaturity.notes} notes`} whose maturity date falls by then.
                      </>
                    )}
                  </p>
                )}
              </CardContent>
            </Card>
          </section>

          <section aria-labelledby="amortization-summary-heading">
            <h2 id="amortization-summary-heading" className="acr-section-h2 text-section-h2 mb-4">Amortization summary</h2>
            <dl className="grid grid-cols-1 md:grid-cols-3 gap-4 m-0">
              <Card className="glass-panel">
                <CardContent className="p-6">
                  <dt className="text-sm text-muted-foreground">Active notes</dt>
                  {isLoading ? (
                    <Skeleton className="h-8 w-16 mt-1" />
                  ) : (
                    <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-amort-active-notes">
                      {projections?.amortizationSummary.activeNotes || 0}
                    </dd>
                  )}
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <dt className="text-sm text-muted-foreground">Payments remaining</dt>
                  {isLoading ? (
                    <Skeleton className="h-8 w-16 mt-1" />
                  ) : (
                    <dd className="text-2xl font-bold tabular-nums m-0" data-testid="text-payments-remaining">
                      {projections?.amortizationSummary.totalPaymentsRemaining ?? "—"}
                    </dd>
                  )}
                </CardContent>
              </Card>

              <Card className="glass-panel">
                <CardContent className="p-6">
                  <dt className="text-sm text-muted-foreground">Expected interest remaining</dt>
                  {isLoading ? (
                    <Skeleton className="h-8 w-24 mt-1" />
                  ) : (
                    <dd className="text-2xl font-bold tabular-nums text-acr-pos m-0" data-testid="text-expected-interest">
                      {projections?.amortizationSummary.totalExpectedInterest == null ? "—" : formatCurrency(projections.amortizationSummary.totalExpectedInterest)}
                    </dd>
                  )}
                </CardContent>
              </Card>
            </dl>
          </section>
          </>)}

          <ConfirmDialog
            open={!!pendingDismiss}
            onOpenChange={(open) => { if (!open) setPendingDismiss(null); }}
            title={`Dismiss ${pendingDismiss?.severity || ""} alert?`}
            description={pendingDismiss ? `"${pendingDismiss.title}" will be removed from your active alerts. The underlying issue isn't resolved by dismissing — it just stops appearing here.` : ""}
            confirmLabel="Dismiss alert"
            onConfirm={() => {
              if (pendingDismiss) dismissMutation.mutate(pendingDismiss.id);
              setPendingDismiss(null);
            }}
          />
    </PageShell>
  );
}
