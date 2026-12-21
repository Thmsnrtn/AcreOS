import { useQuery } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { QueryErrorState } from "@/components/query-error-state";
import type { LeadQualityDistribution as Figures } from "@shared/leads/leadQualityTiers";

/**
 * The tier mix above the Leads list, counted by the server over every live
 * lead the list can page through (`GET /api/leads/quality-distribution`).
 *
 * It used to be derived from the rows of the page on screen and labelled
 * "{n} total", so a 3,000-lead book read "25 total". The key sits under
 * "/api/leads" so every lead mutation that refreshes the list refreshes this.
 */
const LEAD_QUALITY_DISTRIBUTION_KEY = ["/api/leads", "quality-distribution"] as const;

export function LeadQualityDistribution() {
  const { data, isLoading, error, refetch, isRefetching } = useQuery<Figures>({
    queryKey: LEAD_QUALITY_DISTRIBUTION_KEY,
    staleTime: 60 * 1000,
  });

  if (isLoading) return null;
  if (error) {
    return (
      <QueryErrorState
        compact
        error={error}
        onRetry={() => refetch()}
        isRetrying={isRefetching}
        title="Couldn't load the lead quality distribution"
        testId="lead-quality-distribution-error"
      />
    );
  }
  if (!data || data.total === 0) return null;

  const { total, overdue } = data;
  const { A: tierA, B: tierB, C: tierC, D: tierD } = data.tiers;

  return (
    <div className="rounded-xl border bg-card p-4 space-y-2" data-testid="lead-quality-distribution">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-muted-foreground uppercase tracking-wide">
          Lead quality distribution — <span className="tabular-nums" data-testid="lead-quality-total">{total}</span> total
        </span>
        {overdue > 0 && (
          <span className="flex items-center gap-1 text-acr-warn font-medium">
            <Clock className="w-3 h-3" aria-hidden="true" />{" "}
            <span className="tabular-nums" data-testid="lead-quality-overdue">{overdue}</span> overdue for follow-up
          </span>
        )}
      </div>
      <div
        className="flex h-2 rounded-full overflow-hidden gap-0.5"
        role="img"
        aria-label={`Quality distribution: ${tierA} A-tier, ${tierB} B-tier, ${tierC} C-tier, ${tierD} D-tier`}
      >
        {tierA > 0 && <div className="bg-acr-pos transition-all" style={{ width: `${(tierA / total) * 100}%` }} title={`A tier: ${tierA}`} />}
        {tierB > 0 && <div className="bg-acr-accent transition-all" style={{ width: `${(tierB / total) * 100}%` }} title={`B tier: ${tierB}`} />}
        {tierC > 0 && <div className="bg-acr-warn transition-all" style={{ width: `${(tierC / total) * 100}%` }} title={`C tier: ${tierC}`} />}
        {tierD > 0 && <div className="bg-muted-foreground/30 transition-all" style={{ width: `${(tierD / total) * 100}%` }} title={`D tier: ${tierD}`} />}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {tierA > 0 && <span className="text-micro text-acr-pos dark:text-acr-pos">A tier <strong className="tabular-nums">{tierA}</strong></span>}
        {tierB > 0 && <span className="text-micro text-acr-accent dark:text-acr-accent">B tier <strong className="tabular-nums">{tierB}</strong></span>}
        {tierC > 0 && <span className="text-micro text-acr-warn dark:text-acr-warn">C tier <strong className="tabular-nums">{tierC}</strong></span>}
        {tierD > 0 && <span className="text-micro text-muted-foreground">D tier <strong className="tabular-nums">{tierD}</strong></span>}
      </div>
    </div>
  );
}
