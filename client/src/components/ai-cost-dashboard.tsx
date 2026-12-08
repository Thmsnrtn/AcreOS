import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { CartesianChart } from "@/components/ui/chart";
import { Sparkles, TrendingDown, DollarSign, Zap, PiggyBank } from "lucide-react";

interface ProviderData {
  provider: string;
  calls: number;
  actualCost: number;
  potentialCost: number;
  savings: number;
}

interface CostSavingsData {
  /** Calls the server could PRICE. See `unpricedCalls`. */
  totalCalls: number;
  /**
   * Calls it refused to price — no model recorded, an unknown model, or
   * neither a cost nor token counts. The server used to fill that gap by
   * assuming 1,000 tokens on the premium model and adding the result to the
   * figures below; a dollar amount nobody spent, on the page telling the
   * customer what they spent. Surfaced instead of hidden, because a total that
   * silently covers fewer calls than were made is the same lie one step
   * quieter.
   */
  unpricedCalls?: number;
  totalActualCost: number;
  totalPotentialCost: number;
  totalSavings: number;
  savingsPercent: number;
  byProvider: ProviderData[];
  monthStart: string;
}

const PROVIDER_COLORS: Record<string, string> = {
  openrouter: "hsl(85, 45%, 45%)",
  openai: "hsl(200, 70%, 50%)",
  deepseek: "hsl(160, 50%, 45%)",
};

const PROVIDER_LABELS: Record<string, string> = {
  openrouter: "DeepSeek (OpenRouter)",
  openai: "OpenAI",
  deepseek: "DeepSeek",
};

export function AICostDashboard() {
  const { data, isLoading, error } = useQuery<CostSavingsData>({
    queryKey: ["/api/ai/cost-savings"],
  });

  if (isLoading) {
    return (
      <Card role="status" aria-busy="true" aria-label="Loading AI cost savings">
        <CardHeader>
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-72 mt-2" />
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
          <span className="sr-only">Loading…</span>
        </CardContent>
      </Card>
    );
  }

  if (error || !data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="w-5 h-5" />
            AI Cost Savings
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground">Unable to load cost savings data.</p>
        </CardContent>
      </Card>
    );
  }

  const chartData = [
    {
      name: "Cost Comparison",
      actual: data.totalActualCost,
      potential: data.totalPotentialCost,
    },
  ];

  const providerChartData = data.byProvider.map((p) => ({
    name: PROVIDER_LABELS[p.provider] || p.provider,
    calls: p.calls,
    actualCost: p.actualCost,
    potentialCost: p.potentialCost,
    savings: p.savings,
    provider: p.provider,
  }));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="w-5 h-5" />
          AI Cost Savings
        </CardTitle>
        <CardDescription>
          Smart routing saves money by using efficient models for simple tasks.
          {data.unpricedCalls
            ? ` ${data.unpricedCalls.toLocaleString()} call${data.unpricedCalls === 1 ? "" : "s"} this month had no model or token record, so they are not counted in the figures below.`
            : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="p-4 rounded-card bg-muted/50">
            <div className="flex items-center gap-2 text-muted-foreground text-sm mb-1">
              <Zap className="w-4 h-4" />
              Total AI Calls
            </div>
            <div className="text-2xl font-bold" data-testid="text-ai-calls">
              {data.totalCalls.toLocaleString()}
            </div>
            <div className="text-xs text-muted-foreground">
              This month
              {data.unpricedCalls ? (
                <>
                  {" · "}
                  <span data-testid="text-unpriced-calls">
                    {data.unpricedCalls.toLocaleString()} not priced
                  </span>
                </>
              ) : null}
            </div>
          </div>

          <div className="p-4 rounded-card bg-muted/50">
            <div className="flex items-center gap-2 text-muted-foreground text-sm mb-1">
              <DollarSign className="w-4 h-4" />
              Actual Cost
            </div>
            <div className="text-2xl font-bold" data-testid="text-actual-cost">
              ${data.totalActualCost.toFixed(4)}
            </div>
            <div className="text-xs text-muted-foreground">What you paid</div>
          </div>

          <div className="p-4 rounded-card bg-muted/50">
            <div className="flex items-center gap-2 text-muted-foreground text-sm mb-1">
              <TrendingDown className="w-4 h-4" />
              Without smart routing
            </div>
            <div className="text-2xl font-bold" data-testid="text-potential-cost">
              ${data.totalPotentialCost.toFixed(4)}
            </div>
            <div className="text-xs text-muted-foreground">What the same work would have cost</div>
          </div>

          <div className="p-4 rounded-card bg-acr-pos/10 border border-acr-pos/20">
            <div className="flex items-center gap-2 text-acr-pos dark:text-acr-pos text-sm mb-1">
              <PiggyBank className="w-4 h-4" />
              Total Savings
            </div>
            <div className="text-2xl font-bold text-acr-pos dark:text-acr-pos" data-testid="text-savings">
              ${data.totalSavings.toFixed(4)}
            </div>
            <Badge variant="secondary" className="mt-1 bg-acr-pos/20 text-acr-pos dark:text-acr-pos">
              {data.savingsPercent.toFixed(1)}% saved
            </Badge>
          </div>
        </div>

        {data.totalCalls > 0 && (
          <>
            <div className="pt-4 border-t">
              <h4 className="text-sm font-medium mb-4">Cost by Provider</h4>
              <div
                className="h-48"
                role="img"
                aria-label={`AI cost by provider bar chart: ${providerChartData.map((d: any) => `${d.name} actual $${d.actualCost?.toFixed(4) ?? 0}, without smart routing $${d.potentialCost?.toFixed(4) ?? 0}`).join("; ")}`}
              >
                <CartesianChart
                  data={providerChartData}
                  xKey="name"
                  fontSize={11}
                  margin={{ top: 10, right: 10 }}
                  yTickFormatter={(value) => `$${value.toFixed(3)}`}
                  legend
                  series={[
                    {
                      key: "actualCost",
                      label: "Actual Cost",
                      kind: "bar",
                      color: "hsl(85, 45%, 45%)",
                      valueFormatter: (v) => `$${v.toFixed(4)}`,
                    },
                    {
                      key: "potentialCost",
                      label: "Without smart routing",
                      kind: "bar",
                      color: "hsl(200, 70%, 50%)",
                      fillOpacity: 0.5,
                      valueFormatter: (v) => `$${v.toFixed(4)}`,
                    },
                  ]}
                />
              </div>
            </div>

            <div className="pt-4 border-t">
              <h4 className="text-sm font-medium mb-3">Provider Breakdown</h4>
              <div className="space-y-3">
                {data.byProvider.map((provider) => (
                  <div
                    key={provider.provider}
                    className="flex items-center justify-between p-3 rounded-card bg-muted/30"
                    data-testid={`provider-${provider.provider}`}
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className="w-3 h-3 rounded-full"
                        style={{ backgroundColor: PROVIDER_COLORS[provider.provider] || "hsl(200, 50%, 50%)" }}
                      />
                      <div>
                        <div className="font-medium">
                          {PROVIDER_LABELS[provider.provider] || provider.provider}
                        </div>
                        <div className="text-sm text-muted-foreground">
                          {provider.calls.toLocaleString()} calls
                        </div>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-medium">${provider.actualCost.toFixed(4)}</div>
                      {provider.savings > 0 && (
                        <div className="text-sm text-acr-pos dark:text-acr-pos">
                          Saved ${provider.savings.toFixed(4)}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {data.totalCalls === 0 && (
          <div className="text-center py-8 text-muted-foreground">
            <Sparkles className="w-12 h-12 mx-auto mb-4 opacity-50" />
            <p>No AI usage this month yet.</p>
            <p className="text-sm">Start using the AI assistant to see cost savings.</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
