/** A note's latest monthly statements: what each asked for, and whether it was emailed to the borrower. */
import { useQuery } from "@tanstack/react-query";
import { QueryErrorState } from "@/components/query-error-state";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCalendarMonth } from "@/lib/calendar-date";
import { formatDate } from "@/lib/format";
import { longDate } from "@shared/dates/calendar";
import { formatCents } from "@shared/finance/cents";
import type { PeriodicStatementDeliveryStatus } from "@shared/schema/reg-z";

interface StatementRow {
  id: string;
  cycleStart: string;
  dueDate: string;
  amountDueCents: number;
  deliveryStatus: PeriodicStatementDeliveryStatus;
  emailedAt: string | null;
}

const NOT_EMAILED: Record<Exclude<PeriodicStatementDeliveryStatus, "sent" | "delivered">, string> = {
  pending: "Not emailed yet",
  failed: "Not emailed: sending it failed",
  bounced: "Not emailed: the borrower's email address didn't accept it",
  suppressed: "Not emailed: no email address on file for the borrower",
  blocked_no_org_identity: "Not emailed: your business has no email connected",
  outcome_unknown: "May not have arrived: sending it couldn't be confirmed",
};

const isEmailed = (s: StatementRow) => s.deliveryStatus === "sent" || s.deliveryStatus === "delivered";

const howItWent = (s: StatementRow) =>
  isEmailed(s)
    ? `Emailed${s.emailedAt ? ` ${formatDate(s.emailedAt)}` : ""}`
    : NOT_EMAILED[s.deliveryStatus as keyof typeof NOT_EMAILED];

export function NoteStatements({ noteId }: { noteId: number | string }) {
  const { data, isError, error, refetch, isFetching } = useQuery<{ statements: StatementRow[] }>({
    queryKey: [`/api/notes/${noteId}/statements`],
  });

  return (
    <Card className="p-5" data-testid="note-statements">
      <h2 className="mb-3 text-sm font-semibold">Monthly statements</h2>
      {isError ? (
        <QueryErrorState error={error} onRetry={() => void refetch()} isRetrying={isFetching} title="The statements could not be loaded" />
      ) : !data ? (
        <Skeleton className="h-16 w-full" announceText="Loading statements" />
      ) : data.statements.length === 0 ? (
        <p className="text-sm text-muted-foreground">No monthly statement has been made for this note.</p>
      ) : (
        <ul className="divide-y">
          {data.statements.map((s) => (
            <li key={s.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-sm">
              <div>
                <p className="font-medium">{formatCalendarMonth(s.cycleStart)}</p>
                <p className={isEmailed(s) || s.deliveryStatus === "pending" ? "text-muted-foreground" : "text-destructive"}>{howItWent(s)}</p>
              </div>
              <p className="text-muted-foreground">
                <span className="tabular-nums">{formatCents(s.amountDueCents)}</span> due {longDate(s.dueDate)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
