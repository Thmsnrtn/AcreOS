/**
 * T97 — Cohort Analysis Component
 *
 * Renders lead cohort conversion funnels segmented by:
 *   source | state | county | campaign | import_month | import_quarter
 *
 * Shows: contacted rate, negotiation rate, closed rate, avg days to close
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CartesianChart } from "@/components/ui/chart";
import { chartColor } from "@/lib/chartPalette";
import { GitBranch, TrendingUp, Users } from "lucide-react";

type CohortSegment = "source" | "state" | "county" | "campaign" | "import_month" | "import_quarter";

interface CohortRow {
  segment: string;
  totalLeads: number;
  contacted: number;
  negotiating: number;
  underContract: number;
  closed: number;
  contactedRate: number;
  negotiationRate: number;
  closedRate: number;
  avgDaysToClose: number | null;
}

interface CohortReport {
  segmentBy: CohortSegment;
  cohorts: CohortRow[];
  totalLeads: number;
  overallClosedRate: number;
}

const SEGMENT_OPTIONS: { value: CohortSegment; label: string }[] = [
  { value: "source", label: "Lead source" },
  { value: "state", label: "State" },
  { value: "county", label: "County" },
  { value: "campaign", label: "Campaign" },
  { value: "import_month", label: "Import month" },
  { value: "import_quarter", label: "Import quarter" },
];

function pct(n: number) {
  return `${(n * 100).toFixed(1)}%`;
}

function colorForRate(rate: number): string {
  if (rate >= 0.15) return "text-acr-pos";
  if (rate >= 0.08) return "text-acr-warn";
  return "text-acr-neg";
}

export function CohortAnalytics() {
  const [segment, setSegment] = useState<CohortSegment>("source");

  const { data, isLoading, error } = useQuery<CohortReport>({
    queryKey: ["/api/analytics/cohorts", segment],
    queryFn: () =>
      fetch(`/api/analytics/cohorts?segmentBy=${segment}`, { credentials: "include" }).then(r => {
        if (!r.ok) throw new Error("Failed to load cohort data");
        return r.json();
      }),
  });

  // Highest close rate first; the table below reads in the same order.
  const byCloseRate = [...(data?.cohorts ?? [])].sort((a, b) => b.closedRate - a.closedRate);
  const best = byCloseRate[0];

  const chartData = data?.cohorts
    .filter(c => c.totalLeads >= 3)
    .slice(0, 12)
    .map(c => ({
      name: c.segment.length > 14 ? c.segment.slice(0, 13) + "…" : c.segment,
      fullName: c.segment,
      Contacted: Math.round(c.contactedRate * 100),
      // Renamed from the old label. The tier counts leads at or past
      // NEGOTIATION — a lead has no offer-sent state, offers live on
      // deals — so the previous name described something the data never
      // measured.
      Negotiating: Math.round(c.negotiationRate * 100),
      Closed: Math.round(c.closedRate * 100),
    })) ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="font-semibold flex items-center gap-2">
            <GitBranch className="w-4 h-4" aria-hidden="true" /> Cohort conversion analysis
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            How far each group of leads got. A lead counts as closed when a deal on the property it sold has closed:
            you bought it, or assigned the contract to a buyer.
          </p>
        </div>
        <Select value={segment} onValueChange={(v) => setSegment(v as CohortSegment)}>
          <SelectTrigger className="w-44" aria-label="Group leads by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SEGMENT_OPTIONS.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isLoading ? (
        <div className="space-y-2" role="status" aria-busy="true" aria-label="Loading cohort analytics">
          {[1, 2, 3].map(i => <Skeleton key={i} className="h-12 w-full" />)}
          <span className="sr-only">Loading…</span>
        </div>
      ) : error ? (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground text-sm" role="alert">
            Unable to load cohort data.
          </CardContent>
        </Card>
      ) : !data?.cohorts.length ? (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground text-sm" role="status">
            No cohort data available yet. Import leads to see conversion funnels.
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Summary Cards */}
          <ul aria-label="Cohort summary statistics" className="grid grid-cols-2 md:grid-cols-4 gap-3 list-none p-0 m-0">
            {[
              { label: "Total leads", value: data.totalLeads.toLocaleString(), icon: Users },
              { label: "Cohorts", value: data.cohorts.length, icon: GitBranch },
              {
                label: "Overall close rate",
                value: pct(data.overallClosedRate),
                icon: TrendingUp,
              },
              {
                label: "Best segment",
                value: best && best.closedRate > 0 ? best.segment : "—",
                icon: TrendingUp,
              },
            ].map(({ label, value, icon: Icon }) => (
              <li key={label} className="list-none">
                <Card aria-label={`${label}: ${String(value)}`}>
                  <CardContent className="pt-3 pb-3 flex items-center gap-2">
                    <Icon className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
                    <div>
                      <div className="text-xs text-muted-foreground" aria-hidden="true">{label}</div>
                      <div className="text-sm font-semibold truncate max-w-[100px] tabular-nums" aria-hidden="true">{String(value)}</div>
                    </div>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>

          {/* Bar Chart */}
          {chartData.length > 0 && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Conversion rates by {SEGMENT_OPTIONS.find(o => o.value === segment)?.label}</CardTitle>
              </CardHeader>
              <CardContent>
                <div
                  role="img"
                  aria-label={`Conversion rates by ${SEGMENT_OPTIONS.find(o => o.value === segment)?.label ?? "segment"}: ${chartData.map((d: any) => `${d.fullName ?? d.name} contacted ${d.Contacted}%, negotiating ${d.Negotiating}%, closed ${d.Closed}%`).join("; ")}`}
                >
                  <div className="h-[220px]">
                    <CartesianChart
                      data={chartData}
                      xKey="name"
                      fontSize={11}
                      margin={{ top: 0, right: 8 }}
                      yDomain={[0, 100]}
                      yTickFormatter={(v) => `${v}%`}
                      grid
                      legend
                      tooltipLabelFormatter={(_label, datum) =>
                        typeof datum.fullName === "string" ? datum.fullName : String(datum.name ?? "")
                      }
                      series={[
                        { key: "Contacted", kind: "bar", color: chartColor(0), valueFormatter: (v) => `${v}%` },
                        { key: "Negotiating", kind: "bar", color: chartColor(1), valueFormatter: (v) => `${v}%` },
                        { key: "Closed", kind: "bar", color: chartColor(2), valueFormatter: (v) => `${v}%` },
                      ]}
                    />
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Detail Table */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Cohort detail</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-sm" aria-label="Cohort detail">
                  <thead>
                    <tr className="border-b bg-muted/40">
                      <th scope="col" className="text-left px-4 py-2 font-medium text-xs text-muted-foreground">Segment</th>
                      <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Leads</th>
                      <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Contacted</th>
                      <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Negotiating %</th>
                      <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Close %</th>
                      <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Avg days to close</th>
                    </tr>
                  </thead>
                  <tbody>
                    {byCloseRate.slice(0, 20).map((row) => (
                      <tr key={row.segment} className="border-b hover:bg-muted/30 transition-colors">
                        <td className="px-4 py-2 font-medium max-w-[160px] truncate">{row.segment}</td>
                        <td className="px-4 py-2 text-right text-muted-foreground tabular-nums">{row.totalLeads}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{pct(row.contactedRate)}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{pct(row.negotiationRate)}</td>
                        <td className={`px-4 py-2 text-right font-semibold tabular-nums ${colorForRate(row.closedRate)}`}>
                          {pct(row.closedRate)}
                        </td>
                        <td className="px-4 py-2 text-right text-muted-foreground tabular-nums" aria-label={row.avgDaysToClose != null ? `${Math.round(row.avgDaysToClose)} days` : "no data"}>
                          {row.avgDaysToClose != null ? `${Math.round(row.avgDaysToClose)}d` : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
