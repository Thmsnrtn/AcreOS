import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { TrendingUp, TrendingDown, Minus } from "lucide-react";
// The canonical compact money renderer. This file used to carry a private
// `formatCents` that abbreviated the same way but compared the SIGNED value
// where `dollarsCompact` compares the absolute one, and had no null branch —
// so a negative below −$1,000 rendered as `$-25000` instead of `$-25.0K`, and
// a null rendered as `$0` because `null / 100 === 0` in JS. Neither is
// reachable today (every producer COALESCEs to 0 and clamps projections with
// `Math.max(0, …)`), and both are the kind of definite answer that should never
// stand in for a missing one.
import { dollarsCompact } from "@/lib/format";
import { QueryErrorState } from "@/components/query-error-state";

interface BIData {
  /** liveMrrDetail() × 12; null = not measured. */
  arrCents: number | null;
  /** liveMrrDetail(): list price, billed not collected; null = not measured. */
  mrrCents: number | null;
  mrrLabel: string;
  churnRate: number;
  /** Not measured until subscription events carry the revenue they moved. */
  nrr: number | null;
  nrrNote?: string;
  customerHealthDistribution: Array<{ band: string; count: number }>;
  ltvCac: { ltv: number | null; cac: number | null; ratio: number | null; note: string };
}


const BAND_COLORS: Record<string, string> = {
  green: "bg-acr-pos",
  yellow: "bg-acr-warn",
  red: "bg-acr-neg",
  critical: "bg-acr-neg",
};

const BAND_LABELS: Record<string, string> = {
  green: "Healthy",
  yellow: "At risk",
  red: "High risk",
  critical: "Critical",
};

function MetricCard({ title, value, sub, trend }: { title: string; value: string; sub?: string; trend?: "up" | "down" | "flat" }) {
  const TrendIcon = trend === "up" ? TrendingUp : trend === "down" ? TrendingDown : Minus;
  const trendColor = trend === "up" ? "text-acr-pos" : trend === "down" ? "text-acr-neg" : "text-muted-foreground";
  const trendLabel = trend === "up" ? "trending up" : trend === "down" ? "trending down" : "flat";

  return (
    <Card aria-label={`${title}: ${value}${trend ? `, ${trendLabel}` : ""}${sub ? ` (${sub})` : ""}`}>
      <CardContent className="pt-4 pb-3 px-4">
        <p className="text-xs text-muted-foreground font-medium">{title}</p>
        <div className="flex items-end gap-2 mt-1">
          <p className="text-2xl font-bold tracking-tight tabular-nums">{value}</p>
          {trend && <TrendIcon className={`h-4 w-4 mb-0.5 ${trendColor}`} aria-hidden="true" />}
        </div>
        {sub && <p className="text-xs text-muted-foreground mt-1">{sub}</p>}
      </CardContent>
    </Card>
  );
}

export function BusinessIntelligence() {
  const { data, isLoading, error, refetch } = useQuery<BIData>({
    queryKey: ["/api/founder/intelligence/business-intelligence"],
    staleTime: 3600 * 1000, // 1 hour — no polling
  });

  if (isLoading) {
    return (
      <section aria-labelledby="bi-heading" className="space-y-3">
        <h3 id="bi-heading" className="text-base font-semibold">Business intelligence</h3>
        <div role="status" aria-busy="true" aria-label="Loading business intelligence" className="grid grid-cols-2 sm:grid-cols-3 gap-3 animate-pulse">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-24 rounded-card bg-muted" />
          ))}
        </div>
      </section>
    );
  }

  if (error || !data) {
    return (
      <section aria-labelledby="bi-heading" className="space-y-3">
        <h3 id="bi-heading" className="text-base font-semibold">Business intelligence</h3>
        <QueryErrorState error={(error as Error) ?? null} onRetry={() => refetch()} />
      </section>
    );
  }

  const totalOrgs = data.customerHealthDistribution.reduce((sum, d) => sum + Number(d.count), 0) || 1;

  return (
    <section aria-labelledby="bi-heading" className="space-y-3">
      <h3 id="bi-heading" className="text-base font-semibold">Business intelligence</h3>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <MetricCard
          title="ARR at list price"
          value={data.arrCents == null ? "not measured" : dollarsCompact(data.arrCents)}
          sub={`${data.mrrLabel}: ${data.mrrCents == null ? "not measured" : dollarsCompact(data.mrrCents)}`}
        />
        <MetricCard
          title="LTV:CAC"
          value={data.ltvCac.ratio ? `${data.ltvCac.ratio.toFixed(1)}×` : "—"}
          sub={data.ltvCac.note}
        />
        <MetricCard
          title="Monthly churn"
          value={`${data.churnRate.toFixed(1)}%`}
          trend={data.churnRate < 2 ? "up" : data.churnRate > 5 ? "down" : "flat"}
          sub={data.churnRate < 2 ? "Excellent retention" : data.churnRate > 5 ? "Needs attention" : "Within range"}
        />
        {data.nrr == null ? (
          <MetricCard title="NRR" value="not measured" sub={data.nrrNote} />
        ) : (
          <MetricCard
            title="NRR"
            value={`${data.nrr.toFixed(0)}%`}
            trend={data.nrr >= 100 ? "up" : "down"}
            sub={data.nrr >= 100 ? "Net expansion" : "Net contraction"}
          />
        )}
        {/* Cohort retention — placeholder until cohort query is added */}
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-xs text-muted-foreground font-medium">Cohort retention</p>
            <p className="text-sm text-muted-foreground mt-2">Available after 30d data</p>
          </CardContent>
        </Card>

        {/* Customer Health Distribution */}
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-xs text-muted-foreground font-medium mb-2" id="customer-health-heading">Customer health</p>
            <ul aria-labelledby="customer-health-heading" className="space-y-1.5 list-none p-0 m-0">
              {data.customerHealthDistribution.length > 0 ? (
                data.customerHealthDistribution.map(({ band, count }) => {
                  const label = BAND_LABELS[band] ?? band;
                  const pct = Math.round((Number(count) / totalOrgs) * 100);
                  return (
                    <li
                      key={band}
                      className="flex items-center gap-2"
                      aria-label={`${label}: ${count} (${pct}%)`}
                    >
                      <span aria-hidden="true" className={`h-2 w-2 rounded-full shrink-0 ${BAND_COLORS[band] ?? "bg-muted"}`} />
                      <span className="text-xs text-muted-foreground flex-1">{label}</span>
                      <span className="text-xs font-medium tabular-nums">{count}</span>
                      <span className="text-xs text-muted-foreground tabular-nums">({pct}%)</span>
                    </li>
                  );
                })
              ) : (
                <li className="list-none">
                  <p className="text-xs text-muted-foreground">Run scoring pass to see data</p>
                </li>
              )}
            </ul>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
