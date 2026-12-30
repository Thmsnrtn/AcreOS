/**
 * The note drawer's control for who owes the note and what being late costs.
 * Without it a note carried from a sale could never be given a borrower, so
 * reminders, the borrower portal and Form 1098 all refused it. The server
 * decides whether a borrower may be changed and says why when it refuses.
 */
import { useState } from "react";
import type { Note } from "@shared/schema";
import { NoteBorrowerFields } from "@/components/finance/NoteBorrowerFields";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useUpdateNote } from "@/hooks/use-notes";
import { usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { readLateFeeTerms, type NoteBorrowerTerms } from "@/lib/note-borrower-terms";

type NoteTerms = Pick<Note, "id" | "borrowerId" | "lateFee" | "gracePeriodDays">;

const typed = (note: NoteTerms): NoteBorrowerTerms => ({
  borrowerId: note.borrowerId,
  lateFee: Number(note.lateFee) > 0 ? String(note.lateFee) : "",
  gracePeriodDays: note.gracePeriodDays === null ? "" : String(note.gracePeriodDays),
});

export function NoteBorrowerSettings({ note, canEdit }: { note: NoteTerms; canEdit: boolean }) {
  const [draft, setDraft] = useState<NoteBorrowerTerms | null>(null);
  const update = useUpdateNote();
  const { toast } = useToast();
  const hasFee = Number(note.lateFee) > 0;

  const save = () => {
    if (!draft) return;
    const terms = readLateFeeTerms(draft);
    if (terms.errors.lateFee || terms.errors.gracePeriodDays) return;
    // Only what was changed is sent: the server leaves the rest as it is.
    const changes = {
      ...(draft.borrowerId !== note.borrowerId && { borrowerId: draft.borrowerId }),
      ...(terms.lateFee !== Number(note.lateFee ?? 0) && { lateFee: terms.lateFee.toFixed(2) }),
      ...(terms.gracePeriodDays !== note.gracePeriodDays && { gracePeriodDays: terms.gracePeriodDays }),
    };
    if (Object.keys(changes).length === 0) return setDraft(null);
    update.mutate({ id: note.id, ...changes }, {
      onSuccess: () => {
        setDraft(null);
        toast({ title: "Note updated" });
      },
    });
  };

  return (
    <div className="mt-4 space-y-3 border-t pt-3 text-sm">
      <dl className="grid grid-cols-2 gap-2">
        <div>
          <dt className="inline text-muted-foreground">Late fee:</dt>
          <dd className="ml-2 inline tabular-nums">{hasFee ? usd(note.lateFee) : "None"}</dd>
        </div>
        <div>
          <dt className="inline text-muted-foreground">Grace period:</dt>
          <dd className="ml-2 inline tabular-nums">
            {note.gracePeriodDays === null ? (hasFee ? "None stated, so no late fee is charged" : "None stated") : `${note.gracePeriodDays} days`}
          </dd>
        </div>
      </dl>
      {canEdit && !draft && (
        <Button variant="outline" size="sm" className="min-h-[44px]" onClick={() => { update.reset(); setDraft(typed(note)); }} data-testid="button-edit-note-borrower">
          {note.borrowerId === null ? "Set borrower and late fee" : "Change borrower or late fee"}
        </Button>
      )}
      {canEdit && draft && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <NoteBorrowerFields idPrefix="note" borrowerLabel="Borrower" value={draft} onChange={setDraft} />
          {update.isError && <p role="alert" className="text-sm text-destructive" data-testid="text-note-borrower-refused">{update.error.message}</p>}
          <div className="flex gap-2">
            <Button type="submit" size="sm" className="min-h-[44px]" disabled={update.isPending} data-testid="button-save-note-borrower">
              {update.isPending ? "Saving…" : Verbs.SAVE}
            </Button>
            <Button type="button" variant="outline" size="sm" className="min-h-[44px]" onClick={() => setDraft(null)} disabled={update.isPending}>
              {Verbs.CANCEL}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
