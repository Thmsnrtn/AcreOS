/** Who owes a note and what being late costs them: the same three fields on the Carry screen and in the note drawer. */
import type { ReactNode } from "react";
import { LeadCombobox } from "@/components/record-pickers";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readLateFeeTerms, type NoteBorrowerTerms } from "@/lib/note-borrower-terms";

/** A labelled text field with its hint or its error under it. */
export function TermField({ id, label, value, onChange, hint, error, ...input }: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  error?: string;
  type?: string;
  inputMode?: "decimal" | "numeric";
  required?: boolean;
  "data-testid"?: string;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!!error}
        aria-describedby={error || hint ? `${id}-help` : undefined}
        {...input}
      />
      {(error || hint) && (
        <p id={`${id}-help`} className={error ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{error ?? hint}</p>
      )}
    </div>
  );
}

export function NoteBorrowerFields({ idPrefix, borrowerLabel, borrowerHint, value, onChange }: {
  idPrefix: string;
  borrowerLabel: string;
  borrowerHint?: string;
  value: NoteBorrowerTerms;
  onChange: (value: NoteBorrowerTerms) => void;
}) {
  const { errors } = readLateFeeTerms(value);
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-borrower`}>{borrowerLabel}</Label>
        <LeadCombobox
          id={`${idPrefix}-borrower`}
          value={value.borrowerId}
          onChange={(borrowerId) => onChange({ ...value, borrowerId })}
          onClear={() => onChange({ ...value, borrowerId: null })}
          aria-label={`Choose the ${borrowerLabel.toLowerCase()}`}
          placeholder={`Choose the ${borrowerLabel.toLowerCase()}…`}
          aria-describedby={borrowerHint ? `${idPrefix}-borrower-help` : undefined}
          data-testid={`select-${idPrefix}-borrower`}
        />
        {borrowerHint && <p id={`${idPrefix}-borrower-help`} className="text-xs text-muted-foreground">{borrowerHint}</p>}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TermField
          id={`${idPrefix}-late-fee`}
          label="Late fee ($)"
          inputMode="decimal"
          value={value.lateFee}
          onChange={(lateFee) => onChange({ ...value, lateFee })}
          error={errors.lateFee}
          hint="Leave blank if the note has no late-fee clause. RangeMeridian charges this amount as entered once the grace period passes. It does not check your state's limit on late fees."
          data-testid={`input-${idPrefix}-late-fee`}
        />
        <TermField
          id={`${idPrefix}-grace-days`}
          label="Grace period (days)"
          inputMode="numeric"
          value={value.gracePeriodDays}
          onChange={(gracePeriodDays) => onChange({ ...value, gracePeriodDays })}
          error={errors.gracePeriodDays}
          hint="Days after the due date before a late fee applies. Left blank, no late fee is charged."
          data-testid={`input-${idPrefix}-grace-days`}
        />
      </div>
    </div>
  );
}
