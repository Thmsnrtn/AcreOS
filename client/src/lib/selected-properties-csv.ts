import type { Property } from "@shared/schema";
import { neutraliseCsvFormula } from "@shared/csv/formulaSafe";

const COLUMNS = ["apn", "county", "state", "sizeAcres", "status", "purchasePrice", "marketValue"] as const;

/** The properties ticked on the list, as a file a spreadsheet opens without running anything in it. */
export function selectedPropertiesCsv(properties: Pick<Property, (typeof COLUMNS)[number]>[]): string {
  const cell = (value: string | number | null) => `"${neutraliseCsvFormula(String(value || "")).replace(/"/g, '""')}"`;
  return [COLUMNS.join(","), ...properties.map((p) => COLUMNS.map((c) => cell(p[c])).join(","))].join("\n");
}
