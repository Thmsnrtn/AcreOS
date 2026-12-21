/**
 * LetterSelfTest — the Letter's "did the product work last night?" line.
 *
 * Every sentence comes from nightlySelfTestLines() in
 * shared/evidence/nightlySelfTest.ts — the SAME function the 7am briefing
 * email renders — over the SAME readNightlySelfTest() reading
 * (GET /api/founder/letter/self-test). Nothing here computes a verdict, and
 * a reading that could not be taken says "not measured", never "passed".
 */
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { nightlySelfTestLines, type NightlySelfTestReading } from "@shared/evidence/nightlySelfTest";

export function LetterSelfTest() {
  const q = useQuery<NightlySelfTestReading>({ queryKey: ["/api/founder/letter/self-test"], staleTime: 15 * 60 * 1000 });

  if (q.isLoading) {
    return (
      <section className="rounded-lg border border-border bg-card p-4 space-y-2" aria-busy="true" data-testid="letter-self-test-loading">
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
        title="Couldn't read last night's self-test"
        compact
      />
    );
  }

  const lines = nightlySelfTestLines(q.data);
  const runUrl = q.data.run?.url;
  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-2" data-testid="letter-self-test">
      <h2 className="text-sm font-semibold flex items-center gap-2">
        <ShieldCheck className="w-4 h-4 text-primary" aria-hidden="true" />
        Did the product work last night?
      </h2>
      <p className="text-sm" data-testid="letter-self-test-headline">{lines.headline}</p>
      {lines.rows.length > 0 ? (
        <ul className="space-y-0.5 text-sm" role="list" data-testid="letter-self-test-rows">
          {lines.rows.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}
      {runUrl ? (
        <a
          href={runUrl}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-muted-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
        >
          Open the run
        </a>
      ) : null}
    </section>
  );
}
