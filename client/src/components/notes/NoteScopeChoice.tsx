/**
 * An acquired note's Reg Z scope facts — the operator's own declarations.
 *
 * Two Yes/No questions for both places they are asked: the tape-import
 * commit step (where they are REQUIRED and start unanswered — a pre-checked
 * answer would be the silent default under another name) and the
 * acquired-note page (where they start at the note's recorded values). The
 * explanation says what the answers turn on and that they are the
 * operator's declarations, never AcreOS's findings.
 */
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { NOTE_SCOPE_EFFECT, NOTE_SCOPE_QUESTIONS, type NoteScopeDeclaration } from "@shared/notes/noteScope";

export type NoteScopeDraft = { [K in keyof NoteScopeDeclaration]: boolean | null };

export function NoteScopeChoice({
  idPrefix,
  value,
  onChange,
  disabled,
}: {
  idPrefix: string;
  /** null per question = not answered yet (import step). */
  value: NoteScopeDraft;
  onChange: (next: NoteScopeDraft) => void;
  disabled?: boolean;
}) {
  const descId = `${idPrefix}-effect`;
  return (
    <fieldset className="space-y-3" data-testid={`${idPrefix}-choice`}>
      <legend className="text-sm font-semibold">About these loans (required)</legend>
      <p id={descId} className="text-sm text-muted-foreground">{NOTE_SCOPE_EFFECT}</p>
      {NOTE_SCOPE_QUESTIONS.map((q) => {
        const current = value[q.key];
        return (
          <fieldset key={q.key} className="space-y-1.5" data-testid={`${idPrefix}-${q.key}`}>
            <legend className="text-sm font-medium">{q.legend}</legend>
            <p className="text-xs text-muted-foreground">{q.detail}</p>
            <RadioGroup
              value={current === null ? "" : current ? "yes" : "no"}
              onValueChange={(v) => onChange({ ...value, [q.key]: v === "yes" })}
              aria-describedby={descId}
              aria-label={q.legend}
              disabled={disabled}
            >
              {[
                { v: "yes", label: q.yesLabel },
                { v: "no", label: q.noLabel },
              ].map((o) => {
                const id = `${idPrefix}-${q.key}-${o.v}`;
                return (
                  <div key={o.v} className="flex items-center gap-2">
                    <RadioGroupItem id={id} value={o.v} />
                    <Label htmlFor={id} className="text-sm font-normal">{o.label}</Label>
                  </div>
                );
              })}
            </RadioGroup>
          </fieldset>
        );
      })}
    </fieldset>
  );
}
