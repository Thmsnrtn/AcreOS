/**
 * A document that no longer says what its deal says: the mark beside it, the
 * question before it is sent, and the offer to withdraw one that is out for
 * signature. The server compares the two (`changedTerms`); nothing here sends,
 * withdraws or changes a document by itself.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import type { GeneratedDocument } from "@shared/schema";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { WithdrawSigningButton } from "@/components/withdraw-signing-button";
import { ApiError, fetchJsonArray } from "@/lib/queryClient";

/** A listed document, with what it says that its deal no longer does. */
export type ListedDocument = GeneratedDocument & { changedTerms?: string[] };

export function ChangedTerms({ document: doc }: { document: { id: number; changedTerms?: string[] } }) {
  if (!doc.changedTerms?.length) return null;
  return (
    <p className="flex items-start gap-1.5 text-xs text-foreground" data-testid={`document-changed-terms-${doc.id}`}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-acr-warn" aria-hidden="true" />
      <span className="min-w-0 break-words">{doc.changedTerms.join(" ")}</span>
    </p>
  );
}

/**
 * For a screen that sends a draft. `asks(error)` is true when the server wants
 * to know first; `dialog` then asks, and `send` runs only on a yes.
 */
export function useSendAsWritten(send: () => void) {
  const [asked, setAsked] = useState<{ terms: string[]; calledOff: boolean } | null>(null);
  const asks = (error: unknown): boolean => {
    const details = error instanceof ApiError ? (error.body?.details as { code?: string; changedTerms?: string[]; calledOff?: boolean } | undefined) : undefined;
    if (details?.code !== "CONTRACT_DIFFERS_FROM_DEAL" || !details.changedTerms) return false;
    setAsked({ terms: details.changedTerms, calledOff: details.calledOff === true });
    return true;
  };
  const dialog = (
    <ConfirmDialog
      open={asked !== null}
      onOpenChange={(open) => { if (!open) setAsked(null); }}
      title={asked?.calledOff ? "Send it even though the deal was called off?" : "Send it even though the deal has changed?"}
      description={`${(asked?.terms ?? []).join(" ")} Nothing was sent. ${asked?.calledOff ? "Send it only if it still needs to be signed." : "To send what the deal says now, make a new one instead."}`}
      confirmLabel="Send it as written"
      cancelLabel="Don't send"
      variant="default"
      onConfirm={() => { setAsked(null); send(); }}
    />
  );
  return { asks, dialog };
}

/** What is out for signature with old details, for one deal or for every deal a lead is the seller on. Nothing when all of it agrees. */
export function ContractsToWithdraw({ about }: { about: { dealId: number } | { sellerId: number } }) {
  const documentsQuery = useQuery<ListedDocument[]>({
    queryKey: ["/api/generated-documents", about],
    queryFn: () => fetchJsonArray<ListedDocument>(`/api/generated-documents?${"dealId" in about ? `dealId=${about.dealId}` : `sellerId=${about.sellerId}`}`),
  });
  if (documentsQuery.isError) {
    return (
      <QueryErrorState
        error={documentsQuery.error as Error}
        onRetry={() => documentsQuery.refetch()}
        title="Couldn't check the contracts that are out for signature"
        testId="contracts-to-withdraw-error"
      />
    );
  }
  const out = (documentsQuery.data ?? []).filter((d) => d.status !== "draft" && d.changedTerms?.length);
  if (out.length === 0) return null;
  return (
    <section
      aria-label="Out for signature with old details"
      className="space-y-3 rounded-card border border-acr-warn/50 bg-acr-warn-soft p-3"
      data-testid="contracts-to-withdraw"
    >
      <h3 className="text-sm font-medium">Out for signature with old details</h3>
      <ul className="m-0 list-none space-y-3 p-0">
        {out.map((doc) => (
          <li key={doc.id} className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <p className="break-words text-sm">{doc.name}</p>
              <ChangedTerms document={doc} />
              <p className="text-xs text-muted-foreground">It can still be signed as it is. Withdraw it and make a new one?</p>
            </div>
            <WithdrawSigningButton document={doc} />
          </li>
        ))}
      </ul>
    </section>
  );
}
