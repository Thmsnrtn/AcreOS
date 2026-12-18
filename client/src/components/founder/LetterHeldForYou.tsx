/**
 * LetterHeldForYou — the Letter's "what did the system hold for you?" line.
 *
 * Every sentence comes from heldForYouLines() in shared/decisions/awayPosture.ts,
 * the SAME function the 7am briefing email and the Decisions door render, over
 * the SAME awayStatus() + heldForFounder() reading (GET /api/founder/letter/held).
 * Nothing here counts or decides anything. A held read that failed says "not
 * measured", never "nothing is held".
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { PauseCircle } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { heldForYouLines, type AwayStatus, type HeldForFounder } from "@shared/decisions/awayPosture";

export function LetterHeldForYou() {
  const q = useQuery<{ away: AwayStatus; held: HeldForFounder }>({ queryKey: ["/api/founder/letter/held"] });

  if (q.isLoading) {
    return (
      <section className="rounded-lg border border-border bg-card p-4 space-y-2" aria-busy="true" data-testid="letter-held-loading">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-4 w-full" />
      </section>
    );
  }
  if (q.error || !q.data) {
    return (
      <QueryErrorState
        error={(q.error as Error) ?? new Error("No reading")}
        onRetry={() => q.refetch()}
        title="Couldn't read what was held for you"
        compact
      />
    );
  }

  const lines = heldForYouLines(q.data.away, q.data.held);
  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-2" data-testid="letter-held">
      <h2 className="text-sm font-semibold flex items-center gap-2">
        <PauseCircle className="w-4 h-4 text-primary" aria-hidden="true" />
        Held for you
      </h2>
      <p className="text-sm" data-testid="letter-held-headline">{lines.headline}</p>
      {lines.rows.length > 0 ? (
        <>
          <ul className="space-y-0.5 text-sm" role="list" data-testid="letter-held-rows">
            {lines.rows.map((r, i) => (
              <li key={`${i}-${r}`}>{r}</li>
            ))}
          </ul>
          <Link
            href="/founder/decisions"
            className="text-xs text-muted-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
          >
            Answer them in Decisions
          </Link>
        </>
      ) : null}
    </section>
  );
}
