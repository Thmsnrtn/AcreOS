/**
 * The way from a lead or an opportunity to the offer-approval queue
 * (founder ruling 2026-12-21: the page is linked from the lead and
 * opportunity detail views, never from the nav).
 *
 * It shows only when THIS record has offers waiting for approval, and says
 * how many. The count comes from the same admin-gated route family as the
 * queue, so a member who could not open the queue gets a 403 here and sees
 * no link. Any other failure also renders nothing: this is a pointer, not
 * the record, and the record above it still loads on its own.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { ClipboardCheck } from "lucide-react";

export const OFFER_APPROVALS_PENDING_FOR = "/api/team-readiness/offer-approvals/pending-for";

export function OfferApprovalsLink(props: { leadId: number } | { propertyId: number }) {
  const param = "leadId" in props ? `leadId=${props.leadId}` : `propertyId=${props.propertyId}`;
  const { data } = useQuery<{ pending: number }>({
    queryKey: [OFFER_APPROVALS_PENDING_FOR, param],
    queryFn: async () => {
      const res = await apiRequest("GET", `${OFFER_APPROVALS_PENDING_FOR}?${param}`);
      return res.json();
    },
    retry: false,
    // A decision on the queue changes this count; coming back to the record
    // must not show the number from before the decision.
    refetchOnMount: "always",
  });
  const pending = Number(data?.pending ?? 0);
  if (!(pending > 0)) return null;
  return (
    <div className="mb-4">
      <Button asChild variant="outline" size="sm" className="min-h-11">
        <Link href="/team/offer-approvals" data-testid="link-offer-approvals">
          <ClipboardCheck className="w-4 h-4 mr-2" aria-hidden="true" />
          {pending === 1 ? "1 offer awaiting approval" : `${pending} offers awaiting approval`} — review
        </Link>
      </Button>
    </div>
  );
}
