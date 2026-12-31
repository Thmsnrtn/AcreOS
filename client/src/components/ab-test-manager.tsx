/**
 * A/B tests saved before RangeMeridian stopped offering them. No send ever
 * split a campaign, so there is nothing to create, start or finish here: the
 * old records can be read and deleted.
 */
import { useQuery } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import type { AbTest, AbTestVariant, Campaign } from "@shared/schema";
import { AB_TESTS_NOT_RUN, AB_TEST_NO_SENDS, abTestHasSends } from "@shared/outreach/abTests";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useDeleteAbTest } from "@/hooks/use-ab-tests";
import { plural } from "@/lib/format";

type AbTestRecord = AbTest & { variants: AbTestVariant[] };

/** Every saved test of the organization. */
export function useAbTestRecords() {
  return useQuery<AbTestRecord[]>({ queryKey: ["/api/ab-tests"] });
}

function AbTestCard({ test }: { test: AbTestRecord }) {
  const remove = useDeleteAbTest();
  const compared = abTestHasSends(test.variants.map((v) => v.sent));
  const winner = compared ? test.variants.find((v) => v.id === test.winnerId) : undefined;
  return (
    <Card data-testid={`card-ab-test-${test.id}`}>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-base">{test.name}</CardTitle>
          <Button
            variant="outline"
            size="icon"
            aria-label={`Delete A/B test: ${test.name}`}
            disabled={remove.isPending}
            onClick={() => remove.mutate(test.id)}
            data-testid={`button-delete-test-${test.id}`}
          >
            {remove.isPending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p data-testid={`text-ab-test-verdict-${test.id}`}>
          {compared ? (winner ? `Winner: ${winner.name}` : "No winner was recorded.") : AB_TEST_NO_SENDS}
        </p>
        <ul className="space-y-2" aria-label={`Versions in ${test.name}`}>
          {test.variants.map((v) => (
            <li key={v.id} className="rounded-card border p-3">
              <p className="flex flex-wrap items-center gap-2 font-medium">
                {v.name}
                {v.isControl && <Badge variant="outline">Original</Badge>}
              </p>
              {v.subject && <p>Subject: {v.subject}</p>}
              {v.content && <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-muted-foreground">{v.content}</p>}
              {(v.sent ?? 0) > 0 && (
                <p className="text-muted-foreground tabular-nums">
                  {v.sent} sent, {plural(v.responded ?? 0, "response")}
                </p>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** The saved tests: one campaign's (nothing at all when it has none), or everyone's with the reason there are no new ones. */
export function AbTestManager({ campaign }: { campaign?: Campaign }) {
  const { data, isLoading, isLoadingError, error, refetch } = useAbTestRecords();

  if (isLoading) {
    return campaign ? null : (
      <div className="space-y-2" role="status" aria-label="Loading A/B tests">
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (isLoadingError) {
    return (
      <QueryErrorState compact error={error} onRetry={() => void refetch()} title="Couldn't load your A/B tests" testId="error-state-ab-tests" />
    );
  }
  const tests = (data ?? []).filter((t) => !campaign || t.campaignId === campaign.id);
  if (campaign && tests.length === 0) return null;
  return (
    <section className={campaign ? "space-y-3 border-t pt-4" : "space-y-4"} aria-label="A/B tests">
      {campaign && <h3 className="font-semibold">Saved A/B tests</h3>}
      <p className="text-sm text-muted-foreground" data-testid="text-ab-tests-not-run">
        {AB_TESTS_NOT_RUN}
      </p>
      {tests.map((t) => (
        <AbTestCard key={t.id} test={t} />
      ))}
      {tests.length === 0 && <p className="text-sm">No A/B tests are saved.</p>}
    </section>
  );
}
