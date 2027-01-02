/**
 * Asks before deleting one property or several, and says which deals go with
 * them, and whether a rehab project leaves the list. Until that is known nothing can be deleted; if it changes while the
 * window is open, the server refuses and the window shows what is true now.
 */
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DealsGoing } from "@shared/property/dealsGoing";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineError } from "@/components/inline-error";
import { useTerm } from "@/hooks/use-persona";
import { dealsGoingNow, goesWithProperties } from "@/lib/deal-endings";
import { apiRequest } from "@/lib/queryClient";

interface Props {
  /** The properties asked about; the window is open while there are any. */
  ids: number[];
  title: string;
  question: string;
  confirmLabel: string;
  /** Deletes them. Says itself what went wrong, and throws. */
  onDelete: (shown: DealsGoing) => Promise<unknown>;
  onClose: () => void;
}

/** Nothing of it exists while no property is asked about, so every opening asks afresh. */
export function DeletePropertiesDialog(props: Props) {
  return props.ids.length === 0 ? null : <Asking {...props} />;
}

function Asking({ ids, title, question, confirmLabel, onDelete, onClose }: Props) {
  const client = useQueryClient();
  const deal = useTerm("entity.deal").toLowerCase();
  const deals = useTerm("entity.deal.plural").toLowerCase();
  const key = ["/api/properties/delete-preview", ids];
  const going = useQuery<DealsGoing>({
    queryKey: key,
    queryFn: async () => (await apiRequest("POST", "/api/properties/delete-preview", { ids })).json(),
    staleTime: 0,
    gcTime: 0,
  });
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  // The button also asks the window to close; it stays until the answer is in.
  const waiting = useRef(false);
  const known = going.data;

  const close = () => {
    if (!waiting.current) onClose();
  };
  const confirm = async () => {
    if (!known || waiting.current) return;
    waiting.current = true;
    setBusy(true);
    let now: DealsGoing | null = null;
    try {
      await onDelete(known);
    } catch (error) {
      now = dealsGoingNow(error);
    }
    waiting.current = false;
    setBusy(false);
    if (!now) return close();
    client.setQueryData(key, now);
    setChanged(true);
  };

  const what = known ? goesWithProperties(known, ids.length, deal, deals) : going.isFetching ? `Checking which ${deals} go with ${ids.length === 1 ? "it" : "them"}…` : "";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && close()}
      title={title}
      description={`${question} ${what}`.trim()}
      confirmLabel={confirmLabel}
      onConfirm={confirm}
      isLoading={busy}
      confirmDisabled={!known}
    >
      {!known && going.isError && !going.isFetching && (
        <div role="alert">
          <InlineError message={`We couldn't check which ${deals} go with ${ids.length === 1 ? "it" : "them"}, so nothing can be deleted yet.`} onRetry={() => void going.refetch()} testId="delete-preview-error" />
        </div>
      )}
      {changed && (
        <p role="status" className="text-sm font-medium" data-testid="delete-preview-changed">
          This changed while the window was open, so nothing was deleted. Read it again, then decide.
        </p>
      )}
    </ConfirmDialog>
  );
}
