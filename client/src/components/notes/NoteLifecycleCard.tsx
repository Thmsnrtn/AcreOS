/**
 * Bought-note page: the paid-through date, and the end of the note.
 *
 * Open note: correct the paid-through date (or give a missing first payment
 * date), or mark the note sold. Ended note: what the history says about how it
 * ended, and the way back. Foreclosed and written off come from closing the
 * loss-mit case, so this card points there and does not offer them itself.
 *
 * The status is never picked here: the server works it out from the date.
 */
import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { formatCents } from "@shared/finance/cents";
import { isEndedNoteStatus, noteStatusLabel, type NoteEnding } from "@shared/notes/acquiredNoteStatus";
import { parseHundredths, refreshNoteReads } from "./noteLifecycleForm";

export const CORRECT_PAID_THROUGH = "Correct paid-through date";

interface Props {
  note: {
    id: string;
    status: string;
    currentBalanceCents: number;
    paidThroughDate: string | null;
    /** Null = none on record, so one can be given. */
    firstPaymentDate: string | null;
    ending: NoteEnding | null;
  };
}

type Which = "paid-through" | "sold" | "reopen";

export function NoteLifecycleCard({ note }: Props) {
  const [open, setOpen] = useState<Which | null>(null);
  const close = () => setOpen(null);
  const ended = isEndedNoteStatus(note.status);

  return (
    <Card className="mb-6" data-testid="note-lifecycle-card">
      <div className="p-5 space-y-3">
        <div className="flex items-center gap-2">
          <CalendarClock className="w-4 h-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">{ended ? "This note has ended" : "Paid-through date and ending"}</h2>
        </div>
        {ended ? (
          <EndingSummary status={note.status} balanceCents={note.currentBalanceCents} ending={note.ending} />
        ) : (
          <p className="text-sm">
            Paid through {note.paidThroughDate ? formatDate(note.paidThroughDate) : "a date that is not on file"}. If the note was foreclosed or
            written off, close its loss-mit case with that outcome.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {ended ? (
            <Button size="sm" variant="outline" onClick={() => setOpen("reopen")} data-testid="button-reopen-note">
              Reopen note
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" onClick={() => setOpen("paid-through")} data-testid="button-correct-paid-through">
                {CORRECT_PAID_THROUGH}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setOpen("sold")} data-testid="button-mark-sold">
                Mark sold
              </Button>
            </>
          )}
        </div>
      </div>
      {open === "paid-through" && <PaidThroughDialog note={note} onClose={close} />}
      {open === "sold" && <MarkSoldDialog noteId={note.id} onClose={close} />}
      {open === "reopen" && <ReopenDialog noteId={note.id} onClose={close} />}
    </Card>
  );
}

const CASE_OUTCOME_SAID: Record<string, string> = {
  closed_foreclosed: "Foreclosure completed",
  closed_dil: "Deed-in-lieu accepted",
  closed_charged_off: "Charged off",
  closed_short_sale: "Short sale closed, the rest written off",
};

function EndingSummary({ status, balanceCents, ending }: { status: string; balanceCents: number; ending: NoteEnding | null }) {
  return (
    <div className="text-sm space-y-1" data-testid="note-ending">
      <p>
        <span className="font-medium">{noteStatusLabel(status)}</span>
        {ending?.caseOutcome ? `. ${CASE_OUTCOME_SAID[ending.caseOutcome] ?? ""}` : ""}
        {ending?.recordedAt ? `, recorded ${formatDate(ending.recordedAt)}` : ""}.
      </p>
      {status === "sold" && (
        <p>
          Sale date: {ending?.saleDate ? formatDate(ending.saleDate) : "not recorded"}. Sale price:{" "}
          {ending && ending.salePriceCents !== null ? formatCents(ending.salePriceCents) : "not recorded"}.
        </p>
      )}
      {ending?.reason && <p className="whitespace-pre-wrap">{ending.reason}</p>}
      <p className="text-muted-foreground">
        {balanceCents > 0 ? `The ${formatCents(balanceCents)} balance is kept as history. It is not counted as money coming in. ` : ""}
        The note no longer ages and gets no statements or reminders.
      </p>
    </div>
  );
}

/** One dialog shape for the three writes: fields, the server's refusal in words, one action. */
function NoteDialog({
  title,
  description,
  path,
  body,
  ready,
  action,
  done,
  onClose,
  onRefused,
  children,
}: {
  title: string;
  description: string;
  path: string;
  body: Record<string, unknown>;
  ready: boolean;
  action: string;
  done: string;
  onClose: () => void;
  onRefused?: (e: unknown) => void;
  children: ReactNode;
}) {
  const { toast } = useToast();
  // allow-no-invalidation: refreshNoteReads refreshes every note read
  const save = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", path, body);
      return res.json() as Promise<{ note: { status: string } }>;
    },
    onSuccess: ({ note }) => {
      toast({ title: done, description: `This note is now ${noteStatusLabel(note.status).toLowerCase()}.` });
      refreshNoteReads();
      onClose();
    },
    onError: (e: unknown) => onRefused?.(e),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          {children}
          {save.isError && (
            <p role="alert" className="text-sm text-destructive" data-testid="note-lifecycle-refused">
              {refusalMessage(save.error)}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>
            {Verbs.CANCEL}
          </Button>
          <Button onClick={() => save.mutate()} disabled={!ready || save.isPending} data-testid="button-save-note-lifecycle">
            {save.isPending ? "Saving…" : action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DateField({ id, label, value, onChange, help }: { id: string; label: string; value: string; onChange: (v: string) => void; help?: string }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="date" value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={help ? `${id}-help` : undefined} />
      {help && (
        <p id={`${id}-help`} className="text-xs text-muted-foreground">
          {help}
        </p>
      )}
    </div>
  );
}

function ReasonField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} maxLength={2000} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function PaidThroughDialog({ note, onClose }: { note: Props["note"]; onClose: () => void }) {
  const [paidThrough, setPaidThrough] = useState(note.paidThroughDate ?? "");
  const [firstPayment, setFirstPayment] = useState("");
  const [reason, setReason] = useState("");
  const changed = (paidThrough !== "" && paidThrough !== note.paidThroughDate) || firstPayment !== "";
  return (
    <NoteDialog
      title={CORRECT_PAID_THROUGH}
      description="The next due date, days late and status are worked out again from what you enter. The old date stays in the note's history."
      path={`/api/notes/${note.id}/paid-through`}
      body={{ paidThroughDate: paidThrough || undefined, firstPaymentDate: firstPayment || undefined, reason: reason.trim() }}
      ready={changed && reason.trim() !== ""}
      action={Verbs.SAVE}
      done="Paid-through date corrected"
      onClose={onClose}
    >
      <DateField id="note-paid-through" label="Paid through" value={paidThrough} onChange={setPaidThrough} help="The last due date that has been paid in full." />
      {!note.firstPaymentDate && (
        <DateField
          id="note-first-payment"
          label="First payment date (optional)"
          value={firstPayment}
          onChange={setFirstPayment}
          help="Not on file for this note. Enter it if you have it on the note itself."
        />
      )}
      <ReasonField id="note-paid-through-reason" label="Why it is changing" value={reason} onChange={setReason} />
    </NoteDialog>
  );
}

interface AssignmentRow {
  status: string;
  saleDate: string | null;
  salePriceCents: number | null;
}

function MarkSoldDialog({ noteId, onClose }: { noteId: string; onClose: () => void }) {
  // The sale paperwork may already hold the date and price (same read as the assignments card).
  const paperwork = useQuery<{ assignments: AssignmentRow[] }>({
    queryKey: ["/api/notes", noteId, "assignments"],
    queryFn: async () => (await apiRequest("GET", `/api/notes/${noteId}/assignments`)).json(),
  });
  const latest = paperwork.data?.assignments.find((a) => a.status !== "voided");
  const [typedDate, setTypedDate] = useState<string | null>(null);
  const [typedPrice, setTypedPrice] = useState<string | null>(null);
  const [details, setDetails] = useState("");
  const saleDate = typedDate ?? latest?.saleDate ?? "";
  const price = typedPrice ?? (latest?.salePriceCents ? (latest.salePriceCents / 100).toFixed(2) : "");
  const cents = price.trim() === "" ? null : parseHundredths(price);
  const priceIsWrong = price.trim() !== "" && !cents;
  return (
    <NoteDialog
      title="Mark sold"
      description="Records the sale in the note's history and ends the note here. You can reopen it if this was a mistake."
      path={`/api/notes/${noteId}/mark-sold`}
      body={{ saleDate, salePriceCents: cents, reason: details.trim() || undefined }}
      ready={saleDate !== "" && !priceIsWrong}
      action="Mark sold"
      done="Note marked sold"
      onClose={onClose}
    >
      {paperwork.isError && (
        <p role="alert" className="text-xs text-muted-foreground">
          We couldn't check this note's assignment paperwork, so nothing is filled in for you.
        </p>
      )}
      {latest && <p className="text-xs text-muted-foreground">Filled in from the assignment paperwork on this note. Check it before saving.</p>}
      <DateField id="note-sale-date" label="Sale date" value={saleDate} onChange={setTypedDate} />
      <div className="space-y-1.5">
        <Label htmlFor="note-sale-price">Sale price (optional)</Label>
        <Input id="note-sale-price" inputMode="decimal" value={price} onChange={(e) => setTypedPrice(e.target.value)} aria-invalid={priceIsWrong} aria-describedby="note-sale-price-help" />
        <p id="note-sale-price-help" className={`text-xs ${priceIsWrong ? "text-destructive" : "text-muted-foreground"}`}>
          {priceIsWrong ? "Enter the price in dollars, such as 41,500 or 41500.00." : "Leave it blank if you don't know it. It will show as not recorded."}
        </p>
      </div>
      <ReasonField id="note-sale-details" label="Anything to remember about the sale (optional)" value={details} onChange={setDetails} />
    </NoteDialog>
  );
}

function ReopenDialog({ noteId, onClose }: { noteId: string; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [paidThrough, setPaidThrough] = useState("");
  // Asked for only when the server says the note's own dates can't answer it.
  const [askPaidThrough, setAskPaidThrough] = useState(false);
  return (
    <NoteDialog
      title="Reopen note"
      description="Puts the note back on its schedule. Whether it is performing, late or in default is worked out from the date it is paid through."
      path={`/api/notes/${noteId}/reopen`}
      body={{ reason: reason.trim(), paidThroughDate: paidThrough || undefined }}
      ready={reason.trim() !== "" && (!askPaidThrough || paidThrough !== "")}
      action="Reopen note"
      done="Note reopened"
      onClose={onClose}
      onRefused={(e) => {
        const details = e instanceof ApiError ? e.body?.details : null;
        if (typeof details === "object" && details !== null && "needs" in details && details.needs === "paidThroughDate") setAskPaidThrough(true);
      }}
    >
      <ReasonField id="note-reopen-reason" label="Why it is reopening" value={reason} onChange={setReason} />
      {askPaidThrough && <DateField id="note-reopen-paid-through" label="Paid through" value={paidThrough} onChange={setPaidThrough} help="The last due date that has been paid in full." />}
    </NoteDialog>
  );
}
