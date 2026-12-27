/**
 * Stops the signing links of a document that is out for signature. Shown only
 * while a link still works: a document whose links have ended says so instead.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import type { GeneratedDocument } from "@shared/schema";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";

type SigningDocument = Pick<GeneratedDocument, "id" | "name" | "status" | "expiresAt">;

/** Sent out and not finished. */
const isOut = (d: SigningDocument) => d.status === "pending_signature" || d.status === "partially_signed";
/** Out, but nobody can sign it any more: withdrawn after one signature, or past its date. */
export const signingLinksEnded = (d: SigningDocument) =>
  isOut(d) && !!d.expiresAt && new Date(d.expiresAt).getTime() <= Date.now();

export function WithdrawSigningButton({ document: doc }: { document: SigningDocument }) {
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const withdraw = useMutation({
    mutationFn: () => apiRequest("POST", `/api/generated-documents/${doc.id}/withdraw`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/generated-documents"] });
      queryClient.invalidateQueries({ queryKey: ["/api/documents/overview"] });
      toast({ title: "Signing links stopped", description: "Nobody was contacted. Let the signers know." });
    },
    onError: (err: Error) =>
      toast({ title: "Couldn't stop the signing links", description: err.message, variant: "destructive" }),
    onSettled: () => setAsking(false),
  });

  if (!isOut(doc) || signingLinksEnded(doc)) return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="min-h-11 pointer-fine:sm:min-h-9"
        onClick={() => setAsking(true)}
        aria-label={`Withdraw ${doc.name} from signing`}
        data-testid={`button-withdraw-document-${doc.id}`}
      >
        <Undo2 className="w-3 h-3 mr-1" aria-hidden="true" />
        Withdraw
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Stop this document from being signed?"
        description={
          `The signing links for "${doc.name}" stop working right away, and nobody is told, so let the signers know. ` +
          (doc.status === "partially_signed"
            ? "A signature already made stays on file. Withdrawing doesn't undo it."
            : "To send a corrected version, prepare a new document.")
        }
        confirmLabel="Stop the links"
        cancelLabel="Keep it out for signing"
        isLoading={withdraw.isPending}
        onConfirm={() => withdraw.mutate()}
      />
    </>
  );
}
