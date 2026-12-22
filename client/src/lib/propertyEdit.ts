import type { PropertyEditForm } from "@shared/forms/entity-forms";
import { calendarDateFromInput, calendarDateToInput } from "@/lib/calendar-date";

/** Every field as text: what the inputs hold. */
export type PropertyEditValues = Required<PropertyEditForm>;

const text = (v: string | number | null | undefined) => (v === null || v === undefined ? "" : String(v));

/** The columns the form reads. Loose, because the phone page has its own row type. */
export type EditableProperty = { id: number } & { [K in Exclude<keyof PropertyEditForm, "purchaseDate" | "soldDate">]?: string | number | null } & {
  purchaseDate?: Date | string | null;
  soldDate?: Date | string | null;
};

/** The property as the edit form shows it: every value as text, "" when blank. */
export function propertyToEditForm(p: EditableProperty): PropertyEditValues {
  return {
    apn: text(p.apn),
    county: text(p.county),
    state: text(p.state),
    sizeAcres: text(p.sizeAcres),
    status: text(p.status),
    address: text(p.address),
    city: text(p.city),
    zip: text(p.zip),
    zoning: text(p.zoning),
    latitude: text(p.latitude),
    longitude: text(p.longitude),
    marketValue: text(p.marketValue),
    purchasePrice: text(p.purchasePrice),
    purchaseDate: calendarDateToInput(p.purchaseDate),
    listPrice: text(p.listPrice),
    soldPrice: text(p.soldPrice),
    soldDate: calendarDateToInput(p.soldDate),
    description: text(p.description),
  };
}

/**
 * What to send: only the fields the user changed. A field left alone is not in
 * the request, so saving can never blank it; a field the user emptied is null.
 */
export function changedPropertyFields(before: PropertyEditValues, after: PropertyEditForm): Record<string, string | null> {
  const body: Record<string, string | null> = {};
  for (const key of Object.keys(before) as Array<keyof PropertyEditValues>) {
    const value = (after[key] ?? "").trim();
    if (value === before[key].trim()) continue;
    if (value === "") body[key] = null;
    else if (key === "purchaseDate" || key === "soldDate") body[key] = calendarDateFromInput(value)?.toISOString() ?? null;
    else body[key] = key === "state" ? value.toUpperCase() : value;
  }
  return body;
}
