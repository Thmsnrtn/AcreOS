/**
 * A campaign's mailings: what each one mailed, how far one that is going out
 * has got, and what happened to one that stopped part-way.
 */
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { mailingIsOpen, useCampaignMailings, type CampaignMailing } from "@/hooks/use-campaigns";

/** How many pieces of a mailing have been dealt with, one way or the other. */
const done = (m: CampaignMailing) => m.sentPieces + m.failedPieces + (m.sentPieces === 0 ? m.testPieces : 0);

function mailingLine(m: CampaignMailing): string {
  const total = m.totalPieces.toLocaleString("en-US");
  if (m.status === "pending") return `Getting ready to mail ${total}`;
  if (m.status === "sending") return `${m.testPieces > 0 ? "Sending a test" : "Mailing now"}: ${done(m).toLocaleString("en-US")} of ${total}`;
  if (m.status === "settling") return "Stopped part-way. Working out what was mailed";
  if (m.testPieces > 0) return "Test only. Nothing was printed";
  return m.sentPieces === 0 && m.status !== "completed" ? "Nothing was mailed" : `${m.sentPieces.toLocaleString("en-US")} of ${total} mailed`;
}

export function CampaignMailings({ campaignId }: { campaignId: number }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error, refetch } = useCampaignMailings(campaignId);

  // The campaign's own numbers move with the mailing, so read them again too.
  const counted = data?.map((m) => `${m.id}:${m.status}:${m.sentPieces}`).join();
  const lastCounted = useRef(counted);
  useEffect(() => {
    if (lastCounted.current !== undefined && counted !== lastCounted.current) {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
    }
    lastCounted.current = counted;
  }, [counted, queryClient]);

  if (data?.length === 0) return null;
  return (
    <Card className="glass-panel">
      <CardHeader>
        <CardTitle className="text-base">Mailings</CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading && (
          <div className="space-y-2" role="status" aria-label="Loading mailings">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}
        {isError && !data && (
          <QueryErrorState compact error={error} onRetry={() => refetch()} title="Couldn't load this campaign's mailings" testId="error-state-mailings" />
        )}
        {data && (
          <ul className="max-h-72 space-y-3 overflow-y-auto text-sm" data-testid="list-mailings">
            {data.map((m) => (
              <li key={m.id} data-testid={`mailing-${m.id}`}>
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span className="font-medium tabular-nums">{mailingLine(m)}</span>
                  {m.createdAt && <span className="text-muted-foreground">{format(new Date(m.createdAt), "PP")}</span>}
                </div>
                {m.status === "sending" && (
                  <Progress value={(done(m) / m.totalPieces) * 100} className="mt-1 h-2" aria-label={mailingLine(m)} />
                )}
                {!mailingIsOpen(m) && m.completedAt && m.errorMessage && <p className="text-muted-foreground">{m.errorMessage}</p>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
