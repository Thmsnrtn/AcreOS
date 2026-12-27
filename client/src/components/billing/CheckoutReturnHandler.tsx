/**
 * Checkout return handler — mounted on /settings, the landing page for
 * every Stripe Checkout return URL the server issues:
 *
 *   - /settings?subscription=success|cancelled  (plan checkout)
 *   - /settings?credits=success|cancelled        (credit-pack purchase)
 *
 * Before this component existed, those query params were written by the
 * server and read by nobody: a customer who just paid landed on Settings
 * with no confirmation and a stale credit balance. This handler closes
 * the loop — one toast, fresh data, then the params are stripped so a
 * refresh doesn't re-toast.
 *
 * Coming back from a plan checkout does not mean the plan is on yet: Stripe
 * tells the server separately, usually seconds later. So the first words are
 * "checkout complete", the account is re-read until it carries a paid plan,
 * and only then does it say the plan is active.
 *
 * Runs once on mount. Uses history.replaceState for cleanup (no navigation,
 * no tab reset — the user's tab state is untouched).
 */

import { useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";
import { queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useOrganization } from "@/hooks/use-organization";
import { BRAND_EMAIL } from "@shared/brand";

/** How often, and how many times, the account is re-read after a plan checkout. */
const PLAN_POLL_MS = 3_000;
const PLAN_POLL_TRIES = 20;

/** The stored plan, not `effectiveTier`: an open trial already lends Pro. */
function carriesPaidPlan(org: { subscriptionTier?: string | null; subscriptionStatus?: string | null } | undefined): boolean {
  if (!org?.subscriptionTier || org.subscriptionTier === "free") return false;
  return org.subscriptionStatus === "active" || org.subscriptionStatus === "trialing";
}

export function CheckoutReturnHandler() {
  const search = useSearch();
  const { toast } = useToast();
  const handled = useRef(false);
  const [awaitingPlan, setAwaitingPlan] = useState(false);
  const { refetch: readOrganization } = useOrganization();

  useEffect(() => {
    if (handled.current) return;
    const params = new URLSearchParams(search);
    const subscription = params.get("subscription");
    const credits = params.get("credits");
    if (!subscription && !credits) return;
    handled.current = true;

    if (subscription === "success") {
      setAwaitingPlan(true);
      toast({
        title: "Checkout complete",
        description: "We're turning your plan on. This usually takes a few seconds.",
      });
    } else if (subscription === "cancelled") {
      toast({
        title: "Checkout cancelled",
        description: "No charge was made. Your plan is unchanged — pick it up whenever you're ready.",
      });
    }

    if (credits === "success") {
      // Balance + recent transactions go stale the moment the webhook
      // grants the pack; refetch so the user sees the new balance.
      queryClient.invalidateQueries({ queryKey: ["/api/credits/balance"] });
      queryClient.invalidateQueries({ queryKey: ["/api/credits/transactions"] });
      toast({
        title: "Credits added",
        description: "Your new balance is reflected below. Credits never expire.",
      });
    } else if (credits === "cancelled") {
      toast({
        title: "Purchase cancelled",
        description: "No charge was made and your balance is unchanged.",
      });
    }

    // Strip the return params so a refresh doesn't re-toast. Keep any
    // other params (e.g. ?tab=billing) and the hash intact.
    params.delete("subscription");
    params.delete("credits");
    const rest = params.toString();
    const url =
      window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash;
    window.history.replaceState(null, "", url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  useEffect(() => {
    if (!awaitingPlan) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const look = async (triesLeft: number) => {
      const { data } = await readOrganization();
      if (stopped) return;
      if (carriesPaidPlan(data)) {
        setAwaitingPlan(false);
        // The plan card, usage limits and plan list all read from the plan.
        queryClient.invalidateQueries({ queryKey: ["/api/stripe/subscription"] });
        queryClient.invalidateQueries({ queryKey: ["/api/stripe/products"] });
        queryClient.invalidateQueries({ queryKey: ["/api/usage"] });
        toast({
          title: "Your plan is active",
          description: "Find it under Settings → Billing, and cancel anytime there — no calls, no forms.",
        });
      } else if (triesLeft > 1) {
        timer = setTimeout(() => void look(triesLeft - 1), PLAN_POLL_MS);
      } else {
        setAwaitingPlan(false);
        toast({
          title: "Your plan isn't on yet",
          description: `Checkout went through, but your account hasn't caught up. Look again in a few minutes. If it still hasn't changed, write to ${BRAND_EMAIL.support} and we'll put it right.`,
        });
      }
    };
    void look(PLAN_POLL_TRIES);

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [awaitingPlan, readOrganization, toast]);

  return null;
}
