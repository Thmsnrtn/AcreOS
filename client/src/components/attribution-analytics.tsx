/**
 * T98 — Attribution Analytics Component
 *
 * Which campaigns and lead sources the closed deals and sales came from
 * (server/services/attributionService.ts), over a chosen range of days.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CartesianChart, PieChart } from "@/components/ui/chart";
import { chartColor } from "@/lib/chartPalette";
import { SALES_BY_LEAD, SALES_MEAN, salesLeftOut, salesText } from "@/lib/sales-figures";
import { TrendingUp, DollarSign, Target, Mail } from "lucide-react";
import { dayForInput, todayForInput } from "@/lib/calendar-date";

interface AttributionRow {
  name: string;
  channel: string | null;
  leadsClosed: number;
  sales: number | null;
  salesCount: number;
}

interface AttributionReport {
  dateRange: { from: string; to: string };
  byCampaign: AttributionRow[];
  bySource: AttributionRow[];
  summary: {
    leadsClosed: number;
    sales: number | null;
    salesWithoutPrice: number;
    salesWithoutLead: number;
    topCampaign: string | null;
    topSource: string | null;
  };
}

const CHANNEL_LABELS: Record<string, string> = {
  direct_mail: "Direct mail",
  email: "Email",
  sms: "Text",
  multi_channel: "Several channels",
};

const DATE_RANGES = [
  { label: "30d", days: 30 },
  { label: "60d", days: 60 },
  { label: "90d", days: 90 },
  { label: "1y", days: 365 },
];

function fmt$(n: number) {
  if (n >= 1000000) return `$${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `$${(n / 1000).toFixed(0)}K`;
  return `$${n.toLocaleString()}`;
}

export function AttributionAnalytics() {
  const [rangeDays, setRangeDays] = useState(90);

  const from = dayForInput(-rangeDays);
  const to = todayForInput();

  const { data, isLoading, error } = useQuery<AttributionReport>({
    queryKey: ["/api/analytics/attribution", from, to],
    queryFn: () =>
      fetch(`/api/analytics/attribution?from=${from}&to=${to}`, { credentials: "include" }).then(r => {
        if (!r.ok) throw new Error("Failed to load attribution data");
        return r.json();
      }),
  });

  const sourcePieData = data?.bySource.filter(s => s.leadsClosed > 0).map(s => ({ name: s.name, value: s.leadsClosed })) ?? [];
  const salesChartData = data?.bySource.flatMap(s => (s.sales ? [{ name: s.name, Sales: s.sales }] : [])).slice(0, 10) ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h2 className="font-semibold flex items-center gap-2">
            <Target className="w-4 h-4" aria-hidden="true" /> Attribution
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5 m-0">
            Which campaigns and lead sources your closed deals and sales came from.
          </p>
        </div>
        <div className="flex gap-1" role="radiogroup" aria-label="Attribution date range">
          {DATE_RANGES.map(r => (
            <Button
              key={r.label}
              type="button"
              role="radio"
              aria-checked={rangeDays === r.days}
              variant={rangeDays === r.days ? "default" : "outline"}
              size="sm"
              className="text-xs h-7"
              onClick={() => setRangeDays(r.days)}
              aria-label={`Show last ${r.label}`}
            >
              {r.label}
            </Button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-2" role="status" aria-busy="true" aria-label="Loading attribution data">
          {[1, 2, 3].map(i => <Skeleton key={i} className="h-12 w-full" />)}
          <span className="sr-only">Loading…</span>
        </div>
      ) : error ? (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground text-sm" role="alert">
            Unable to load attribution data.
          </CardContent>
        </Card>
      ) : !data ? null : (
        <>
          {/* Summary */}
          <ul aria-label="Attribution summary" className="grid grid-cols-2 md:grid-cols-4 gap-3 list-none p-0 m-0">
            {[
              { label: "Leads closed", value: data.summary.leadsClosed, icon: Target },
              { label: "Sales", value: salesText(data.summary.sales, fmt$), icon: DollarSign },
              { label: "Top campaign", value: data.summary.topCampaign ?? "—", icon: TrendingUp },
              { label: "Top lead source", value: data.summary.topSource ?? "—", icon: Mail },
            ].map(({ label, value, icon: Icon }) => (
              <li key={label} className="list-none">
                <Card aria-label={`${label}: ${String(value)}`}>
                  <CardContent className="pt-3 pb-3 flex items-center gap-2">
                    <Icon className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
                    <div>
                      <div className="text-xs text-muted-foreground" aria-hidden="true">{label}</div>
                      <div className="text-sm font-semibold truncate max-w-[110px] tabular-nums" aria-hidden="true">{String(value)}</div>
                    </div>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>

          <p className="text-xs text-muted-foreground" data-testid="text-attribution-sales-meaning">
            {[
              "Leads closed had their first deal close in this range.",
              SALES_MEAN,
              SALES_BY_LEAD,
              ...salesLeftOut({ withoutPrice: data.summary.salesWithoutPrice, withoutLead: data.summary.salesWithoutLead }),
            ].join(" ")}
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Lead source pie */}
            {sourcePieData.length > 0 && (
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">Leads closed by source</CardTitle>
                </CardHeader>
                <CardContent>
                  <div
                    role="img"
                    aria-label={`Leads closed by source: ${sourcePieData.map(d => `${d.name} ${d.value}`).join(", ")}`}
                  >
                    <div className="h-[200px]">
                      <PieChart
                        data={sourcePieData}
                        dataKey="value"
                        nameKey="name"
                        outerRadius={80}
                        legend
                        fontSize={11}
                      />
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Sales by source */}
            {salesChartData.length > 0 && (
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">Sales by source</CardTitle>
                </CardHeader>
                <CardContent>
                  <div
                    role="img"
                    aria-label={`Sales by source: ${salesChartData.map(d => `${d.name} ${fmt$(d.Sales)}`).join(", ")}`}
                  >
                    <div className="h-[200px]">
                      <CartesianChart
                        data={salesChartData}
                        xKey="name"
                        fontSize={10}
                        margin={{ top: 0, right: 8 }}
                        grid
                        yTickFormatter={fmt$}
                        series={[{ key: "Sales", kind: "bar", color: chartColor(0), valueFormatter: fmt$ }]}
                      />
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>

          {/* Campaign Table */}
          {data.byCampaign.length > 0 && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">By campaign</CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm" aria-label="Leads closed and sales by campaign">
                    <thead>
                      <tr className="border-b bg-muted/40">
                        <th scope="col" className="text-left px-4 py-2 font-medium text-xs text-muted-foreground">Campaign</th>
                        <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Channel</th>
                        <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Leads closed</th>
                        <th scope="col" className="text-right px-4 py-2 font-medium text-xs text-muted-foreground">Sales</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byCampaign.slice(0, 15).map((row, i) => (
                        <tr key={i} className="border-b hover:bg-muted/30 transition-colors">
                          <td className="px-4 py-2 font-medium max-w-[160px] truncate">{row.name}</td>
                          <td className="px-4 py-2 text-right">
                            {row.channel ? (
                              <Badge variant="outline" className="text-xs">{CHANNEL_LABELS[row.channel] ?? row.channel}</Badge>
                            ) : "—"}
                          </td>
                          <td className="px-4 py-2 text-right tabular-nums">{row.leadsClosed}</td>
                          <td className="px-4 py-2 text-right font-medium tabular-nums">{salesText(row.sales, fmt$)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}

          {!data.byCampaign.length && (
            <Card>
              <CardContent className="py-8 text-center text-muted-foreground text-sm" role="status">
                No deals with your leads closed in this date range.
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
