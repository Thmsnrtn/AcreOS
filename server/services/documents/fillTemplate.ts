/**
 * Puts a template's values in, or says which ones are missing.
 *
 * A document used to be written with whatever could be matched: a field nobody
 * filled in printed its own braces, `{{down_payment}}`, on a contract that could
 * then go out for signature. Here a document comes back whole or not at all.
 *
 * Pure: no database, no request.
 */

/** One `{{field}}` in a template or a document. The name is trimmed by the reader. */
const FIELD = /\{\{([^{}]*)\}\}/g;

/**
 * The template editor's own names for a field ("Insert Variable"), and the name
 * the deal's and property's values are kept under. Pinned against the editor's
 * menu by `documentsSayWhatTheyNeed.test.tsx`.
 */
const FIELD_ALIASES: Readonly<Record<string, string>> = {
  "property.address": "property_address",
  "property.apn": "parcel_number",
  "property.county": "county",
  "property.state": "state",
  "property.sizeacres": "property_acres",
  "property.purchaseprice": "purchase_price",
  "property.assessedvalue": "assessed_value",
  "property.legaldescription": "legal_description",
  "lead.firstname": "contact_first_name",
  "lead.lastname": "contact_last_name",
  "lead.fullname": "contact_name",
  "lead.email": "contact_email",
  "lead.phone": "contact_phone",
  "lead.address": "contact_address",
  "organization.name": "company_name",
  "organization.email": "company_email",
  "organization.phone": "company_phone",
  "organization.address": "company_address",
  "deal.title": "deal_title",
  "deal.offeramount": "offer_amount",
  "deal.earnestmoney": "earnest_money",
  "deal.closingdate": "closing_date",
  "note.principal": "principal_amount",
  "note.interestrate": "interest_rate",
  "note.termmonths": "term_months",
  "note.monthlypayment": "monthly_payment",
  "note.downpayment": "down_payment",
  "date.today": "today_short",
  "date.current": "today",
};

/** The name a template field's value is kept under, whichever of its names the template uses. */
export function storedNameOf(field: string): string {
  const key = field.trim().toLowerCase();
  return Object.hasOwn(FIELD_ALIASES, key) ? FIELD_ALIASES[key] : key;
}

export interface TemplateVariable {
  name: string;
  description?: string | null;
  type?: string | null;
  required?: boolean | null;
  defaultValue?: string | null;
}

export interface MissingField {
  field: string;
  label: string;
  type: string;
  /** Where in the app the value is kept, when it is kept somewhere. */
  fixAt?: string;
}

export type FilledTemplate =
  | { ok: true; content: string }
  | { ok: false; missing: MissingField[] };

/** Every field named in this text, once each, in the order they appear. */
export function fieldsIn(content: string): string[] {
  const names = new Set<string>();
  for (const match of content.matchAll(FIELD)) names.add(match[1].trim());
  return [...names];
}

/** A value worth printing, or null. An empty box is a box nobody filled in. */
function printable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

const sentence = (name: string): string => {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * `values` is what the deal and property say with what the person typed over the
 * top. `hints` says where a missing one is kept.
 */
export function fillTemplate(
  template: { content?: string | null; variables?: readonly TemplateVariable[] | null },
  values: Readonly<Record<string, unknown>>,
  hints: Readonly<Record<string, { label?: string; fixAt: string }>> = {},
): FilledTemplate {
  const content = template.content ?? "";
  const known = new Map<string, string>();
  for (const [name, value] of Object.entries(values)) {
    const text = printable(value);
    if (text !== null) known.set(name.toLowerCase(), text);
  }
  const declared = new Map((template.variables ?? []).filter((v) => v?.name).map((v) => [v.name.toLowerCase(), v]));

  const answers = new Map<string, string>();
  const missing: MissingField[] = [];
  for (const field of fieldsIn(content)) {
    const key = field.toLowerCase();
    const alias = Object.hasOwn(FIELD_ALIASES, key) ? FIELD_ALIASES[key] : undefined;
    const variable = declared.get(key);
    const answer = known.get(key) ?? (alias ? known.get(alias) : undefined) ?? printable(variable?.defaultValue);
    if (answer !== null && answer !== undefined) {
      answers.set(field, answer);
    } else if (variable?.required === false) {
      // The template's author said this one may be left out.
      answers.set(field, "");
    } else {
      const hint = Object.hasOwn(hints, key) ? hints[key] : alias && Object.hasOwn(hints, alias) ? hints[alias] : undefined;
      missing.push({ field, label: hint?.label ?? sentence(field), type: variable?.type ?? "text", ...(hint ? { fixAt: hint.fixAt } : {}) });
    }
  }
  if (missing.length > 0) return { ok: false, missing };
  // One pass with a function: a value that itself holds braces or a `$&` is
  // printed as it is, never read as another field or a replacement pattern.
  return { ok: true, content: content.replace(FIELD, (_whole, name: string) => answers.get(name.trim()) ?? "") };
}

/** "Seller's name, Legal description and 2 more" is no help: every one is named. */
export function missingFieldsMessage(missing: readonly MissingField[]): string {
  const names = missing.map((m) => (m.fixAt ? `${m.label} (${m.fixAt})` : m.label)).join(", ");
  return `This document can't be made yet. Still needed: ${names}.`;
}

/** Why a document with blanks may not go out for signature, or null when it has none. */
export function blanksRefusal(content: string | null | undefined): string | null {
  const left = fieldsIn(content ?? "");
  if (left.length === 0) return null;
  return `This document still has blanks: ${left.map(sentence).join(", ")}. Make it again with those filled in, then send it for signature.`;
}
