/**
 * Acquired-note page: the note's Reg Z scope facts (the operator's
 * declarations). PATCH /api/notes/:id — the general note edit, whose
 * provenance loop records each change beside the note's other edits.
 * AcreOS prepares periodic statements only for a note that is both
 * consumer-purpose and dwelling-secured (and serviced by the org), so
 * until both read "yes" here the statement predicate skips this note.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Verbs } from "@/lib/labels";
import { NoteScopeChoice, type NoteScopeDraft } from "@/components/notes/NoteScopeChoice";
import { NOTE_SCOPE_EFFECT, type NoteScopeDeclaration } from "@shared/notes/noteScope";

const yesNo = (v: boolean) => (v ? "yes" : "no");

export function NoteScopeCard({ noteId, current }: { noteId: string; current: NoteScopeDeclaration }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<NoteScopeDraft>(current);

  const save = useMutation({
    mutationFn: async (next: NoteScopeDeclaration) => {
      const res = await apiRequest("PATCH", `/api/notes/${noteId}`, { isConsumerPurpose: next.isConsumerPurpose, collateralIsDwelling: next.collateralIsDwelling });
      return res.json() as Promise<{ note: NoteScopeDeclaration }>;
    },
    onSuccess: () => {
      toast({ title: "Saved", description: "This note's statement scope is updated." });
      void queryClient.invalidateQueries({ queryKey: ["/api/notes", noteId] });
      setEditing(false);
    },
    onError: (e: unknown) => {
      toast({ title: "Couldn't save", description: e instanceof Error ? e.message : "Try again.", variant: "destructive" });
    },
  });

  return (
    <Card className="p-4 space-y-3" data-testid="note-scope-card">
      {!editing ? (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Statement scope — about this loan</h3>
            <p className="text-sm" data-testid="note-scope-current">
              Consumer purpose: {yesNo(current.isConsumerPurpose)} · Dwelling collateral: {yesNo(current.collateralIsDwelling)}
            </p>
            <p className="text-xs text-muted-foreground">{NOTE_SCOPE_EFFECT}</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => { setDraft(current); setEditing(true); }} data-testid="note-scope-edit">
            Change
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <NoteScopeChoice idPrefix="note-scope" value={draft} onChange={setDraft} disabled={save.isPending} />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={draft.isConsumerPurpose === null || draft.collateralIsDwelling === null || save.isPending}
              onClick={() => { if (draft.isConsumerPurpose !== null && draft.collateralIsDwelling !== null) save.mutate({ isConsumerPurpose: draft.isConsumerPurpose, collateralIsDwelling: draft.collateralIsDwelling }); }}
              data-testid="note-scope-save"
            >
              {Verbs.SAVE}
            </Button>
            <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => setEditing(false)}>
              {Verbs.CANCEL}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
