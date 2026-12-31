/**
 * Who has the job on a maintenance ticket: pick, change or clear them, and
 * reach them from your own phone or mail program. Picking somebody only
 * records it. RangeMeridian contacts nobody.
 */
import { useMutation } from "@tanstack/react-query";
import { Mail, MessageSquare, Phone } from "lucide-react";
import { Link } from "wouter";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { contractorLinks, type RepairJob } from "@/lib/contractor-message";
import { getErrorMessage } from "@/lib/error-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";

export interface TicketContractorInfo {
  id: string;
  name: string;
  businessName: string | null;
  phone: string | null;
  email: string | null;
}

const NOBODY = "nobody";
const nameOf = (c: TicketContractorInfo) => c.businessName || c.name;

export function TicketContractor({ ticket, contractors }: {
  ticket: RepairJob & {
    id: string;
    status: string;
    assignedContractorId: string | null;
    assignedContractor?: TicketContractorInfo | null;
  };
  /** Absent until the list has loaded. */
  contractors?: TicketContractorInfo[];
}) {
  const { toast } = useToast();
  const has = ticket.assignedContractor ?? null;
  const finished = ticket.status === "completed" || ticket.status === "cancelled";
  // Assigned to somebody since taken off the contractor list.
  const gone = ticket.assignedContractorId !== null && !has;

  const give = useMutation({
    mutationFn: (contractor: TicketContractorInfo | null) =>
      apiRequest("POST", `/api/maintenance-tickets/${ticket.id}/dispatch`, { contractorId: contractor?.id ?? null }),
    onSuccess: (_res, contractor) => {
      toast(contractor
        ? { title: `${nameOf(contractor)} has this job`, description: "RangeMeridian did not contact them. Call, text or email them yourself." }
        : { title: "Nobody has this job now", description: "If you already asked somebody, let them know yourself." });
    },
    onError: (error) => {
      toast({ title: "Couldn't change who has this job", description: getErrorMessage(error), variant: "destructive" });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/maintenance-tickets"] }),
  });

  if (finished) {
    return <span data-testid={`text-ticket-contractor-${ticket.id}`}>{has ? nameOf(has) : gone ? "No longer on your list" : "—"}</span>;
  }

  if (!has && !gone && contractors?.length === 0) {
    return <Link href="/contractors" className="text-xs underline underline-offset-2">Add a contractor first</Link>;
  }
  const listed = contractors ?? [];
  const choices = has && !listed.some((c) => c.id === has.id) ? [has, ...listed] : listed;
  const links = has && contractorLinks(has, ticket);
  return (
    <div className="space-y-1">
      <Select
        value={has?.id ?? ""}
        disabled={give.isPending}
        onValueChange={(id) => {
          // Radix reports "" when the value is reset from outside; that is not a choice.
          const contractor = choices.find((c) => c.id === id);
          if (contractor || id === NOBODY) give.mutate(contractor ?? null);
        }}
      >
        <SelectTrigger className="h-8 w-[180px] text-xs" aria-label={`Who has the job: ${ticket.title}`} data-testid={`select-ticket-contractor-${ticket.id}`}>
          <SelectValue placeholder={gone ? "No longer on your list" : "Nobody yet"} />
        </SelectTrigger>
        <SelectContent>
          {(has || gone) && <SelectItem value={NOBODY}>Nobody (clear)</SelectItem>}
          {choices.map((c) => <SelectItem key={c.id} value={c.id}>{nameOf(c)}</SelectItem>)}
        </SelectContent>
      </Select>
      {has && links && (links.call || links.email ? (
        <div className="flex gap-1">
          {links.call && (
            <Button asChild size="sm" variant="ghost" className="h-8 px-2 text-xs">
              <a href={links.call} aria-label={`Call ${nameOf(has)} at ${has.phone}`}><Phone className="w-3 h-3 mr-1" aria-hidden="true" />Call</a>
            </Button>
          )}
          {links.text && (
            <Button asChild size="sm" variant="ghost" className="h-8 px-2 text-xs">
              <a href={links.text} aria-label={`Text ${nameOf(has)} from your phone`}><MessageSquare className="w-3 h-3 mr-1" aria-hidden="true" />Text</a>
            </Button>
          )}
          {links.email && (
            <Button asChild size="sm" variant="ghost" className="h-8 px-2 text-xs">
              <a href={links.email} aria-label={`Email ${nameOf(has)} from your mail program`}><Mail className="w-3 h-3 mr-1" aria-hidden="true" />Email</a>
            </Button>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No phone or email saved. <Link href="/contractors" className="underline underline-offset-2">Add one</Link>
        </p>
      ))}
    </div>
  );
}
