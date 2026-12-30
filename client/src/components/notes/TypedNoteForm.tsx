/**
 * One bought note, typed in. For an investor holding a single note and no file.
 *
 * The form is the import's own field catalogue, and what is typed goes through
 * the same check and the same commit as a one-row file (`typed: true`), so a
 * typed note cannot be stored on easier terms than an imported one. Nothing is
 * written until the check passes: each problem shows under its own field.
 */
import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ServicingArrangementChoice } from "@/components/notes/ServicingArrangementChoice";
import { NoteScopeChoice, type NoteScopeDraft } from "@/components/notes/NoteScopeChoice";
import { apiRequest } from "@/lib/queryClient";
import { todayForInput } from "@/lib/calendar-date";
import { NOTE_STATUSES, noteStatusLabel } from "@shared/notes/acquiredNoteStatus";
import type { ServicingArrangement } from "@shared/notes/servicingArrangement";
import type { NoteTapeFieldDef, NoteTapeFieldKey } from "@shared/notes/noteTapeFields";

type Values = Partial<Record<NoteTapeFieldKey, string>>;
interface Checked { validation: { rejected: Array<{ errors: Array<{ field: NoteTapeFieldKey | "row"; message: string }> }> } }

const DOCUMENT_OPTIONS = [
  { value: "present", label: "In the file" },
  { value: "missing", label: "Missing" },
  { value: "exception", label: "Has a problem" },
];
const STATUS_OPTIONS = NOTE_STATUSES.map((s) => ({ value: s, label: noteStatusLabel(s) }));

const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The typed values as the one-row file the import reads. Only what was asked for or answered is a column. */
export function typedNoteFile(fields: readonly NoteTapeFieldDef[], values: Values) {
  const columns = fields.filter((f) => f.required || (values[f.key] ?? "").trim() !== "");
  return {
    csv: `${columns.map((f) => cell(f.label)).join(",")}\n${columns.map((f) => cell(values[f.key] ?? "")).join(",")}`,
    mapping: Object.fromEntries(columns.map((f, i) => [f.key, i])) as Partial<Record<NoteTapeFieldKey, number>>,
    fileName: "Typed in",
    typed: true,
  };
}

export function TypedNoteForm<T>({ fields, onCommitted }: { fields: readonly NoteTapeFieldDef[]; onCommitted: (result: T) => void }) {
  const [values, setValues] = useState<Values>({});
  const [asOf, setAsOf] = useState(() => todayForInput());
  const [servicing, setServicing] = useState<ServicingArrangement | null>(null);
  const [scope, setScope] = useState<NoteScopeDraft>({ isConsumerPurpose: null, collateralIsDwelling: null });
  const [problems, setProblems] = useState<Partial<Record<NoteTapeFieldKey | "row", string>>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // After the problems are on the page: a field in the closed optional part is open by then.
  useEffect(() => {
    const first = fields.find((f) => problems[f.key]);
    if (first) document.getElementById(`typed-note-${first.key}`)?.focus();
  }, [problems, fields]);

  const undeclared = servicing === null || scope.isConsumerPurpose === null || scope.collateralIsDwelling === null;
  const hasException = fields.some((f) => f.kind === "document" && values[f.key] === "exception");
  const asked = fields.filter((f) => f.required || (hasException && f.key === "docExceptionNote"));
  const optional = fields.filter((f) => !asked.includes(f));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || undeclared) return;
    setBusy(true);
    setFailed(null);
    try {
      const file = typedNoteFile(fields, values);
      const checked = (await (await apiRequest("POST", "/api/note-tape/preview", file)).json()) as Checked;
      const errors = checked.validation.rejected.flatMap((r) => r.errors);
      setProblems(Object.fromEntries(errors.map((x) => [x.field, x.message])));
      if (errors.length > 0) return;
      const res = await apiRequest("POST", "/api/note-tape/commit", {
        ...file,
        asOf: asOf || null,
        servicingArrangement: servicing,
        isConsumerPurpose: scope.isConsumerPurpose,
        collateralIsDwelling: scope.collateralIsDwelling,
      });
      onCommitted((await res.json()) as T);
    } catch (err) {
      setFailed(err instanceof Error ? err.message : "The note was not added.");
    } finally {
      setBusy(false);
    }
  }

  const row = (f: NoteTapeFieldDef) => {
    const id = `typed-note-${f.key}`;
    const options = f.kind === "document" ? DOCUMENT_OPTIONS : f.kind === "status" ? STATUS_OPTIONS : null;
    const set = (v: string) => setValues((cur) => ({ ...cur, [f.key]: v }));
    const problem = problems[f.key];
    const shared = { "aria-invalid": Boolean(problem), "aria-describedby": `${id}-hint` };
    return (
      <div key={f.key} className="space-y-1">
        <Label htmlFor={id}>
          {f.label}
          {f.required && <span className="text-destructive" aria-label="required"> *</span>}
        </Label>
        {options ? (
          <Select value={values[f.key] ?? ""} onValueChange={set} name={f.key}>
            <SelectTrigger id={id} {...shared}><SelectValue placeholder="Choose" /></SelectTrigger>
            <SelectContent>
              {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : (
          <Input
            id={id}
            {...shared}
            type={f.kind === "date" ? "date" : "text"}
            inputMode={f.kind === "money" || f.kind === "rate" ? "decimal" : f.kind === "int" || f.kind === "day" ? "numeric" : undefined}
            value={values[f.key] ?? ""}
            onChange={(e) => set(e.target.value)}
          />
        )}
        <p id={`${id}-hint`} className={problem ? "text-xs text-destructive" : "text-xs text-muted-foreground"} data-testid={problem ? `${id}-problem` : undefined}>
          {problem ?? (f.kind === "date" || options ? "" : f.fix)}
        </p>
      </div>
    );
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-5" data-testid="typed-note-form" noValidate>
      <div className="grid gap-3 sm:grid-cols-2">
        {asked.map(row)}
        <div className="space-y-1">
          <Label htmlFor="typed-note-asof">Balance and status as of</Label>
          <Input id="typed-note-asof" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </div>
      </div>
      <details open={optional.some((f) => problems[f.key]) || undefined}>
        <summary className="cursor-pointer rounded-sm text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Balloon, next payment, collateral and more (optional)
        </summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">{optional.map(row)}</div>
      </details>

      <ServicingArrangementChoice idPrefix="typed-note-servicing" legend="Who services this note? (required)" value={servicing} onChange={setServicing} disabled={busy} />
      <NoteScopeChoice idPrefix="typed-note-scope" value={scope} onChange={setScope} disabled={busy} />

      {failed && (
        <Alert variant="destructive" role="alert">
          <AlertTriangle className="h-4 w-4" aria-hidden="true" />
          <AlertTitle>The note was not added</AlertTitle>
          <AlertDescription>{failed}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy || undeclared} data-testid="typed-note-submit">
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
          Add note
        </Button>
        <p className="text-sm text-muted-foreground" role="status">
          {undeclared
            ? "Say who services this note and answer both questions about the loan to add it."
            : Object.keys(problems).length > 0 ? "Nothing was saved. Fix the fields marked above." : ""}
        </p>
      </div>
    </form>
  );
}
