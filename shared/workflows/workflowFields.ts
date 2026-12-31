/**
 * The names a workflow step may use: `{{lead.firstName}}`, `{{deal.amount}}`.
 *
 * The builder told people to write `{{lead.email}}` while the engine was given
 * flat fields (`email`), so every step written from the hint failed or went out
 * with the braces still in it. Both sides now read this file: the builder
 * offers `workflowFieldsFor(trigger)`, and the engine fills a template with
 * `fillTemplate` over `templateValues`, which is what makes those names exist.
 * tests/unit/workflowBuilderFields.test.tsx renders the builder and fills every
 * name it shows from each trigger's real event.
 *
 * Browser-safe: no server imports.
 */
import type { WorkflowTriggerEvent } from "../schema";

/** The records a trigger can be about whose details carry a prefix. */
const NAMED_RECORDS = ["lead", "property", "deal", "payment"] as const;
export type WorkflowRecord = (typeof NAMED_RECORDS)[number];

const LEAD = ["lead.firstName", "lead.lastName", "lead.email", "lead.phone"] as const;
const PROPERTY = ["property.address", "property.county", "property.state", "property.status"] as const;
const DEAL = ["deal.amount", "deal.status"] as const;

/**
 * What each trigger the builder offers can fill in. A run is about ONE record,
 * so a lead trigger offers the lead's details and nothing about a deal.
 * payment.missed is raised from three places that share only these two facts.
 */
const FIELDS_BY_TRIGGER: Partial<Record<WorkflowTriggerEvent, readonly string[]>> = {
  "lead.created": LEAD,
  "lead.updated": LEAD,
  "lead.status_changed": LEAD,
  "property.created": PROPERTY,
  "property.updated": PROPERTY,
  "property.status_changed": PROPERTY,
  "deal.created": DEAL,
  "deal.updated": DEAL,
  "deal.stage_changed": DEAL,
  "payment.received": ["payment.amount"],
  "payment.missed": ["payment.daysLate", "payment.noteId"],
};

/** The names to offer for a trigger, without braces. Empty when none are known. */
export function workflowFieldsFor(event: string): readonly string[] {
  return FIELDS_BY_TRIGGER[event as WorkflowTriggerEvent] ?? [];
}

/** The record a trigger the builder offers is about, or null for the others. */
export function workflowRecordFor(event: string): WorkflowRecord | null {
  const prefix = workflowFieldsFor(event)[0]?.split(".")[0];
  return NAMED_RECORDS.find((r) => r === prefix) ?? null;
}

/**
 * Fields "Update record" suggests. Suggestions only: any real field of the
 * record can be typed, and the engine refuses one that does not exist.
 */
export const WORKFLOW_UPDATE_FIELDS: Readonly<Record<"lead" | "property" | "deal", readonly string[]>> = {
  lead: ["status", "source", "notes", "city", "county", "state"],
  property: ["status", "listPrice", "description", "zoning", "condition"],
  deal: ["status", "offerAmount", "acceptedAmount", "titleCompany", "notes"],
};

type TriggerFacts = { entityType?: string; entityId?: number; data?: Record<string, unknown> };

/**
 * Every name a step can use: the event's own flat fields and the results of
 * earlier steps (`variables`), plus the record's details under its prefix.
 * A flat name always wins, so templates written with one read as they did.
 */
export function templateValues(trigger: TriggerFacts, variables: Record<string, unknown>): Record<string, unknown> {
  const record = NAMED_RECORDS.find((r) => r === trigger.entityType);
  if (!record) return variables;
  const data = trigger.data ?? {};
  const details: Record<string, unknown> = { id: trigger.entityId, ...data };
  if (record === "property" && details.address === undefined) details.address = data.propertyAddress;
  // The agreed price once there is one, else the offer.
  if (record === "deal" && details.amount === undefined) details.amount = data.acceptedAmount ?? data.offerAmount;
  return { [record]: details, ...variables };
}

function lookUp(name: string, values: Record<string, unknown>): unknown {
  let value: unknown = values;
  for (const part of name.split(".")) {
    if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  // A whole record has no wording of its own ("[object Object]").
  const isRecord = typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
  return isRecord ? undefined : value;
}

/**
 * Fill `{{name}}` slots. A fact known to be absent (null) prints as blank. A
 * name nothing supplies is left as typed AND listed in `missing`: the caller
 * must not send such text.
 */
export function fillTemplate(template: string, values: Record<string, unknown>): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const text = template.replace(/\{\{([^{}]*)\}\}/g, (slot, inner: string) => {
    const name = inner.trim();
    const value = /^\w+(?:\.\w+)*$/.test(name) ? lookUp(name, values) : undefined;
    if (value === undefined) {
      missing.add(slot);
      return slot;
    }
    return value === null ? "" : String(value);
  });
  return { text, missing: [...missing] };
}
