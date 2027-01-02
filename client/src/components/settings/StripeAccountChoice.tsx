/**
 * What Settings → Billing shows while no Stripe account is connected. A lender
 * who had one before is offered it back first (founder decision 2026-12-30):
 * their past payments and borrowers' autopay authorizations are on it.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link2, Loader2 } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";

interface AutopayWithAccount {
  on: number;
  dueNow: number;
  staysOff: number;
}

interface FormerAccount {
  id: number;
  name: string | null;
  last4: string;
  state: "available" | "gone" | "connected_elsewhere" | "unknown";
  needsInformation: boolean;
  autopay: AutopayWithAccount;
}

export interface StripeReconnected {
  last4: string;
  autopay: AutopayWithAccount;
  needsInformation: boolean;
  onboardingUrl: string | null;
}

export const FORMER_STRIPE_ACCOUNTS_KEY = ["/api/stripe/connect/former"];

const notes = (n: number) => (n === 1 ? "1 note" : `${n} notes`);
const borrower = (n: number) => (n === 1 ? "the borrower" : "each borrower");

/** What autopay does with the account connected, before (`will`) and after it is. */
function autopaySentences({ on, dueNow, staysOff }: AutopayWithAccount, will: boolean): string[] {
  const said: string[] = [];
  if (on > 0) {
    said.push(`Autopay ${will ? "starts again" : "is on again"} for ${notes(on)}, with the authorization ${borrower(on)} already gave.`);
  } else if (staysOff === 0) {
    said.push(`No borrower is on autopay, so nothing ${will ? "will be" : "is"} taken automatically.`);
  }
  if (dueNow > 0) {
    said.push(
      `A payment is already due on ${notes(dueNow)} and can be taken within the hour. If a borrower paid you another way, record it here ${will ? "before you reconnect" : "now"}.`,
    );
  }
  if (staysOff > 0) {
    said.push(`Autopay ${will ? "stays" : "is still"} off for ${notes(staysOff)} until ${borrower(staysOff)} authorizes it again.`);
  }
  return said;
}

export function StripeReconnectedNotice({ last4, autopay, needsInformation }: StripeReconnected) {
  return (
    <div className="p-4 rounded-md border space-y-1" role="status" data-testid="notice-stripe-reconnected">
      <p className="font-medium">Your Stripe account ending in {last4} is connected again</p>
      {autopaySentences(autopay, false).map((s) => (
        <p key={s} className="text-sm text-muted-foreground">{s}</p>
      ))}
      <p className="text-sm text-muted-foreground">Payment links that were turned off stay off. Make a new one when you need it.</p>
      {needsInformation && (
        <p className="text-sm text-muted-foreground">Stripe still needs some information. Choose &ldquo;Complete onboarding&rdquo; below.</p>
      )}
    </div>
  );
}

export function StripeAccountChoice({
  onConnect,
  isConnecting,
  onReconnected,
}: {
  /** `different`: they were offered the account they had, and want another. */
  onConnect: (different: boolean) => void;
  isConnecting: boolean;
  onReconnected: (result: StripeReconnected) => void;
}) {
  const { toast } = useToast();
  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ accounts: FormerAccount[] }>({
    queryKey: FORMER_STRIPE_ACCOUNTS_KEY,
    retry: 1,
  });

  const reconnect = useMutation({
    mutationFn: async (formerAccount: number) => {
      const res = await apiRequest("POST", "/api/stripe/connect/reconnect", { formerAccount }, { idempotent: true });
      return (await res.json()) as StripeReconnected;
    },
    onSuccess: (result) => {
      onReconnected(result);
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/connect/status"] });
      queryClient.invalidateQueries({ queryKey: FORMER_STRIPE_ACCOUNTS_KEY });
      if (result.onboardingUrl) window.location.href = result.onboardingUrl;
    },
    onError: (err: Error) => {
      queryClient.invalidateQueries({ queryKey: ["/api/stripe/connect/status"] });
      queryClient.invalidateQueries({ queryKey: FORMER_STRIPE_ACCOUNTS_KEY });
      toast({
        title: "Couldn't reconnect Stripe",
        description: err.message || "Check your connection and try again.",
        variant: "destructive",
      });
    },
  });

  if (isLoading) return <Skeleton className="h-11 w-56" announceText="Checking for a Stripe account you had before" />;
  if (isError) {
    return (
      <QueryErrorState
        error={error}
        onRetry={() => refetch()}
        isRetrying={isRefetching}
        compact
        title="Couldn't check for a Stripe account you had before"
        testId="error-former-stripe-accounts"
      />
    );
  }

  const accounts = data?.accounts ?? [];
  const busy = isConnecting || reconnect.isPending;
  const icon = (spinning: boolean) =>
    spinning ? <Loader2 className="w-4 h-4 mr-2 shrink-0 animate-spin" aria-hidden="true" /> : <Link2 className="w-4 h-4 mr-2 shrink-0" aria-hidden="true" />;
  const buttonClass = "min-h-11 pointer-fine:sm:min-h-9 h-auto max-w-full whitespace-normal text-left";

  if (accounts.length === 0) {
    return (
      <Button onClick={() => onConnect(false)} disabled={busy} className={buttonClass} data-testid="button-connect-stripe">
        {icon(isConnecting)}
        Connect Stripe account
      </Button>
    );
  }

  const canReconnect = accounts.some((a) => a.state === "available" || a.state === "unknown");
  return (
    <div className="w-full space-y-6">
      <ul className="space-y-6">
        {accounts.map((account) => {
          const label = `${account.name ?? "your Stripe account"} (ending in ${account.last4})`;
          if (account.state === "gone" || account.state === "connected_elsewhere") {
            return (
              <li key={account.id} className="text-sm text-muted-foreground" data-testid={`former-stripe-${account.id}`}>
                {account.state === "gone"
                  ? `Stripe says the account you had before (ending in ${account.last4}) no longer exists, or no longer lets RangeMeridian use it. Connect a different one.`
                  : `The account you had before (ending in ${account.last4}) is connected to another organization on RangeMeridian, so it can't be connected here too.`}
              </li>
            );
          }
          return (
            <li key={account.id} className="space-y-2" data-testid={`former-stripe-${account.id}`}>
              <Button
                onClick={() => reconnect.mutate(account.id)}
                disabled={busy}
                className={buttonClass}
                data-testid={`button-reconnect-stripe-${account.id}`}
              >
                {icon(reconnect.isPending && reconnect.variables === account.id)}
                Reconnect {label}
              </Button>
              <div className="text-sm text-muted-foreground space-y-1">
                {account.state === "unknown" && <p>We couldn&rsquo;t reach Stripe to check this account. You can still try.</p>}
                {autopaySentences(account.autopay, true).map((s) => (
                  <p key={s}>{s}</p>
                ))}
                {account.needsInformation && <p>Stripe needs some more information. Its page opens next.</p>}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="space-y-2">
        <Button
          variant={canReconnect ? "outline" : "default"}
          onClick={() => onConnect(true)}
          disabled={busy}
          className={buttonClass}
          data-testid="button-connect-different-stripe"
        >
          {icon(isConnecting)}
          Connect a different Stripe account
        </Button>
        <p className="text-sm text-muted-foreground">
          Past payments stay in the account you had before, and any borrower on autopay has to authorize it again.
        </p>
      </div>
    </div>
  );
}
