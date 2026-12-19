/**
 * LetterFounderWeek — the Letter's "this week" section: OUTCOMES (what the
 * business achieved) and FOUNDER LOAD (how many times it needed the founder,
 * per paying customer, and which subsystems pulled them in).
 *
 * Every sentence comes from founderWeekLines() in shared/outcomes/founderWeek.ts
 * — the SAME function the 7am briefing email renders — over the SAME
 * computeFounderWeek() report (GET /api/founder/letter/week). Nothing here
 * computes a number. Sources that could not be read say "not measured". The
 * "handled without you" lines come from supportHandledLines() in the same
 * module; a week with no tickets says "no data yet", never 0%.
 */
import { useQuery } from "@tanstack/react-query";
import { Target, Gauge } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { founderWeekLines, supportHandledLines, type FounderWeekReport } from "@shared/outcomes/founderWeek";

export function LetterFounderWeek() {
  const q = useQuery<FounderWeekReport>({ queryKey: ["/api/founder/letter/week"], staleTime: 5 * 60 * 1000 });

  if (q.isLoading) {
    return (
      <section className="rounded-lg border border-border bg-card p-4 space-y-2" aria-busy="true" data-testid="letter-founder-week-loading">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-10/12" />
      </section>
    );
  }
  if (q.error || !q.data) {
    return (
      <QueryErrorState
        error={(q.error as Error) ?? new Error("No report")}
        onRetry={() => q.refetch()}
        title="Couldn't read this week's outcomes"
        compact
      />
    );
  }

  const lines = founderWeekLines(q.data);
  const support = supportHandledLines(q.data);
  return (
    <div className="space-y-3">
      <section className="rounded-lg border border-border bg-card p-4 space-y-2" data-testid="letter-week-outcomes">
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <Target className="w-4 h-4 text-primary" aria-hidden="true" />
          This week's outcomes
        </h2>
        <ul className="space-y-1 text-sm" role="list">
          {lines.outcomes.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </section>

      <section className="rounded-lg border border-border bg-card p-4 space-y-2" data-testid="letter-founder-load">
        <h2 className="text-sm font-semibold flex items-center gap-2">
          <Gauge className="w-4 h-4 text-primary" aria-hidden="true" />
          How much of you the business needed
        </h2>
        <ul className="space-y-1 text-sm" role="list">
          {lines.load.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <div className="pt-1" data-testid="letter-support-handled">
          <p className="text-xs font-medium text-muted-foreground">Support tickets handled without you</p>
          <ul className="mt-1 space-y-0.5 text-sm" role="list">
            {support.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
        {lines.causes.length > 0 ? (
          <div className="pt-1">
            <p className="text-xs font-medium text-muted-foreground">
              What pulled you in, biggest first — the work to automate next
            </p>
            <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-sm" data-testid="letter-founder-load-causes">
              {lines.causes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ol>
          </div>
        ) : null}
      </section>
    </div>
  );
}
