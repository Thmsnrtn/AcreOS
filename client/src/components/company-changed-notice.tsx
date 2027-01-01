import { useSyncExternalStore } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { dismissPageCompanyRefusal, pageCompanyRefused, watchPageCompany } from "@/lib/page-company";

/**
 * Said once, whichever screen the change came from: the company was switched in
 * another tab, so this page's change was not saved.
 */
export function CompanyChangedNotice() {
  const open = useSyncExternalStore(watchPageCompany, pageCompanyRefused);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) dismissPageCompanyRefusal();
      }}
      title="This page was showing another company"
      description="Your change was not saved. Copy anything you typed, then reload to carry on in the company you have open now."
      confirmLabel="Reload"
      cancelLabel="Not now"
      variant="default"
      onConfirm={() => window.location.reload()}
    />
  );
}
