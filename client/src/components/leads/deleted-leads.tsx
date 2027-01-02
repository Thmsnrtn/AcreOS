/** The Leads page's "Deleted" filter: leads that were deleted, each with a way back. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Trash2, Undo2 } from "lucide-react";
import type { DeletedLead } from "@shared/leads/deletedLeads";
import { EmptyState } from "@/components/empty-state";
import { ListSkeleton } from "@/components/list-skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { useRestoreLead } from "@/hooks/use-leads";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";

const STEP = 50;

export function DeletedLeads({ search, onShowAll }: { search: string; onShowAll: () => void }) {
  const { data, error, isLoading, refetch } = useQuery<DeletedLead[]>({ queryKey: ["/api/leads/deleted"], staleTime: 0 });
  const restore = useRestoreLead();
  const [shown, setShown] = useState(STEP);

  if (isLoading) return <div className="p-4"><ListSkeleton count={5} /></div>;
  if (error || !data) {
    return <QueryErrorState error={error} onRetry={() => void refetch()} title="Couldn't load deleted leads" testId="error-deleted-leads" />;
  }
  const words = search.trim().toLowerCase();
  const found = data.filter((l) => [`${l.firstName ?? ""} ${l.lastName ?? ""}`, l.email, l.phone, l.city].some((v) => v?.toLowerCase().includes(words)));
  if (found.length === 0) {
    return (
      <EmptyState
        icon={Trash2}
        headline={data.length === 0 ? "No deleted leads" : "No deleted leads match your search"}
        subtitle="When you delete a lead, it stays here until you restore it."
        actionIcon={null}
        cta={{ label: "Show all leads", onClick: onShowAll }}
        testId="empty-deleted-leads"
      />
    );
  }
  return (
    <>
      <ul className="divide-y" aria-label="Deleted leads" data-testid="list-deleted-leads">
        {found.slice(0, shown).map((l) => {
          const name = `${l.firstName ?? ""} ${l.lastName ?? ""}`.trim() || "Lead with no name";
          const facts = [l.email, l.phone, [l.city, l.state].filter(Boolean).join(", "), l.deletedAt && `Deleted ${formatDate(l.deletedAt)}`];
          return (
            <li key={l.id} className="flex items-center justify-between gap-3 p-4" data-testid={`row-deleted-lead-${l.id}`}>
              <div className="min-w-0">
                <p className="font-medium truncate">{name}</p>
                <p className="text-sm text-muted-foreground break-words">{facts.filter(Boolean).join(" · ")}</p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                disabled={restore.isPending}
                onClick={() => restore.mutate(l.id)}
                aria-label={`${Verbs.RESTORE} ${name}`}
                data-testid={`button-restore-lead-${l.id}`}
              >
                <Undo2 className="w-4 h-4 mr-1" aria-hidden="true" /> {Verbs.RESTORE}
              </Button>
            </li>
          );
        })}
      </ul>
      {found.length > shown && (
        <div className="p-3 border-t text-center">
          <Button variant="ghost" size="sm" onClick={() => setShown(shown + STEP)}>Show more ({found.length - shown} left)</Button>
        </div>
      )}
    </>
  );
}
