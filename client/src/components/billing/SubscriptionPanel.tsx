/**
 * The subscription the customer has at Stripe: whether the last payment
 * failed, the period, the end date once cancelled, and the ways to act on it.
 * Rendered on Settings → Account and Settings → Billing (where the
 * payment-failed email sends them).
 */
import { Button } from "@/components/ui/button";
import { AlertTriangle, CreditCard, ExternalLink, Loader2, XCircle } from "lucide-react";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import type { StripeSubscription } from "@/hooks/use-organization";

const PAYMENT_PROBLEM: Record<string, string> = {
  past_due: "Your last payment failed.",
  unpaid: "Your last payment failed.",
  incomplete: "Your first payment hasn't gone through.",
};

export interface SubscriptionPanelProps {
  subscription: StripeSubscription;
  /** Opens the Stripe billing portal. */
  onManage: () => void;
  managePending: boolean;
  onCancel: () => void;
}

export function SubscriptionPanel({ subscription, onManage, managePending, onCancel }: SubscriptionPanelProps) {
  const { period, status, ends_at: endsAt } = subscription;
  const problem = PAYMENT_PROBLEM[status];
  const ending = subscription.cancel_at_period_end || endsAt != null;
  const manageIcon = managePending ? (
    <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
  ) : (
    <CreditCard className="w-4 h-4 mr-2" aria-hidden="true" />
  );

  return (
    <div className="flex flex-col gap-2 pt-2" data-testid="subscription-panel">
      {problem && (
        <div
          role="alert"
          className="flex items-start gap-3 p-4 rounded-md bg-acr-neg/5 border border-acr-neg/50"
          data-testid="alert-payment-failed"
        >
          <AlertTriangle className="w-5 h-5 text-acr-neg mt-0.5 flex-shrink-0" aria-hidden="true" />
          <div className="space-y-2">
            <p className="font-medium">{problem}</p>
            <p className="text-sm text-muted-foreground">
              Update your payment method to keep your plan.
            </p>
            <Button
              className="min-h-11 pointer-fine:sm:min-h-9"
              onClick={onManage}
              disabled={managePending}
              data-testid="button-update-payment-method"
            >
              {manageIcon}
              Update payment method
            </Button>
          </div>
        </div>
      )}
      <span className="text-sm text-muted-foreground">Current period</span>
      <span className="text-sm tabular-nums" data-testid="text-subscription-period">
        {period ? (
          <>{formatDate(period.start * 1000)} &ndash; {formatDate(period.end * 1000)}</>
        ) : (
          "Not available"
        )}
      </span>
      {ending && (
        <p className="text-sm font-medium" role="status" data-testid="text-subscription-ends">
          {endsAt != null
            ? `Cancelled. Your subscription ends on ${formatDate(endsAt * 1000)} and won't renew.`
            : "Cancelled. Your subscription won't renew."}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          variant="outline"
          className="min-h-11 pointer-fine:sm:min-h-9"
          onClick={onManage}
          disabled={managePending}
          data-testid="button-manage-subscription"
        >
          {manageIcon}
          Manage subscription
          <ExternalLink className="w-3 h-3 ml-2" aria-hidden="true" />
        </Button>
        {!ending && (
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 pointer-fine:sm:min-h-9 text-muted-foreground hover:text-destructive active:text-destructive"
            onClick={onCancel}
            aria-label="Cancel subscription"
            data-testid="button-cancel-subscription"
          >
            <XCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {Verbs.CANCEL}
          </Button>
        )}
      </div>
    </div>
  );
}
