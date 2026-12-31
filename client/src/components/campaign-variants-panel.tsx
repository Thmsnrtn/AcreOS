/**
 * Extra versions saved on a campaign. They were offered as a split of the
 * send, but every send uses the campaign's own message, so they are shown as
 * the drafts they are. Nothing is drawn when a campaign has none.
 */
import { useQuery } from "@tanstack/react-query";
import type { Campaign, CampaignVariant } from "@shared/schema";
import { AB_TESTS_NOT_RUN } from "@shared/outreach/abTests";
import { Card, CardContent } from "@/components/ui/card";
import { QueryErrorState } from "@/components/query-error-state";

export function CampaignVariantsPanel({ campaign }: { campaign: Campaign }) {
  const { data, isLoadingError, error, refetch } = useQuery<CampaignVariant[]>({
    queryKey: [`/api/campaigns/${campaign.id}/variants`],
  });
  if (isLoadingError) {
    return (
      <QueryErrorState
        compact
        error={error}
        onRetry={() => void refetch()}
        title="Couldn't load this campaign's saved versions"
        testId="error-state-campaign-variants"
      />
    );
  }
  if (!data?.length) return null;
  return (
    <section className="space-y-3 border-t pt-4" aria-label="Saved versions">
      <h3 className="font-semibold">Saved versions that are not sent</h3>
      <p className="text-sm text-muted-foreground">{AB_TESTS_NOT_RUN}</p>
      <ul className="space-y-2">
        {data.map((v) => (
          <li key={v.id}>
            <Card data-testid={`variant-card-${v.id}`}>
              <CardContent className="space-y-1 p-3 text-sm">
                <p className="font-medium">{v.name}</p>
                {v.subject && <p>Subject: {v.subject}</p>}
                {v.body && <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-muted-foreground">{v.body}</p>}
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
