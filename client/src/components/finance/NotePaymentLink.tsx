import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, Loader2 } from "lucide-react";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useCopy } from "@/hooks/use-copy";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { formatCents } from "@shared/finance/cents";
import { apiRequest } from "@/lib/queryClient";

/** Everything due, when that is more than one payment. */
type CatchUp = { installments: number; amountCents: number } | null;
type Ask =
  | { amountCents: number; alreadyPaidCents: number; lateFeesOwedCents: number; catchUp: CatchUp; refusal: null }
  | { amountCents: null; refusal: { reason: string; message: string } };

/**
 * The lender's payment link for one note: what it will ask for, then the link
 * and what it asks for. The server decides the amount, by the rule the borrower
 * portal uses. A borrower more than one payment behind picks between one payment
 * and everything due, so both are shown here.
 */
export function NotePaymentLink({ note }: { note: { id: number; currentBalance?: string | null; nextPaymentDate?: unknown; status?: string | null } }) {
  const { toast } = useToast();
  const { copy } = useCopy();
  const queryClient = useQueryClient();
  const path = `/api/stripe/connect/payment-link/${note.id}`;
  // Under "/api/notes", so recording a payment asks again.
  const askKey = ["/api/notes", note.id, "payment-link"];
  const ask = useQuery<Ask>({
    queryKey: askKey,
    queryFn: async () => (await apiRequest("GET", `${path}/amount`)).json(),
    staleTime: 0,
  });

  // A link is shown only while the note stands as it did when it was made: a
  // payment recorded since has turned it off.
  const standing = [note.id, note.currentBalance, String(note.nextPaymentDate), note.status].join("|");
  const make = useMutation({
    mutationFn: async (_standing: string) =>
      (await apiRequest("GET", path)).json() as Promise<{ paymentLink: string; amountCents: number; catchUp: CatchUp; reused: boolean }>,
    onSuccess: (made) =>
      toast({
        title: made.reused ? "This link is still open" : "Payment link created",
        description: "Stripe hosts it on your own account — the payment settles to you, and RangeMeridian takes no cut.",
      }),
    onError: (err) => toast({ title: "Couldn't generate payment link", description: refusalMessage(err), variant: "destructive" }),
    // A payment found on the way, or a refusal, changes what the note shows.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/notes"] }),
  });
  const link = make.data && make.variables === standing ? make.data : null;

  if (ask.isError) return <QueryErrorState error={ask.error} onRetry={() => ask.refetch()} />;
  if (!ask.data) return <Skeleton className="h-20 w-full rounded-card" />;
  const asked = ask.data;

  return (
    <>
      {asked.refusal !== null ? (
        <p className="text-sm text-muted-foreground" data-testid="text-payment-link-refusal">
          {asked.refusal.message}
        </p>
      ) : (
        <div className="bg-muted/50 rounded-card p-3 space-y-1">
          <div className="flex justify-between items-center">
            <span className="text-sm text-muted-foreground">{asked.catchUp ? "One payment" : "The link will ask for"}</span>
            <span className="font-bold tabular-nums" data-testid="text-payment-link-asks">
              {formatCents(asked.amountCents)}
            </span>
          </div>
          {asked.catchUp && (
            <>
              <div className="flex justify-between items-center">
                <span className="text-sm text-muted-foreground">Or all {asked.catchUp.installments} payments due</span>
                <span className="font-bold tabular-nums" data-testid="text-payment-link-catch-up">
                  {formatCents(asked.catchUp.amountCents)}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">The borrower picks one when they open the link.</p>
            </>
          )}
          {(asked.alreadyPaidCents > 0 || asked.lateFeesOwedCents > 0) && (
            <p className="text-xs text-muted-foreground">
              {[
                asked.alreadyPaidCents > 0 && `${formatCents(asked.alreadyPaidCents)} of ${asked.catchUp ? "the oldest" : "this"} payment is already paid.`,
                asked.lateFeesOwedCents > 0 && `${asked.catchUp ? "Both include" : "Includes"} ${formatCents(asked.lateFeesOwedCents)} in late fees.`,
              ]
                .filter(Boolean)
                .join(" ")}
            </p>
          )}
        </div>
      )}

      <Button
        onClick={() => make.mutate(standing)}
        disabled={make.isPending || asked.refusal !== null}
        className="w-full min-h-11 pointer-fine:sm:min-h-9"
        data-testid="button-generate-payment-link"
      >
        {make.isPending ? (
          <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
        ) : (
          <Link2 className="w-4 h-4 mr-2" aria-hidden="true" />
        )}
        Generate payment link
      </Button>

      {link && asked.refusal === null && (
        <div className="space-y-2">
          <Label htmlFor="text-payment-link" className="text-sm font-medium">
            Payment link for {formatCents(link.amountCents)}
            {link.catchUp && ` or ${formatCents(link.catchUp.amountCents)}`}
          </Label>
          <div className="flex gap-2">
            <Input
              id="text-payment-link"
              value={link.paymentLink}
              readOnly
              className="font-mono text-xs"
              onFocus={(e) => e.currentTarget.select()}
              data-testid="text-payment-link"
            />
            <Button
              size="icon"
              variant="outline"
              className="h-11 w-11 pointer-fine:sm:h-9 pointer-fine:sm:w-9 shrink-0"
              onClick={() => copy(link.paymentLink, "Payment link copied to clipboard")}
              aria-label="Copy payment link to clipboard"
              data-testid="button-copy-payment-link"
            >
              <Copy className="w-4 h-4" aria-hidden="true" />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Share this link with the borrower.{" "}
            {link.catchUp && "It shows both amounts as they stand when it is opened. "}
            It takes one card payment, on your own Stripe account
            &mdash; RangeMeridian doesn&rsquo;t hold it or take a share. Recording a payment, or making a
            new link, turns it off.
          </p>
        </div>
      )}
    </>
  );
}
