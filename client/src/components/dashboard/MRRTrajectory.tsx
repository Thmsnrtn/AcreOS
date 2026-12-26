import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
// The canonical compact money renderer. This file used to carry a private
// `formatCents` that abbreviated the same way but compared the SIGNED value
// where `dollarsCompact` compares the absolute one, and had no null branch —
// so a negative below −$1,000 rendered as `$-25000` instead of `$-25.0K`, and
// a null rendered as `$0` because `null / 100 === 0` in JS. Here a null is
// real: a month with no MRR snapshot is "not measured", and it must never
// draw as $0.
import { dollarsCompact } from "@/lib/format";
import { CartesianChart } from "@/components/ui/chart";
import { chartColor } from "@/lib/chartPalette";
import { TrendingUp, TrendingDown, Minus, BarChart3 } from "lucide-react";
import { format, parseISO } from "date-fns";

/**
 * GET /api/founder/intelligence/mrr. AcreOS MRR at LIST PRICE (billed, not
 * collected): the newest weekly snapshot in each month, plus today's live
 * figure. `mrrCents: null` = no snapshot that month (not measured).
 */
interface MRRData {
  basis: "list_price";
  label: string;
  history: Array<{ month: string; mrrCents: number | null; snapshotAt: string | null; newOrgs: number; churned: number; net: number }>;
  summary: {
    currentMrrCents: number | null;
    currentArrCents: number | null;
    prevMonthMrrCents: number | null;
    momChangePct: number | null;
    monthsMeasured: number;
    snapshotHistoryReadable: boolean;
  };
}

const NOT_MEASURED = "not measured";

function parseMonthLabel(month: string): string {
  try {
    return format(parseISO(month + "-01"), "MMM yy");
  } catch {
    return month;
  }
}

function moneyOrNotMeasured(cents: number | null): string {
  return cents == null ? NOT_MEASURED : dollarsCompact(cents);
}

interface MRRTrajectoryProps {
  goalCents?: number;
}

function TrajectoryTitle() {
  return (
    <CardTitle className="text-base flex items-center gap-2">
      <BarChart3 className="h-4 w-4 text-acr-accent" aria-hidden="true" />
      MRR trajectory
    </CardTitle>
  );
}

export function MRRTrajectory({ goalCents }: MRRTrajectoryProps) {
  const { data, isLoading, error, refetch, isRefetching } = useQuery<MRRData>({
    queryKey: ["/api/founder/intelligence/mrr"],
    staleTime: 3600 * 1000,
  });

  if (isLoading) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <TrajectoryTitle />
        </CardHeader>
        <CardContent>
          <div role="status" aria-busy="true" aria-label="Loading MRR trajectory" className="space-y-3">
            <div className="flex gap-4">
              <Skeleton className="h-10 w-24" />
              <Skeleton className="h-10 w-24" />
              <Skeleton className="h-10 w-24" />
            </div>
            <Skeleton className="h-[180px] w-full" />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (error || !data) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <TrajectoryTitle />
        </CardHeader>
        <CardContent>
          <QueryErrorState
            error={(error as Error) ?? null}
            onRetry={() => refetch()}
            isRetrying={isRefetching}
            title="Couldn't load the MRR trajectory"
            compact
          />
        </CardContent>
      </Card>
    );
  }

  const { history, summary, label } = data;
  const mom = summary.momChangePct;

  // A month with no snapshot stays null: the chart draws a gap, never a $0.
  const chartData = history.map((h) => ({
    label: parseMonthLabel(h.month),
    mrr: h.mrrCents,
  }));

  const MomIcon = mom == null ? Minus : mom > 0.5 ? TrendingUp : mom < -0.5 ? TrendingDown : Minus;
  const momColor = mom == null ? "text-muted-foreground" : mom > 0.5 ? "text-acr-pos" : mom < -0.5 ? "text-acr-neg" : "text-muted-foreground";
  const momBg = mom == null
    ? "bg-muted text-muted-foreground"
    : mom > 0.5 ? "bg-acr-pos/10 text-acr-pos border-acr-pos/20" : mom < -0.5 ? "bg-acr-neg/10 text-acr-neg border-acr-neg/20" : "bg-muted text-muted-foreground";
  const momText = mom == null ? `MoM ${NOT_MEASURED}` : `${mom > 0 ? "+" : ""}${mom.toFixed(1)}% MoM`;

  // Only measured values set the scale; an unmeasured one adds nothing.
  const measured = [...history.map((h) => h.mrrCents), summary.currentMrrCents].filter(
    (c): c is number => c != null,
  );
  const maxMrr = Math.max(0, ...measured, goalCents ?? 0);

  return (
    <Card>
      <CardHeader className="pb-1">
        <div className="flex items-start justify-between gap-2">
          <div>
            <TrajectoryTitle />
            <p className="text-xs text-muted-foreground mt-0.5" data-testid="mrr-basis-label">{label}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge variant="outline" className={`text-xs tabular-nums ${momBg}`} aria-label={`Month-over-month change: ${mom == null ? NOT_MEASURED : `${mom > 0 ? "+" : ""}${mom.toFixed(1)}%`}`}>
              <MomIcon className="h-3 w-3 mr-1" aria-hidden="true" />
              {momText}
            </Badge>
            <Badge variant="outline" className="text-xs tabular-nums" aria-label={`ARR run-rate at list price: ${moneyOrNotMeasured(summary.currentArrCents)}`}>
              ARR (list price) {moneyOrNotMeasured(summary.currentArrCents)}
            </Badge>
          </div>
        </div>
        <dl className="flex items-center gap-4 pt-1 pb-0 m-0">
          <div>
            <dt className="text-xs text-muted-foreground">End of last month</dt>
            <dd className="text-sm font-semibold tabular-nums m-0">{moneyOrNotMeasured(summary.prevMonthMrrCents)}</dd>
          </div>
          <div aria-hidden="true" className="h-8 border-l" />
          <div>
            <dt className="text-xs text-muted-foreground">Now</dt>
            <dd className={`text-sm font-bold tabular-nums m-0 ${momColor}`}>{moneyOrNotMeasured(summary.currentMrrCents)}</dd>
          </div>
          <div aria-hidden="true" className="h-8 border-l" />
          <div>
            <dt className="text-xs text-muted-foreground">Months measured</dt>
            <dd className="text-sm font-semibold tabular-nums m-0">{summary.monthsMeasured} of {history.length}</dd>
          </div>
        </dl>
      </CardHeader>
      <CardContent className="pt-2">
        {summary.monthsMeasured === 0 ? (
          <EmptyState
            icon={BarChart3}
            headline={summary.snapshotHistoryReadable ? "No MRR history measured yet" : "MRR history could not be read"}
            subtitle={
              summary.snapshotHistoryReadable
                ? "History starts with the first weekly MRR snapshot. Months before it show as not measured, never as $0."
                : "The snapshot history did not load, so every month is not measured."
            }
            // TODO(cta): the weekly snapshot job writes this history on its own; there is no founder action that fills it.
            cta={{ label: "", _noOp: true }}
            framed={false}
            testId="mrr-trajectory-empty"
          />
        ) : (
          <>
            <div role="img" aria-label={`${label}: now ${moneyOrNotMeasured(summary.currentMrrCents)}, ${summary.monthsMeasured} of ${history.length} months measured`}>
              <div className="h-[180px]">
                {/* The area gradient lives in a page-owned defs block; the
                    kit's area fill references it by url(#id). */}
                <svg width={0} height={0} className="absolute" aria-hidden="true">
                  <defs>
                    <linearGradient id="mrrGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={chartColor(1)} stopOpacity={0.25} />
                      <stop offset="95%" stopColor={chartColor(1)} stopOpacity={0} />
                    </linearGradient>
                  </defs>
                </svg>
                <CartesianChart
                  data={chartData}
                  xKey="label"
                  margin={{ top: 8, right: 8 }}
                  fontSize={10}
                  yDomain={[0, Math.max(maxMrr * 1.15, 1)]}
                  yTickFormatter={dollarsCompact}
                  referenceLines={
                    goalCents && goalCents > 0
                      ? [
                          {
                            y: goalCents,
                            stroke: chartColor(0),
                            strokeWidth: 1.5,
                            strokeDasharray: "4 3",
                            label: `Goal ${dollarsCompact(goalCents)}`,
                            labelPosition: "right",
                          },
                        ]
                      : []
                  }
                  series={[
                    {
                      key: "mrr",
                      label: "MRR (list price)",
                      kind: "area",
                      color: chartColor(1),
                      strokeWidth: 2,
                      fill: "url(#mrrGrad)",
                      fillOpacity: 1,
                      dot: true,
                      valueFormatter: (v) => moneyOrNotMeasured(typeof v === "number" && Number.isFinite(v) ? v : null),
                    },
                  ]}
                />
              </div>
            </div>
            <ul aria-label="Chart legend" className="flex items-center gap-4 justify-end mt-1 list-none p-0 m-0">
              <li className="flex items-center gap-1.5">
                <span aria-hidden="true" className="h-2 w-4 rounded-sm" style={{ background: chartColor(1) }} />
                <span className="text-micro text-muted-foreground">Month-end snapshot (gaps = not measured)</span>
              </li>
              {goalCents && goalCents > 0 && (
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="h-0.5 w-4 bg-acr-warn" style={{ borderTop: `2px dashed ${chartColor(0)}` }} />
                  <span className="text-micro text-muted-foreground">Goal</span>
                </li>
              )}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
