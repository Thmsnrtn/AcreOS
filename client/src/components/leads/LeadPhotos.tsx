import { useQuery } from "@tanstack/react-query";
import { Camera } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { QueryErrorState } from "@/components/query-error-state";
import { formatDate } from "@/lib/format";

interface LeadPhotoList {
  /** `imageUrl` is null when the record has no file behind it. */
  photos: Array<{ id: number; caption: string | null; createdAt: string; imageUrl: string | null }>;
}

/** The photos taken in Drive Mode for this lead. Nothing when there are none. */
export function LeadPhotos({ leadId }: { leadId: number }) {
  const { data, isError, error, refetch, isRefetching } = useQuery<LeadPhotoList>({
    queryKey: ["/api/leads", String(leadId), "photos"],
    queryFn: async () => {
      const res = await fetch(`/api/leads/${leadId}/photos`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load photos (${res.status})`);
      return res.json();
    },
  });

  if (isError) {
    return (
      <QueryErrorState
        compact
        error={error instanceof Error ? error : null}
        onRetry={() => void refetch()}
        isRetrying={isRefetching}
        title="Couldn't load this lead's photos"
        testId="lead-photos-error"
      />
    );
  }
  if (!data || data.photos.length === 0) return null;

  return (
    <Card className="glass-panel" data-testid="lead-photos">
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <Camera className="w-4 h-4" aria-hidden="true" /> Photos
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="grid grid-cols-3 sm:grid-cols-4 gap-2">
          {data.photos.map((photo) => {
            const taken = formatDate(photo.createdAt);
            const name = photo.caption ?? `Photo added ${taken}`;
            return (
              <li key={photo.id} className="text-xs text-muted-foreground">
                {photo.imageUrl ? (
                  <a
                    href={photo.imageUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`${name}, open full size`}
                    className="block rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <img src={photo.imageUrl} alt={name} loading="lazy" className="aspect-square w-full rounded-md object-cover" />
                  </a>
                ) : (
                  <div className="aspect-square rounded-md bg-muted flex items-center justify-center text-center p-1">Image not kept</div>
                )}
                <span className="block truncate mt-1">{photo.caption ?? taken}</span>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
