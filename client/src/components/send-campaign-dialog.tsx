/**
 * Send an email or text campaign to chosen leads: pick, confirm, result.
 * Every rule (your own sending identity, consent, opt-outs, credits) is the
 * send endpoint's; this shows its answer in its own words.
 */
import { useState } from "react";
import { Link } from "wouter";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { LeadRecipientPicker, type ChosenLeads } from "@/components/lead-recipient-picker";
import { useEmailPriceCents, useSendCampaign, type CampaignSendOutcome, type MessageChannel } from "@/hooks/use-campaigns";
import { plural, usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import type { Campaign } from "@shared/schema";

const NOUN: Record<MessageChannel, string> = { email: "email", sms: "text" };

function CostLine({ channel, count }: { channel: MessageChannel; count: number }) {
  const price = useEmailPriceCents();
  let text: string;
  if (channel === "sms") {
    text = "Texts go out on your own connected number. RangeMeridian charges nothing for them; your carrier bills you.";
  } else if (price.isLoading) {
    text = "Reading the price…";
  } else if (price.cents === undefined) {
    text = "The price could not be read. The result will say what was charged.";
  } else {
    text =
      `At most ${usd((count * price.cents) / 100)} of your RangeMeridian credits (${usd(price.cents / 100)} each). ` +
      "Nothing if it goes out on your own connected email account. Skipped and failed emails are not charged.";
  }
  const failed = channel === "email" && price.cents === undefined && !!price.error;
  return (
    <p className="text-sm text-muted-foreground" data-testid="text-send-cost">
      {text}
      {failed && (
        <Button variant="ghost" size="sm" className="ml-1 h-auto px-1 py-0 underline" onClick={() => void price.refetch()} data-testid="button-retry-send-cost">
          Read the price again
        </Button>
      )}
    </p>
  );
}

function Result({ channel, outcome }: { channel: MessageChannel; outcome: CampaignSendOutcome }) {
  const noun = NOUN[channel];
  const notTried = outcome.remaining.length - (outcome.stopped?.unknown ?? 0);
  return (
    <div className="space-y-3 text-sm" aria-live="polite" data-testid="send-result">
      {outcome.stopped && (
        <div className="flex gap-2 rounded-card border border-acr-warn-soft p-3" role="alert" data-testid="text-send-stopped">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-acr-warn" aria-hidden="true" />
          <div className="space-y-1">
            <p>{outcome.stopped.message}</p>
            {outcome.stopped.unknown > 0 && <p>{plural(outcome.stopped.unknown, "lead")} with no answer.</p>}
            {notTried > 0 && <p>{plural(notTried, "lead")} not tried.</p>}
            {outcome.stopped.action && (
              <Link href={outcome.stopped.action.href} className="underline">
                {outcome.stopped.action.label}
              </Link>
            )}
          </div>
        </div>
      )}
      <p className="font-medium" data-testid="text-send-sent">
        {plural(outcome.sent, noun)} sent.
      </p>
      <p data-testid="text-send-charged">
        {outcome.chargedCents > 0 ? `${usd(outcome.chargedCents / 100)} of credits charged.` : "No RangeMeridian credits charged."}
      </p>
      {outcome.skipped.length > 0 && (
        <div data-testid="list-send-skipped">
          <p className="font-medium">Skipped</p>
          <ul className="list-disc pl-5">
            {outcome.skipped.map((s) => (
              <li key={s.reason}>
                {s.count.toLocaleString("en-US")}: {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {outcome.failed > 0 && (
        <div data-testid="list-send-failed">
          <p className="font-medium">{plural(outcome.failed, noun)} failed</p>
          <ul className="max-h-40 list-disc overflow-y-auto pl-5">
            {outcome.failures.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function SendCampaignDialog({ campaign, channel, onClose }: { campaign: Campaign; channel: MessageChannel; onClose: () => void }) {
  const [chosen, setChosen] = useState<ChosenLeads>(new Map());
  const [confirming, setConfirming] = useState(false);
  const send = useSendCampaign();
  const noun = NOUN[channel];
  const leadIds = Array.from(chosen.keys());
  const outcome = send.data;
  const running = send.isPending;
  const runningTotal = send.variables?.leadIds.length ?? 0;
  const view = running ? "sending" : outcome ? "result" : confirming ? "confirm" : "pick";

  const start = (ids: number[], previous?: CampaignSendOutcome) =>
    send.mutate({ campaignId: campaign.id, channel, leadIds: ids, previous });

  return (
    // A running send is ended with Stop, not by closing the window over it.
    <Dialog open onOpenChange={(open) => !open && !running && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]" data-testid="dialog-send-campaign">
        <DialogHeader>
          <DialogTitle>
            {view === "confirm" ? `Send ${plural(chosen.size, noun)} now?` : view === "result" ? "Send result" : `Send ${noun}s`}
          </DialogTitle>
          <DialogDescription>Campaign: {campaign.name}</DialogDescription>
        </DialogHeader>

        {view === "pick" && (
          <>
            <LeadRecipientPicker channel={channel} chosen={chosen} onChange={setChosen} />
            {chosen.size > 0 && <CostLine channel={channel} count={chosen.size} />}
          </>
        )}

        {view === "confirm" && (
          <div className="space-y-3 text-sm">
            <div className="flex gap-2 rounded-card border border-acr-warn-soft p-3" data-testid="text-send-is-real">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-acr-warn" aria-hidden="true" />
              <p>
                This really sends. {plural(chosen.size, "lead")} will get this {noun} now, from your own{" "}
                {channel === "email" ? "email identity" : "number"}, and it cannot be taken back.
              </p>
            </div>
            <div className="rounded-card bg-muted/50 p-3">
              {channel === "email" && <p className="font-medium">{campaign.subject || campaign.name}</p>}
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap">{campaign.content || "This campaign has no content yet."}</p>
            </div>
            <CostLine channel={channel} count={chosen.size} />
            <p className="text-muted-foreground">
              Leads who opted out, or already got this campaign, are skipped.
              {channel === "sms" && " A text also needs written consent on the lead, and waits out quiet hours."}
            </p>
          </div>
        )}

        {view === "sending" && (
          <div className="space-y-3 text-sm" role="status" data-testid="text-send-progress">
            <p>
              {send.settled} of {plural(runningTotal, "lead")} done. Keep this window open until it finishes.
            </p>
            <Progress value={runningTotal ? (send.settled / runningTotal) * 100 : 0} aria-label="Send progress" />
          </div>
        )}

        {view === "result" && outcome && <Result channel={channel} outcome={outcome} />}

        <DialogFooter>
          {view === "pick" && (
            <>
              <Button variant="outline" onClick={onClose}>
                {Verbs.CANCEL}
              </Button>
              <Button disabled={chosen.size === 0} onClick={() => setConfirming(true)} data-testid="button-review-send">
                Review
              </Button>
            </>
          )}
          {view === "confirm" && (
            <>
              <Button variant="outline" onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button onClick={() => start(leadIds)} data-testid="button-confirm-campaign-send">
                Send {plural(chosen.size, noun)}
              </Button>
            </>
          )}
          {view === "sending" && (
            <Button variant="outline" onClick={send.stop} data-testid="button-stop-send">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Stop
            </Button>
          )}
          {view === "result" && outcome && (
            <>
              {outcome.remaining.length > 0 && (
                <Button variant="outline" onClick={() => start(outcome.remaining, outcome)} data-testid="button-send-remaining">
                  Try the remaining {outcome.remaining.length}
                </Button>
              )}
              <Button onClick={onClose} data-testid="button-close-send-result">
                Close
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
