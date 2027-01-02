/**
 * Send a direct mail campaign to chosen leads: pick, confirm, result.
 * Nobody is picked for the customer. The confirm step asks the server who the
 * mailing would really reach and what it would cost, by the rules the send
 * itself uses, so nothing about price or recipients is worked out here.
 */
import { useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { LeadRecipientPicker, type ChosenLeads } from "@/components/lead-recipient-picker";
import { QueryErrorState } from "@/components/query-error-state";
import { MailLaneCard } from "@/components/settings/mail-lane-card";
import { useMailEstimate, useSendDirectMail, type MailEstimateResponse, type MailLeftOut } from "@/hooks/use-campaigns";
import { refusalMessage } from "@/lib/error-utils";
import { plural, usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { ApiError } from "@/lib/queryClient";
import type { Campaign } from "@shared/schema";

const PIECES = [
  { value: "postcard_4x6", label: "Postcard 4x6" },
  { value: "postcard_6x9", label: "Postcard 6x9" },
  { value: "postcard_6x11", label: "Postcard 6x11" },
  { value: "letter_1_page", label: "Letter" },
] as const;

function LeftOutList({ rows }: { rows: MailLeftOut[] }) {
  if (rows.length === 0) return null;
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  return (
    <div data-testid="list-mail-left-out">
      <p className="font-medium">{plural(total, "lead")} left out</p>
      <ul className="max-h-40 list-disc overflow-y-auto pl-5">
        {rows.map((r) => (
          <li key={r.reason}>
            {r.count.toLocaleString("en-US")}: {r.reason}
            {r.leads.length > 0 && (
              <span className="block text-xs text-muted-foreground">
                {r.leads.join(", ")}
                {r.count > r.leads.length && ` and ${r.count - r.leads.length} more`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function priceText(e: MailEstimateResponse): string {
  if (e.lane === "own_account") {
    return e.isTestMode
      ? "Your mail is in test mode, so nothing is printed. In live mode your own mail account bills you, and no RangeMeridian credits are needed."
      : "Printed and billed by your own mail account. No RangeMeridian credits are needed.";
  }
  if (e.isTestMode) return "Your mail is in test mode. Nothing is printed and nothing is charged.";
  return (
    `${usd(e.totalCost / 100)} from your purchased credits (${usd(e.perPieceCost / 100)} each). ` +
    `You have ${usd((e.purchasedCredits ?? 0) / 100)} of purchased credits.` +
    (e.hasEnoughCredits ? "" : ` You need ${usd(e.creditsNeeded / 100)} more. Monthly and bonus credits do not pay for mail.`)
  );
}

/** The send failed with an error: did it certainly not start? */
function sendFailure(err: unknown): string {
  if (err instanceof ApiError && err.status < 500) return refusalMessage(err);
  return (
    "RangeMeridian did not get an answer, so some of this mail may have gone out. " +
    "Look at Mailings on the campaign before you send again: it shows what was mailed."
  );
}

export function SendMailCampaignDialog({ campaign, onClose }: { campaign: Campaign; onClose: () => void }) {
  const [pieceType, setPieceType] = useState<string>("postcard_4x6");
  const [chosen, setChosen] = useState<ChosenLeads>(new Map());
  const [confirming, setConfirming] = useState(false);
  const estimate = useMailEstimate();
  const send = useSendDirectMail();
  const quote = estimate.data;
  const result = send.data;
  const view = result ? "result" : confirming ? "confirm" : "pick";
  const title =
    view === "pick" ? "Send mail"
    : view === "confirm" ? "Check this mailing"
    : result?.inProgress ? "Your mail is going out"
    : result?.piecesQueued ? "Mailing result"
    : result?.piecesUnconfirmed ? "No mail was confirmed"
    : "Nothing was mailed";
  const isPostcard = pieceType !== "letter_1_page";

  const readEstimate = () => estimate.mutate({ campaignId: campaign.id, pieceType, leadIds: Array.from(chosen.keys()) });
  const review = () => {
    send.reset();
    setConfirming(true);
    readEstimate();
  };
  const ready = !!quote && !estimate.isPending && !quote.refusal && quote.hasEnoughCredits && quote.recipientCount > 0;

  return (
    <Dialog open onOpenChange={(open) => !open && !send.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]" data-testid="dialog-send-mail">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Campaign: {campaign.name}</DialogDescription>
        </DialogHeader>

        {view === "pick" && (
          <div className="space-y-4">
            <MailLaneCard compact showRates={false} />
            <div className="space-y-2">
              <Label htmlFor="piece-type-trigger">Mail piece type</Label>
              <Select value={pieceType} onValueChange={setPieceType}>
                <SelectTrigger id="piece-type-trigger" data-testid="select-piece-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PIECES.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <LeadRecipientPicker channel="mail" chosen={chosen} onChange={setChosen} />
          </div>
        )}

        {view === "confirm" && (
          <div className="space-y-3 text-sm">
            {estimate.isPending && (
              <div className="space-y-2" role="status" aria-label="Checking recipients and price">
                <Skeleton className="h-5 w-1/2" />
                <Skeleton className="h-16 w-full" />
              </div>
            )}
            {estimate.isError && (
              <QueryErrorState
                compact
                error={estimate.error}
                onRetry={readEstimate}
                title="Couldn't check the recipients and price"
                testId="error-state-mail-estimate"
              />
            )}
            {quote && !estimate.isPending && (
              <>
                {quote.refusal && (
                  <div className="flex gap-2 rounded-card border border-acr-warn-soft p-3" role="alert" data-testid="text-mail-refusal">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-acr-warn" aria-hidden="true" />
                    <p>{quote.refusal}</p>
                  </div>
                )}
                <p className="font-medium" data-testid="text-mail-count">
                  {quote.recipientCount > 0
                    ? `${plural(quote.recipientCount, "lead")} will get this ${isPostcard ? "postcard" : "letter"}.`
                    : "None of the leads you picked can be mailed."}
                </p>
                <LeftOutList rows={quote.leftOut} />
                {!quote.refusal && <p data-testid="text-mail-price">{priceText(quote)}</p>}
                {ready && !quote.isTestMode && (
                  <p className="font-medium" data-testid="text-mail-is-real">
                    This is real mail. Once sent, it cannot be taken back.
                  </p>
                )}
              </>
            )}
            <div className="rounded-card bg-muted/50 p-3">
              {isPostcard && <p className="font-medium">Back: {campaign.subject || "This campaign has no subject yet."}</p>}
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap">{campaign.content || "This campaign has no content yet."}</p>
            </div>
            {send.isError && (
              <div className="flex gap-2 rounded-card border border-acr-neg-soft p-3" role="alert" data-testid="text-mail-send-error">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-acr-neg" aria-hidden="true" />
                <p>{sendFailure(send.error)}</p>
              </div>
            )}
          </div>
        )}

        {view === "result" && result && (
          <div className="space-y-3 text-sm" aria-live="polite" data-testid="mail-send-result">
            <p className="font-medium" data-testid="text-mail-sent">
              {result.inProgress || result.piecesQueued === 0
                ? result.message
                : result.isTestMode
                  ? `Test only. ${plural(result.piecesQueued, "piece")} would have been mailed. Nothing was printed.`
                  : `${plural(result.piecesQueued, "piece")} mailed.`}
            </p>
            {result.piecesQueued > 0 && !result.isTestMode && !result.inProgress && (
              <p>{result.totalCost > 0 ? `${usd(result.totalCost)} of purchased credits charged.` : "No RangeMeridian credits charged."}</p>
            )}
            <LeftOutList rows={result.leftOut} />
            {result.warning && <p className="text-muted-foreground">{result.warning}</p>}
          </div>
        )}

        <DialogFooter>
          {view === "pick" && (
            <>
              <Button variant="outline" onClick={onClose} data-testid="button-cancel-send">
                {Verbs.CANCEL}
              </Button>
              <Button disabled={chosen.size === 0} onClick={review} data-testid="button-review-mail">
                Review
              </Button>
            </>
          )}
          {view === "confirm" && (
            <>
              <Button variant="outline" disabled={send.isPending} onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button
                disabled={!ready || send.isPending}
                onClick={() => send.mutate({ campaignId: campaign.id, pieceType, leadIds: Array.from(chosen.keys()) })}
                data-testid="button-confirm-send"
              >
                {send.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                {send.isPending ? "Sending…" : quote?.isTestMode ? "Send test mail" : "Send mail"}
              </Button>
            </>
          )}
          {view === "result" && (
            <Button onClick={onClose} data-testid="button-close-mail-result">
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
