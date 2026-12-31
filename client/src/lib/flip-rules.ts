/**
 * The flip analyzer's rule form: what each field holds, and what saving sends.
 *
 * Three things a rule field can say, and they are not the same thing:
 *   - a number        → the operator's rule;
 *   - blank           → "use the default" (sent as null when a rule was saved);
 *   - something else  → unreadable, so it is marked and nothing is saved.
 * Only fields the operator changed are sent, so a default they never touched
 * is not stored, and later badged, as their own rule.
 */
import { parseDollarsInput } from "@/lib/dollars-input";

export interface FlipRuleValues {
  maoRulePct: number;
  rehabContingencyPct: number;
  sellingCostPct: number;
  purchaseClosingPct: number;
  holdMonths: number;
  monthlyHoldingCostCents: number;
  targetProfitPct: number;
}

export type FlipRuleKey = keyof FlipRuleValues;
export type FlipRuleForm = Record<FlipRuleKey, string>;

export interface FlipRuleField {
  key: FlipRuleKey;
  label: string;
  hint: string;
  kind: "percent" | "months" | "money";
  /** The range the server accepts (flipDefaultsPatchSchema). Dollars for money. */
  min: number;
  max: number;
}

export const RULE_FIELDS: readonly FlipRuleField[] = [
  { key: "maoRulePct", label: "MAO rule (% of ARV)", hint: "70 is the classic 70% rule.", kind: "percent", min: 1, max: 100 },
  { key: "rehabContingencyPct", label: "Rehab contingency (%)", hint: "Added on top of your rehab estimate.", kind: "percent", min: 0, max: 100 },
  { key: "sellingCostPct", label: "Selling cost (% of ARV)", hint: "Agent, closing, concessions on the resale.", kind: "percent", min: 0, max: 50 },
  { key: "purchaseClosingPct", label: "Acquisition closing (% of price)", hint: "What it costs you to buy.", kind: "percent", min: 0, max: 50 },
  { key: "holdMonths", label: "Hold (months)", hint: "Close to resale.", kind: "months", min: 1, max: 60 },
  { key: "monthlyHoldingCostCents", label: "Monthly holding cost ($)", hint: "Taxes, insurance, utilities, interest. Left unset, carry is EXCLUDED from net profit rather than guessed.", kind: "money", min: 0, max: 100_000 },
  { key: "targetProfitPct", label: "Target profit (% of ARV)", hint: "The minimum net you will accept.", kind: "percent", min: 0, max: 100 },
];

/** What the form shows for these rules. A holding cost of 0 means nobody set one. */
export function ruleFormFrom(values: FlipRuleValues): FlipRuleForm {
  const form = {} as FlipRuleForm;
  for (const { key, kind } of RULE_FIELDS) {
    const v = values[key];
    form[key] = kind !== "money" ? String(v) : v > 0 ? (v / 100).toFixed(2) : "";
  }
  return form;
}

/** The value typed, `null` for a blank, `undefined` when it can't be read or is out of range. */
function readRule(field: FlipRuleField, raw: string): number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  if (field.kind === "money") {
    const typed = parseDollarsInput(text);
    return typed.kind === "amount" && typed.cents <= field.max * 100 ? typed.cents : undefined;
  }
  const shape = field.kind === "months" ? /^\d+$/ : /^(\d+(\.\d+)?|\.\d+)\s*%?$/;
  if (!shape.test(text)) return undefined;
  const n = Number(text.replace(/[%\s]/g, ""));
  return n >= field.min && n <= field.max ? n : undefined;
}

export function ruleFieldError(field: FlipRuleField): string {
  const { min, max } = field;
  if (field.kind === "money") return `Type a dollar amount up to $${max.toLocaleString("en-US")}, like 1,200.`;
  return field.kind === "months"
    ? `Type whole months, from ${min} to ${max}.`
    : `Type a percent from ${min} to ${max}.`;
}

export interface RuleSavePlan {
  /** What to send: only changed rules, `null` to go back to the default. */
  patch: Partial<Record<FlipRuleKey, number | null>>;
  invalid: FlipRuleKey[];
}

export function planRuleSave(
  form: FlipRuleForm,
  saved: { values: FlipRuleValues; sources: Record<FlipRuleKey, string> },
): RuleSavePlan {
  const plan: RuleSavePlan = { patch: {}, invalid: [] };
  const shown = ruleFormFrom(saved.values);
  for (const field of RULE_FIELDS) {
    const { key } = field;
    if (form[key].trim() === shown[key]) continue;
    const typed = readRule(field, form[key]);
    if (typed === undefined) {
      plan.invalid.push(key);
    } else if (typed === null || (field.kind === "money" && typed === 0)) {
      // Nothing to undo when the default is already in force.
      if (saved.sources[key] === "org_rule") plan.patch[key] = null;
    } else if (typed !== saved.values[key]) {
      plan.patch[key] = typed;
    }
  }
  return plan;
}
