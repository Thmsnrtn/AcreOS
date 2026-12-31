/**
 * What a document still needs before it can be made: the boxes for the fields
 * nobody has filled in, and the state-rule notice an assignment can raise. The
 * Documents page shows both for one document and for a package.
 */
import { AlertTriangle } from "lucide-react";
import type { DocumentPackage } from "@shared/schema";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface MissingField {
  field: string;
  label: string;
  type?: string;
  fixAt?: string;
}

export interface StateRule {
  kind: "blocked" | "warn";
  message: string;
  recommendation?: string;
  citation?: string;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);

function missingFrom(value: unknown): MissingField[] {
  return Array.isArray(value) ? value.filter((m): m is MissingField => !!text(m?.field) && !!text(m?.label)) : [];
}

function stateRuleFrom(body: Record<string, unknown> | null | undefined): StateRule | null {
  if (body?.error !== "wholesaler_compliance_blocked" && body?.error !== "wholesaler_compliance_warn") return null;
  return {
    kind: body.error === "wholesaler_compliance_blocked" ? "blocked" : "warn",
    message: text(body.message) ?? "This state restricts contract assignments.",
    recommendation: text(body.recommendation),
    citation: text(body.citation),
  };
}

/** Why a document was refused, when the answer is something the person can act on here. */
export function whatItNeeds(error: unknown): { missing: MissingField[]; stateRule: StateRule | null } {
  const body = (error as { body?: Record<string, unknown> | null } | null)?.body;
  const details = body?.details as { missing?: unknown } | null | undefined;
  return { missing: missingFrom(details?.missing), stateRule: stateRuleFrom(body) };
}

export interface PackageItem {
  documentId?: number;
  templateId: number;
  order: number;
  status: string;
  name?: string;
  reason?: string;
  missing?: MissingField[];
  stateRule: StateRule | null;
}

/** A package's documents. One that could not be made last time says why. */
export function packageItems(pkg: Pick<DocumentPackage, "documents"> | null | undefined): PackageItem[] {
  return ((pkg?.documents ?? []) as (Omit<PackageItem, "stateRule"> & { compliance?: Record<string, unknown> })[]).map((d) => ({
    ...d,
    reason: text(d.reason),
    missing: missingFrom(d.missing),
    stateRule: stateRuleFrom(d.compliance),
  }));
}

/** Each missing field once, however many of the package's documents ask for it. */
export function packageMissing(items: readonly PackageItem[]): MissingField[] {
  return [...new Map(items.flatMap((i) => i.missing ?? []).map((m) => [m.field, m])).values()];
}

/** What a package's documents add up to, for the message after making them. */
export function packageOutcome(pkg: Pick<DocumentPackage, "documents"> | null | undefined): { made: number; of: number } {
  const items = packageItems(pkg);
  return { made: items.filter((i) => i.documentId).length, of: items.length };
}

export function MissingFieldBoxes({
  missing,
  values,
  onChange,
  idPrefix,
}: {
  missing: readonly MissingField[];
  values: Record<string, string>;
  onChange: (field: string, value: string) => void;
  idPrefix: string;
}) {
  if (missing.length === 0) return null;
  return (
    <div role="alert" className="space-y-3 rounded-md border border-acr-warn/50 bg-acr-warn/10 p-3" data-testid={`${idPrefix}-missing`}>
      <p className="text-sm font-medium">Still needed</p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {missing.map((m) => (
          <div key={m.field} className="space-y-1">
            <Label htmlFor={`${idPrefix}-${m.field}`} className="text-xs">{m.label}</Label>
            <Input
              id={`${idPrefix}-${m.field}`}
              type={m.type === "date" ? "date" : "text"}
              inputMode={m.type === "currency" ? "decimal" : undefined}
              value={values[m.field] ?? ""}
              onChange={(e) => onChange(m.field, e.target.value)}
              data-testid={`${idPrefix}-${m.field}`}
            />
            {m.fixAt && <p className="text-xs text-muted-foreground">Or fill it in for good at {m.fixAt}.</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function StateRuleNotice({ rule, testId }: { rule: StateRule; testId: string }) {
  const blocked = rule.kind === "blocked";
  return (
    <div
      role="alert"
      className={`flex items-start gap-2 rounded-md border p-3 text-sm ${blocked ? "border-destructive/50 bg-destructive/10" : "border-acr-warn/50 bg-acr-warn/10"}`}
      data-testid={testId}
    >
      <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${blocked ? "text-destructive" : "text-acr-warn"}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{blocked ? "Assignment contracts are blocked in this state" : "This state restricts assignments"}</p>
        <p className="text-muted-foreground">{rule.message}</p>
        {rule.recommendation && <p className="text-muted-foreground">{rule.recommendation}</p>}
        {rule.citation && <p className="text-xs text-muted-foreground">{rule.citation}</p>}
      </div>
    </div>
  );
}
