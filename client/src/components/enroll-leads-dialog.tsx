/** Put chosen leads into a sequence: pick, confirm, result. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { LeadRecipientPicker, type ChosenLeads } from "@/components/lead-recipient-picker";
import { QueryErrorState } from "@/components/query-error-state";
import { useEnrollLeads, type EnrollOutcome } from "@/hooks/use-campaigns";
import { plural } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import type { CampaignSequence, SequenceStep } from "@shared/schema";

const CHANNEL: Record<string, string> = { email: "Email", sms: "Text", direct_mail: "Letter" };

export function EnrollLeadsDialog({ sequence, onClose }: { sequence: CampaignSequence; onClose: () => void }) {
  const [chosen, setChosen] = useState<ChosenLeads>(new Map());
  const [confirming, setConfirming] = useState(false);
  const enroll = useEnrollLeads();
  const detail = useQuery<CampaignSequence & { steps: SequenceStep[] }>({ queryKey: ["/api/sequences", sequence.id] });
  const steps = detail.data?.steps ?? [];
  const outcome = enroll.data;
  const view = enroll.isPending ? "working" : outcome ? "result" : confirming ? "confirm" : "pick";
  const start = (leadIds: number[], previous?: EnrollOutcome) => enroll.mutate({ sequenceId: sequence.id, leadIds, previous });

  let day = 0;
  const timeline = steps.map((s) => {
    day += s.delayDays;
    return { id: s.id, day, channel: s.channel };
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !enroll.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]" data-testid="dialog-enroll-leads">
        <DialogHeader>
          <DialogTitle>
            {view === "confirm" ? `Enroll ${plural(chosen.size, "lead")}?` : view === "result" ? "Enrollment result" : "Enroll leads"}
          </DialogTitle>
          <DialogDescription>Sequence: {sequence.name}</DialogDescription>
        </DialogHeader>

        {view === "pick" && <LeadRecipientPicker channel="any" chosen={chosen} onChange={setChosen} />}

        {view === "confirm" && (
          <div className="space-y-3 text-sm">
            <div className="flex gap-2 rounded-card border border-acr-warn-soft p-3" data-testid="text-enroll-is-real">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-acr-warn" aria-hidden="true" />
              <p>
                This really sends. Once enrolled, {plural(chosen.size, "lead")} will get these steps on their own, with
                nobody pressing Send.
              </p>
            </div>
            {detail.isError ? (
              <QueryErrorState error={detail.error} onRetry={() => detail.refetch()} compact />
            ) : detail.isLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : (
              <ul className="rounded-card bg-muted/50 p-3" data-testid="list-enroll-steps">
                {timeline.length === 0 && <li>This sequence has no steps yet.</li>}
                {timeline.map((t) => (
                  <li key={t.id}>
                    {t.day === 0 ? "Today" : `Day ${t.day}`}: {CHANNEL[t.channel] ?? t.channel}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-muted-foreground">
              Emails and texts go out from your own connected email and number. Letters go out on your own mail account,
              or on RangeMeridian mail paid from credits you bought. A lead who replies is paused, and one who opted out gets nothing. You can pause or
              cancel anyone in the Enrollments tab.
            </p>
          </div>
        )}

        {view === "working" && (
          <p className="text-sm" role="status">
            {enroll.settled} of {plural(enroll.variables?.leadIds.length ?? 0, "lead")} done. Keep this window open until it finishes.
          </p>
        )}

        {view === "result" && outcome && (
          <div className="space-y-3 text-sm" aria-live="polite" data-testid="enroll-result">
            {outcome.stopped && (
              <p role="alert" className="text-acr-neg" data-testid="text-enroll-stopped">
                {outcome.stopped} {plural(outcome.remaining.length, "lead")} not confirmed.
              </p>
            )}
            <p className="font-medium" data-testid="text-enrolled">
              {plural(outcome.enrolled, "lead")} enrolled.
            </p>
            {outcome.refused.length > 0 && (
              <div data-testid="list-enroll-refused">
                <p className="font-medium">Not enrolled</p>
                <ul className="max-h-40 list-disc overflow-y-auto pl-5">
                  {outcome.refused.map((r) => (
                    <li key={r.leadId}>
                      {chosen.get(r.leadId) ?? "Lead"}: {r.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {view === "pick" && (
            <>
              <Button variant="outline" onClick={onClose}>
                {Verbs.CANCEL}
              </Button>
              <Button disabled={chosen.size === 0} onClick={() => setConfirming(true)} data-testid="button-review-enroll">
                Review
              </Button>
            </>
          )}
          {view === "confirm" && (
            <>
              <Button variant="outline" onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button
                disabled={!detail.data || steps.length === 0}
                onClick={() => start(Array.from(chosen.keys()))}
                data-testid="button-confirm-enroll"
              >
                Enroll {plural(chosen.size, "lead")}
              </Button>
            </>
          )}
          {view === "working" && (
            <Button disabled>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Enrolling…
            </Button>
          )}
          {view === "result" && outcome && (
            <>
              {outcome.remaining.length > 0 && (
                <Button variant="outline" onClick={() => start(outcome.remaining, outcome)} data-testid="button-enroll-remaining">
                  Try the remaining {outcome.remaining.length}
                </Button>
              )}
              <Button onClick={onClose}>Close</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
