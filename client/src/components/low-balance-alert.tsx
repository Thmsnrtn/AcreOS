import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CreditPurchaseModal } from "@/components/credit-purchase-modal";
import { creditAmountText } from "@shared/billing/credit-packs";

const LOW_BALANCE_THRESHOLD = 200; // $2.00 in cents
const DISMISS_KEY = "lowBalanceAlertDismissed";
const DISMISS_DURATION = 24 * 60 * 60 * 1000; // 24 hours in milliseconds

interface Organization {
  isFounder?: boolean;
}

export function LowBalanceAlert() {
  const [purchaseModalOpen, setPurchaseModalOpen] = useState(false);
  const [isDismissed, setIsDismissed] = useState(true); // Start hidden, check localStorage

  useEffect(() => {
    const dismissedAt = localStorage.getItem(DISMISS_KEY);
    if (dismissedAt) {
      const dismissedTime = parseInt(dismissedAt, 10);
      // Show again after 24 hours
      if (Date.now() - dismissedTime < DISMISS_DURATION) {
        setIsDismissed(true);
        return;
      }
    }
    setIsDismissed(false);
  }, []);

  const handleDismiss = () => {
    localStorage.setItem(DISMISS_KEY, Date.now().toString());
    setIsDismissed(true);
  };

  const { data: balanceData } = useQuery<{ balance: number }>({
    queryKey: ["/api/credits/balance"],
  });

  const { data: organization } = useQuery<Organization>({
    queryKey: ["/api/organization"],
  });

  const balance = balanceData?.balance ?? 0;
  // r4 Wyatt: a brand-new org that has never topped up shows "Low credit
  // balance: $0.00" on first page load, which reads as a failure rather
  // than "you haven't bought credits yet." Suppress the alert when
  // balance is exactly 0 — the paid-feature gates elsewhere already
  // prompt for credits on first use. Show the alert only when balance
  // is positive but below threshold (i.e., credits have been used down).
  const isLowBalance = balance > 0 && balance < LOW_BALANCE_THRESHOLD;
  const isFounder = organization?.isFounder ?? false;

  // Never show low balance warning for founders - they have unlimited credits
  if (isFounder || !isLowBalance || isDismissed) {
    return null;
  }

  return (
    <>
      <div 
        className="flex items-center justify-between gap-4 px-4 py-3 bg-acr-warn-soft dark:bg-acr-warn-soft/50 border-b border-acr-warn-soft dark:border-acr-warn-soft"
        data-testid="alert-low-balance"
      >
        <div className="flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-acr-warn dark:text-acr-warn flex-shrink-0" />
          <p className="text-sm text-acr-warn dark:text-acr-warn">
            <span className="font-medium">Low credit balance:</span>{" "}
            {creditAmountText(balance).credits} ({creditAmountText(balance).usage} of usage) remaining. Add credits to
            continue using AI features, emails, and SMS.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Button
            size="sm"
            onClick={() => setPurchaseModalOpen(true)}
            data-testid="button-add-credits"
          >
            <Plus className="w-4 h-4 mr-1" />
            Add Credits
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={handleDismiss}
            className="text-acr-warn dark:text-acr-warn"
            aria-label="Dismiss"
            data-testid="button-dismiss-low-balance"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>
      </div>

      <CreditPurchaseModal
        open={purchaseModalOpen}
        onOpenChange={setPurchaseModalOpen}
      />
    </>
  );
}
