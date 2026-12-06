/**
 * Reading an operator's OWN channel CSV export into stay rows — the pure half
 * of the Bookings tab's importer (the server half is
 * POST /api/properties/:propertyId/reservations/import).
 *
 * RECORD-ONLY and honest by construction:
 *  - Only columns whose header we recognise are read; the rest are listed back
 *    to the operator as ignored, never guessed at. A bare "Amount" column is
 *    NOT mapped (it is a payout on one channel and a gross on another).
 *  - A blank amount is `null` (not recorded) — never 0. An unreadable or
 *    negative amount makes the ROW a problem; it is not zeroed.
 *  - A date is read as ISO (2026-11-06) or US month/day/year (11/6/2026) and
 *    nothing else; a calendar-impossible or ambiguous date is a problem row,
 *    never reinterpreted.
 *  - A problem row is left OUT of the payload and reported with its line in the
 *    file, so counts the server returns can be reconciled with the file.
 *
 * No network, no vendor API: this reads text the operator already exported.
 */

/** The server accepts at most this many rows per import request. */
export const STAY_IMPORT_MAX_ROWS = 500;

const ALIASES = {
  checkIn: ["checkin", "checkindate", "arrival", "arrivaldate", "startdate"],
  checkOut: ["checkout", "checkoutdate", "departure", "departuredate", "enddate"],
  guestName: ["guest", "guestname", "guestsname"],
  unitLabel: ["listing", "listingname", "unit", "unitname", "property", "propertyname"],
  grossBookingCents: ["gross", "grossearnings", "grossbooking", "grossamount", "bookingamount", "totalamount"],
  channelFeeCents: ["hostfee", "servicefee", "channelfee", "commission", "platformfee"],
  cleaningFeeCents: ["cleaningfee", "cleaning"],
  taxesCents: ["taxes", "occupancytaxes", "tax", "taxamount", "lodgingtax"],
  payoutCents: ["payout", "netpayout", "netearnings", "net", "hostpayout"],
} as const;

export type StayField = keyof typeof ALIASES;
const MONEY_FIELDS: readonly StayField[] = ["grossBookingCents", "channelFeeCents", "cleaningFeeCents", "taxesCents", "payoutCents"];

export interface StayImportRowPayload {
  guestName?: string | null;
  unitLabel?: string | null;
  checkIn: string;
  checkOut: string;
  grossBookingCents?: number | null;
  channelFeeCents?: number | null;
  cleaningFeeCents?: number | null;
  taxesCents?: number | null;
  payoutCents?: number | null;
}

export interface StayImportPreview {
  /** Which header each recognised field was read from. */
  mapped: Array<{ field: StayField; header: string }>;
  /** Headers we did not recognise — shown back, never guessed. */
  ignoredHeaders: string[];
  /** Required columns (check-in / check-out) with no recognisable header. */
  missing: Array<"checkIn" | "checkOut">;
  /** Rows that read cleanly, in file order. */
  rows: StayImportRowPayload[];
  /** The line in the file (header = line 1) each payload row came from. */
  sourceLines: number[];
  /** Rows left out, each with its file line and a plain reason. */
  problems: Array<{ line: number; message: string }>;
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

function validDate(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** ISO (2026-11-06) or US month/day/year (11/6/2026); anything else is not read. */
function parseStayDate(raw: string): string | null {
  const s = raw.trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return validDate(Number(us[3]), Number(us[1]), Number(us[2]));
  return null;
}

/** Dollars → integer cents. "" → null (not recorded). Unreadable or negative → "bad". */
function parseStayMoneyCents(raw: string): number | null | "bad" {
  const s = raw.replace(/[$,\s]/g, "");
  if (s === "") return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return "bad";
  return Math.round(Number(s) * 100);
}

export function buildStayImport(headers: string[], rows: string[][]): StayImportPreview {
  const colOf: Partial<Record<StayField, number>> = {};
  const used = new Set<number>();
  for (const field of Object.keys(ALIASES) as StayField[]) {
    const idx = headers.findIndex((h, i) => !used.has(i) && (ALIASES[field] as readonly string[]).includes(norm(h)));
    if (idx >= 0) { colOf[field] = idx; used.add(idx); }
  }
  const mapped = (Object.keys(colOf) as StayField[]).map((field) => ({ field, header: headers[colOf[field]!] }));
  const ignoredHeaders = headers.filter((h, i) => !used.has(i) && h.trim() !== "");
  const missing = (["checkIn", "checkOut"] as const).filter((f) => colOf[f] === undefined);
  const out: StayImportPreview = { mapped, ignoredHeaders, missing, rows: [], sourceLines: [], problems: [] };
  if (missing.length > 0) return out;

  rows.forEach((cells, i) => {
    const line = i + 2; // the header is line 1
    const cell = (f: StayField) => (colOf[f] === undefined ? "" : (cells[colOf[f]!] ?? "").trim());
    const checkIn = parseStayDate(cell("checkIn"));
    const checkOut = parseStayDate(cell("checkOut"));
    const problem = (message: string) => out.problems.push({ line, message });
    if (!checkIn) return problem(`the check-in date “${cell("checkIn")}” is not a date we can read — use 2026-11-06 or 11/6/2026.`);
    if (!checkOut) return problem(`the check-out date “${cell("checkOut")}” is not a date we can read — use 2026-11-06 or 11/6/2026.`);
    if (checkOut <= checkIn) return problem("check-out is not after check-in, so no stay can be recorded.");
    const row: StayImportRowPayload = { checkIn, checkOut };
    const guest = cell("guestName");
    if (guest !== "") {
      if (guest.length > 200) return problem("the guest name is longer than 200 characters.");
      row.guestName = guest;
    }
    const unit = cell("unitLabel");
    if (unit !== "") {
      if (unit.length > 64) return problem("the listing name is longer than 64 characters.");
      row.unitLabel = unit;
    }
    for (const f of MONEY_FIELDS) {
      const cents = parseStayMoneyCents(cell(f));
      if (cents === "bad") return problem(`the amount “${cell(f)}” in “${headers[colOf[f]!]}” is not a positive dollar amount.`);
      if (cents !== null) (row as unknown as Record<string, number>)[f] = cents;
    }
    out.rows.push(row);
    out.sourceLines.push(line);
  });
  return out;
}
