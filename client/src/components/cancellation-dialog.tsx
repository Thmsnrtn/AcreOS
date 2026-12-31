import { useId, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatDate, usd } from "@/lib/format";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, TrendingDown, Globe } from "lucide-react";
import {
  tierForSubscriptionTier,
  tierPriceCents,
  TIER_PRICES_CENTS,
  type Tier,
} from "@shared/billing/tier-pricing";

const CANCEL_REASONS = [
  { value: "too_expensive", label: "Too expensive for my needs" },
  { value: "not_using", label: "I'm not using it enough" },
  { value: "missing_features", label: "Missing features I need" },
  { value: "switching_competitor", label: "Switching to another tool" },
  { value: "other", label: "Other reason" },
] as const;

/**
 * Vesper §3 — given the customer's current tier, return the next-cheapest
 * paid tier we should suggest as a downgrade. Returns null when there's
 * nowhere lower to go (Starter customers can only cancel).
 *
 * The currentTier value comes from organizations.subscription_tier which
 * may use canonical starter/pro/scale labels OR the legacy
 * solo/operator/empire labels. tierForSubscriptionTier folds both sets
 * onto the canonical keys.
 */
function suggestedDowngradeTier(currentTier: string): Tier | null {
  const canonical = tierForSubscriptionTier(currentTier);
  if (canonical === "scale") return "pro";
  if (canonical === "pro") return "starter";
  // starter → no lower paid tier
  return null;
}

/** What the server says cancelling would do (GET /api/subscription/cancellation-context). */
interface CancellationEnding {
  when: "now" | "period_end" | "unknown";
  unpaidCents: number | null;
}

interface CancelResult {
  portalUrl?: string;
  cancelled?: boolean;
  endsAt?: string | null;
  /** The customer was behind on payment, so the plan has already ended. */
  endedNow?: boolean;
  writtenOffCents?: number | null;
  paidAtTheLastMoment?: boolean;
}

/** " $49.00", or nothing when the amount isn't known. */
const amount = (cents: number | null | undefined) => (cents ? ` ${usd(cents / 100)}` : "");

/** What happens on "Confirm cancellation". Until the server has said, both cases are spelled out. */
export function cancellationConsequence(ending: CancellationEnding | undefined): string {
  if (ending?.when === "now") {
    return (
      `Your plan ends today, because your last payment didn't go through. Your unpaid${amount(ending.unpaidCents)} bill is written off and you won't be charged for it. ` +
      "You move to the Free plan. Your data stays, and you can subscribe again at any time."
    );
  }
  if (ending?.when === "period_end") {
    return (
      "Your subscription will remain active until the end of your current billing period. " +
      (ending.unpaidCents ? `Your unpaid${amount(ending.unpaidCents)} bill is still due. ` : "") +
      "Your data will be preserved, and you can re-subscribe at any time."
    );
  }
  return (
    "If your last payment went through, you keep your plan until the end of the period you paid for. " +
    "If it didn't, your plan ends today and the unpaid bill is written off, so you won't be charged for it. " +
    "Either way your data stays, and you can subscribe again at any time."
  );
}

/** What did happen, said after the server's answer. */
export function cancellationOutcome(result: CancelResult): string {
  if (result.endedNow) {
    if (result.paidAtTheLastMoment) {
      return "You're on the Free plan and your data is still here. Your card was charged just as the plan ended. We've been told, and nothing more will be charged.";
    }
    return `You're on the Free plan and your data is still here. Your unpaid${amount(result.writtenOffCents)} bill won't be charged.`;
  }
  return result.endsAt
    ? `It won't renew. You keep full access until ${formatDate(result.endsAt)}.`
    : "It won't renew. You keep full access until the end of the period you paid for.";
}

interface CancellationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentTier: string;
  /**
   * Vesper §3 — invoked when the user clicks "Downgrade instead". The
   * parent surface should open the plan picker preselected to the
   * suggested tier. When omitted, the button is hidden (no-downgrade
   * surfaces shouldn't show the affordance).
   */
  onDowngrade?: (suggestedTier: Tier) => void;
}

export function CancellationDialog({ open, onOpenChange, currentTier, onDowngrade }: CancellationDialogProps) {
  const [step, setStep] = useState<"reason" | "confirm">("reason");
  const [reason, setReason] = useState<string>("");
  const [feedback, setFeedback] = useState("");
  const reasonGroupId = useId();
  const feedbackId = useId();
  const { toast } = useToast();

  const contextQuery = useQuery({
    queryKey: ["/api/subscription/cancellation-context"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/subscription/cancellation-context");
      return res.json();
    },
    enabled: open,
    // What cancelling does depends on the last payment, so it is read each time.
    staleTime: 0,
  });

  // allow-no-invalidation: redirects to the Stripe portal (window.location.href) — cache resets on return
  const cancelMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/subscription/cancel", {
        reason: reason || undefined,
        feedback: feedback || undefined,
      }, { idempotent: true });
      return res.json() as Promise<CancelResult>;
    },
    onSuccess: (data) => {
      if (data.cancelled) {
        toast({
          title: "Subscription cancelled",
          description: cancellationOutcome(data),
        });
        // The plan has already changed: read it again everywhere it shows.
        if (data.endedNow) void queryClient.invalidateQueries({ queryKey: ["/api/organization"] });
        handleClose();
        return;
      }
      if (data.portalUrl) {
        window.location.href = data.portalUrl;
      }
    },
    onError: (err: any) => {
      toast({
        title: "Couldn't cancel subscription",
        description: `${err?.message ?? "Network error"} — your reason and feedback are preserved. Try again or contact support.`,
        variant: "destructive",
      });
    },
  });

  const handleClose = () => {
    setStep("reason");
    setReason("");
    setFeedback("");
    onOpenChange(false);
  };

  // Network-loss reframe — the org's OWN aggregate standing in the data
  // network, surfaced by /api/subscription/cancellation-context. `contributing`
  // is false when the org has never contributed (no standing to lose → neutral
  // copy). This is the org's own percentile/county standing only; it never
  // exposes other orgs' raw data.
  const network: {
    propertiesContributed: number;
    countiesReached: number;
    dealsCompleted: number;
    percentileRank: number | null;
    contributing: boolean;
  } | null = contextQuery.data?.dataNetwork ?? null;

  // Vesper §3 — compute the suggested downgrade target and savings line.
  const suggestion = suggestedDowngradeTier(currentTier);
  const currentCanonical = tierForSubscriptionTier(currentTier);
  const monthlySavingsCents =
    suggestion && currentCanonical
      ? tierPriceCents(currentCanonical, "monthly") -
        tierPriceCents(suggestion, "monthly")
      : 0;
  const monthlySavingsDollars = Math.max(0, Math.round(monthlySavingsCents / 100));
  const suggestionDisplayName = suggestion ? TIER_PRICES_CENTS[suggestion].displayName : null;

  const handleDowngrade = () => {
    if (!suggestion || !onDowngrade) {
      handleClose();
      return;
    }
    onDowngrade(suggestion);
    handleClose();
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg">
        {step === "reason" ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-acr-warn" aria-hidden="true" />
                Cancel your subscription?
              </DialogTitle>
              <DialogDescription>
                We're sorry to see you go. Your feedback helps us improve.
              </DialogDescription>
            </DialogHeader>

            {contextQuery.data?.usage && (
              <section aria-labelledby="cancel-usage-heading" className="rounded-card border bg-muted/50 p-4 text-sm">
                <p id="cancel-usage-heading" className="font-medium mb-1 m-0">Your usage this month:</p>
                <ul aria-labelledby="cancel-usage-heading" className="space-y-1 text-muted-foreground list-none p-0 m-0">
                  {Object.entries(contextQuery.data.usage).map(([key, val]: [string, any]) => {
                    if (val?.used == null) return null;
                    const niceKey = key.replace(/([A-Z])/g, " $1");
                    return (
                      <li key={key} className="flex justify-between" aria-label={`${niceKey}: ${val.used} of ${val.limit} used`}>
                        <span className="capitalize" aria-hidden="true">{niceKey}</span>
                        <span className="tabular-nums" aria-hidden="true">{val.used} / {val.limit}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <div className="space-y-3">
              <Label id={reasonGroupId} className="text-sm font-medium">Why are you cancelling?</Label>
              <RadioGroup value={reason} onValueChange={setReason} aria-labelledby={reasonGroupId}>
                {CANCEL_REASONS.map((r) => (
                  <div key={r.value} className="flex items-center space-x-2">
                    <RadioGroupItem value={r.value} id={r.value} />
                    <Label htmlFor={r.value} className="font-normal cursor-pointer">{r.label}</Label>
                  </div>
                ))}
              </RadioGroup>

              <Label htmlFor={feedbackId} className="sr-only">Additional feedback</Label>
              <Textarea
                id={feedbackId}
                placeholder="Any additional feedback? (optional)"
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                rows={3}
                autoCapitalize="sentences"
              />
            </div>

            {network && (
              network.contributing ? (
                <section
                  aria-labelledby="cancel-network-heading"
                  className="rounded-card border border-acr-warn/40 bg-acr-warn/5 p-3 text-sm"
                  data-testid="cancellation-network-loss"
                >
                  <p id="cancel-network-heading" className="flex items-center gap-2 font-medium text-foreground m-0">
                    <Globe className="h-4 w-4 text-acr-warn" aria-hidden="true" />
                    You'd be going blind on the market
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {network.percentileRank != null && network.percentileRank >= 50 ? (
                      <>
                        You're a{" "}
                        <span className="font-medium text-foreground">top {Math.max(1, 100 - (network.percentileRank ?? 0))}%</span>{" "}
                        contributor —{" "}
                      </>
                    ) : (
                      <>You've contributed{" "}</>
                    )}
                    <span className="font-medium text-foreground">
                      {network.propertiesContributed.toLocaleString()}{" "}
                      {network.propertiesContributed === 1 ? "property" : "properties"}
                    </span>{" "}
                    across{" "}
                    <span className="font-medium text-foreground">
                      {network.countiesReached} {network.countiesReached === 1 ? "county" : "counties"}
                    </span>
                    . Cancel and the county-level pricing and Land Credit Score benchmarks you rely on go dark — you keep your own records, but lose your standing in the market intelligence you helped build.
                  </p>
                </section>
              ) : (
                <p
                  className="rounded-card border bg-muted/50 p-3 text-sm text-muted-foreground"
                  data-testid="cancellation-network-neutral"
                >
                  You haven't contributed to RangeMeridian Market Intelligence yet, so cancelling won't change your standing in the network.
                </p>
              )
            )}

            {suggestion && suggestionDisplayName && monthlySavingsDollars > 0 && (
              <p
                className="rounded-card border bg-acr-pos/5 p-3 text-sm text-muted-foreground"
                aria-live="polite"
                data-testid="downgrade-savings-pitch"
              >
                Switch to <span className="font-medium text-foreground">{suggestionDisplayName}</span> instead — you'd save <span className="tabular-nums text-foreground">${monthlySavingsDollars}/mo</span>. Your data stays.
              </p>
            )}

            <DialogFooter className="flex-col sm:flex-row gap-2">
              {suggestion && suggestionDisplayName && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleDowngrade}
                  className="flex items-center gap-1"
                  aria-label={`Downgrade to ${suggestionDisplayName} instead of cancelling`}
                  data-testid="cancel-downgrade-instead"
                >
                  <TrendingDown className="h-4 w-4" aria-hidden="true" />
                  Downgrade to {suggestionDisplayName} instead
                </Button>
              )}
              <Button
                type="button"
                variant="destructive"
                onClick={() => setStep("confirm")}
              >
                {reason ? "Continue to cancel" : "Skip and cancel"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Confirm cancellation</DialogTitle>
              <DialogDescription>
                {cancellationConsequence(contextQuery.isFetching ? undefined : contextQuery.data?.ending)}
              </DialogDescription>
            </DialogHeader>

            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => setStep("reason")}>
                Go back
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={cancelMutation.isPending}
                aria-busy={cancelMutation.isPending}
                aria-label={cancelMutation.isPending ? "Processing cancellation" : "Confirm cancellation"}
                onClick={() => cancelMutation.mutate()}
              >
                {cancelMutation.isPending ? "Processing…" : "Confirm cancellation"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
