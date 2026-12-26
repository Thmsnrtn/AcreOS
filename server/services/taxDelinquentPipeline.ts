/**
 * T27 — Tax Delinquent List Importer Pipeline
 *
 * Handles the full pipeline for processing county tax delinquent lists:
 *   1. Parse uploaded CSV/TSV file (or structured JSON from scraper)
 *   2. Normalize column names from common county formats
 *   3. Deduplicate against existing leads (by APN and owner name)
 *   4. Score each new lead using the lead scoring service
 *   5. Bulk import into leads table
 *   6. Return import summary with stats
 *
 * Exposed via: POST /api/import/tax-delinquent
 *
 * Supports county CSV exports with varying column names:
 *   - APN: "APN", "Parcel Number", "Parcel ID", "Tax ID"
 *   - Owner: "Owner Name", "Owner", "Taxpayer", "Property Owner"
 *   - Amount: "Delinquent Amount", "Amount Due", "Taxes Owed"
 *   - Address: "Situs Address", "Property Address", "Site Address"
 */

import { db } from "../db";
import { leads } from "@shared/schema";
import { eq, and, sql, isNull } from "drizzle-orm";
import { normalizeParcelRef, parcelKey } from "@shared/parcel/parcelRef";
import { splitOwnerName } from "@shared/parcel/ownerName";
import { parcelStateOfLead } from "@shared/leads/parcelState";
import { clock } from "../utils/clock";
import { inLeadScope, type AssignedLeadScope } from "../storage/leadScope";
import { stampOwnerSuppression } from "./trust/ownerSuppression";
import { leadParcelFactsFromRow, parcelFactCellsFromRecord, type LeadParcelFactColumns } from "@shared/leads/parcelFacts";
import { existingLeadBlocksImport, IMPORT_BLOCK_COLUMNS } from "./leads/parcelDedupe";

// ─── Tax-delinquent payload convention ──────────────────────────────────────
// Tax-delinquent imports flag the lead with the TAX_DELINQUENT_TAG in `tags`.
// The facts are the lead's OWN COLUMNS — county, property_address, and since
// migration 0286 assessed value, amount owed and years delinquent
// (shared/leads/parcelFacts.ts). That is what the live importer (POST
// /api/leads/import/tax-delinquent) writes and what listDelinquentLeads reads.
//
// Leads imported before the columns existed carry the same facts only as the
// JSON payload below, in `notes`. It is read per field, and only where the
// column is null. Days until the tax sale has no column, so it is payload only.
const TAX_DELINQUENT_TAG = "tax_delinquent";

interface TaxDelinquentPayload {
  apn?: string;
  county?: string;
  propertyAddress?: string;
  delinquentAmount?: string;
  delinquentYears?: number;
  daysUntilTaxSale?: number;
  propertyValueCents?: number;
  acres?: number;
  importedAt?: string;
}

function encodePayload(p: TaxDelinquentPayload): string {
  return JSON.stringify(p);
}

function decodePayload(notes: string | null | undefined): TaxDelinquentPayload {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === "object" ? (parsed as TaxDelinquentPayload) : {};
  } catch {
    return {};
  }
}

export interface RawDelinquentRecord {
  [key: string]: string;
}

export interface NormalizedDelinquentRecord {
  apn: string;
  ownerName: string;
  propertyAddress?: string;
  city?: string;
  state?: string;
  county?: string;
  zipCode?: string;
  delinquentAmount?: number;
  delinquentYears?: number;
  acres?: number;
  /** The lead's parcel-fact columns (shared/leads/parcelFacts.ts). */
  facts: LeadParcelFactColumns;
  rawRow: RawDelinquentRecord;
}

export interface ImportResult {
  totalRows: number;
  normalized: number;
  duplicates: number;
  /** Rows skipped because the owner asked not to be contacted (W5a suppression hook). */
  suppressed: number;
  imported: number;
  skipped: number;
  errors: number;
  importedLeadIds: number[];
  errorDetails: { row: number; reason: string }[];
}

// ─── Column name normalization ────────────────────────────────────────────────

const APN_ALIASES = ["apn", "parcel number", "parcel id", "parcel_id", "tax id", "tax_id", "account number", "folio"];
const OWNER_ALIASES = ["owner name", "owner", "taxpayer", "property owner", "owner_name", "taxpayer name"];
const ADDRESS_ALIASES = ["situs address", "property address", "site address", "address", "location", "parcel address"];
const CITY_ALIASES = ["city", "situs city", "property city"];
const STATE_ALIASES = ["state", "st", "situs state"];
const ZIP_ALIASES = ["zip", "zip code", "zipcode", "postal code"];
const AMOUNT_ALIASES = ["delinquent amount", "amount due", "taxes owed", "tax amount", "amount", "balance due"];
const ACRES_ALIASES = ["acres", "acreage", "lot size acres", "land area", "total acres"];
const YEAR_ALIASES = ["delinquent years", "years delinquent", "years", "delinquent since"];

function findColumn(headers: string[], aliases: string[]): string | null {
  const normalizedHeaders = headers.map(h => h.toLowerCase().trim());
  for (const alias of aliases) {
    const idx = normalizedHeaders.findIndex(h => h === alias || h.includes(alias));
    if (idx >= 0) return headers[idx];
  }
  return null;
}


// ─── CSV Parser (no external dep) ────────────────────────────────────────────

function parseCsv(content: string): RawDelinquentRecord[] {
  const lines = content.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];

  // Detect delimiter
  const firstLine = lines[0];
  const delimiter = firstLine.includes("\t") ? "\t" : ",";

  const parseRow = (line: string): string[] => {
    const result: string[] = [];
    let inQuotes = false;
    let current = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === delimiter && !inQuotes) {
        result.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    result.push(current.trim());
    return result;
  };

  const headers = parseRow(lines[0]);
  const records: RawDelinquentRecord[] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = parseRow(lines[i]);
    if (values.length < 2) continue;
    const record: RawDelinquentRecord = {};
    headers.forEach((h, idx) => {
      record[h] = values[idx] ?? "";
    });
    records.push(record);
  }

  return records;
}

// ─── Normalizer ───────────────────────────────────────────────────────────────

function normalizeRecords(raw: RawDelinquentRecord[]): NormalizedDelinquentRecord[] {
  if (raw.length === 0) return [];

  const headers = Object.keys(raw[0]);
  const apnCol = findColumn(headers, APN_ALIASES);
  const ownerCol = findColumn(headers, OWNER_ALIASES);
  const addrCol = findColumn(headers, ADDRESS_ALIASES);
  const cityCol = findColumn(headers, CITY_ALIASES);
  const stateCol = findColumn(headers, STATE_ALIASES);
  const zipCol = findColumn(headers, ZIP_ALIASES);
  const amountCol = findColumn(headers, AMOUNT_ALIASES);
  const acresCol = findColumn(headers, ACRES_ALIASES);
  const yearsCol = findColumn(headers, YEAR_ALIASES);

  return raw
    .map((row): NormalizedDelinquentRecord | null => {
      const apn = apnCol ? row[apnCol]?.trim() : "";
      const ownerName = ownerCol ? row[ownerCol]?.trim() : "";
      if (!apn || !ownerName) return null;

      // The shared parsers (refuse, never 0): the alias columns found above
      // win, and any other parcel-fact column ("Assessed Value", "Market
      // Value", "Delinquent") is classified by its header.
      const facts = leadParcelFactsFromRow({
        ...parcelFactCellsFromRecord(row),
        ...(acresCol ? { acreage: row[acresCol] } : {}),
        ...(amountCol ? { taxDelinquentAmount: row[amountCol] } : {}),
        ...(yearsCol ? { taxDelinquentYears: row[yearsCol] } : {}),
      });
      const num = (v: string | null) => (v === null ? undefined : Number(v));

      return {
        apn,
        ownerName,
        propertyAddress: addrCol ? row[addrCol]?.trim() : undefined,
        city: cityCol ? row[cityCol]?.trim() : undefined,
        state: stateCol ? row[stateCol]?.trim() : undefined,
        zipCode: zipCol ? row[zipCol]?.trim() : undefined,
        delinquentAmount: num(facts.taxDelinquentAmount),
        delinquentYears: facts.taxDelinquentYears ?? undefined,
        acres: num(facts.acreage),
        facts,
        rawRow: row,
      };
    })
    .filter((r): r is NormalizedDelinquentRecord => r !== null);
}

// ─── Parcel identity ─────────────────────────────────────────────────────────

/**
 * Dedup key for "have we already imported this parcel?".
 *
 * That is an IDENTITY question, so this uses `parcelKey` — the strict rule from
 * shared/parcel/parcelRef.ts, the one owner of "the same parcel" — and NOT
 * `parcelMatchKey`. Treating a row as a duplicate DROPS it: the loose key
 * collapses "12-345-678" into "12345678", and in a county where the separator
 * is significant that silently discards a different parcel's lead, with nothing
 * downstream able to notice. A candidate key must never decide an identity.
 *
 * This replaces an inline rule (state lower · county lower · apn lower, joined
 * by "|") — one of four competing parcel normalisations that were live in this
 * repo, none of which agreed with the others.
 *
 * WHAT THE SWITCH CHANGES. The key is never persisted; it is rebuilt here for
 * BOTH sides of every comparison — the existing rows are re-keyed from the DB
 * in the same pass that keys the incoming CSV rows. So a normalisation change
 * cannot MISS a stored key the way a persisted key would; it can only
 * re-partition rows that are all being re-keyed together, and that
 * re-partition is one-directional:
 *   - MERGE, never split. The old rule and parcelRef are both case-insensitive
 *     on all three parts, so case moves nothing. parcelRef additionally
 *     collapses internal whitespace runs, so "12  345" and "12 345" become ONE
 *     parcel where they used to be two. That direction removes duplicate
 *     imports; it cannot create them.
 *   - Refusals keep yesterday's rule verbatim (see below), so nothing that
 *     deduped before stops deduping now.
 * Both sides being normalised here is also why the comparison stays correct
 * without knowing what case the tuple happens to be stored in — we compare
 * case-insensitively rather than assuming a stored case.
 */
// MODULE-PRIVATE. It was exported only so a test could reach it, which the
// reachability gate correctly counts as an export with no consumer outside its
// defining module — the "exists only for its test" shape that
// autopilot/hands/counterpartyMatch.ts records being fixed the same way. The
// properties it carries are covered where they belong: the merge-never-split
// semantics on `parcelKey` itself in tests/unit/parcelRefAdoption.test.ts, and
// the fact that this file routes through parcelRef at all by that file's
// adoption ratchet.
function parcelDedupKey(
  state: string | null | undefined,
  county: string | null | undefined,
  apn: string | null | undefined,
): string {
  const ref = normalizeParcelRef({ state, county, apn });
  if (ref.ok) return parcelKey(ref.ref);

  // parcelRef REFUSES a half-formed natural key (absent or non-two-letter
  // state, absent county, digitless APN) rather than guessing — and imported
  // county lists genuinely arrive without a county or a state. A refusal must
  // not silently mean "not a duplicate": that would re-import the same rows on
  // every retry. So refused rows fall back to the pre-parcelRef rule, byte for
  // byte, under a prefix that can never collide with a parcelKey (a parcelKey
  // always begins with a two-letter upper-case state code and a space).
  // This fallback is explicitly NOT a parcel identity — it only has to be
  // exactly as good as the key it replaces.
  return `unnormalized|${(state ?? "").toLowerCase().trim()}|${(county ?? "").toLowerCase().trim()}|${(apn ?? "").toLowerCase().trim()}`;
}

// ─── Main pipeline ────────────────────────────────────────────────────────────

export async function processTaxDelinquentImport(
  orgId: number,
  userId: number,
  csvContent: string,
  options: {
    state?: string;
    county?: string;
    defaultSource?: string;
    campaignId?: number;
  } = {}
): Promise<ImportResult> {
  const raw = parseCsv(csvContent);
  const normalized = normalizeRecords(raw);

  const result: ImportResult = {
    totalRows: raw.length,
    normalized: normalized.length,
    duplicates: 0,
    suppressed: 0,
    imported: 0,
    skipped: 0,
    errors: 0,
    importedLeadIds: [],
    errorDetails: [],
  };

  if (normalized.length === 0) return result;

  // Fetch existing (state, county, apn) tuples for this org to detect
  // duplicates. Marcus: "APNs are *not* unique across counties. Two
  // different counties in different states can both have an APN like
  // 001-0001-001. The dedup check uses existingApnSet keyed by APN
  // alone — that'll silently merge or skip leads from different
  // counties." Fix: composite key.
  // leads has no apn/county columns; apn/county live in the notes JSON payload
  // on tax-delinquent leads. Pull existing flagged leads and decode the tuple.
  const existingTuples = await db
    .select({ state: leads.state, notes: leads.notes, ...IMPORT_BLOCK_COLUMNS })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, orgId),
        sql`${leads.tags} @> ${JSON.stringify([TAX_DELINQUENT_TAG])}::jsonb`,
      )
    );

  const existingTupleSet = new Set(
    existingTuples
      .filter(existingLeadBlocksImport)
      .map((r) => ({ state: r.state, payload: decodePayload(r.notes) }))
      .filter((r) => Boolean(r.payload.apn))
      .map((r) => parcelDedupKey(r.state, r.payload.county, r.payload.apn!))
  );

  const toInsert: typeof leads.$inferInsert[] = [];
  // W5a suppression hook: an owner who asked not to be contacted is not
  // re-created by importing a list that still carries them.
  const { loadOutreachSuppression } = await import("./leads/importSuppressionHook");
  const isSuppressed = await loadOutreachSuppression(orgId);

  for (let i = 0; i < normalized.length; i++) {
    const rec = normalized[i];
    if (isSuppressed({ address: rec.propertyAddress, zip: rec.zipCode, apn: rec.apn, state: rec.state || options.state, county: rec.county || options.county }).suppressed) {
      result.suppressed++;
      continue;
    }

    // Dedup check on the composite (state, county, apn) tuple — IDENTITY, so
    // parcelDedupKey (strict `parcelKey`), never the loose match key.
    const recState = rec.state || options.state;
    const recCounty = rec.county || options.county;
    const recKey = parcelDedupKey(recState, recCounty, rec.apn);
    if (existingTupleSet.has(recKey)) {
      result.duplicates++;
      continue;
    }

    // Mark as imported to avoid double-importing on retry
    existingTupleSet.add(recKey);

    // The one shared owner-name rule (it used to take the LAST word as the
    // surname, so "SMITH FAMILY TRUST" became first "SMITH FAMILY", last "TRUST").
    const { firstName, lastName } = splitOwnerName(rec.ownerName);

    // Map to the real columns (address, zip, the parcel facts) and stash the
    // rest in the notes JSON payload, flagged via tags.
    toInsert.push({
      organizationId: orgId,
      firstName,
      lastName,
      address: rec.propertyAddress,
      city: rec.city,
      state: rec.state || options.state,
      zip: rec.zipCode,
      // The parcel facts on the lead's own columns. Imported AS a
      // tax-delinquent list, so delinquent unless a column says otherwise.
      ...rec.facts,
      taxDelinquent: rec.facts.taxDelinquent ?? true,
      source: options.defaultSource || "tax_delinquent",
      status: "new",
      // Multi-factor import-time score. Marcus: "Real scoring needs
      // years delinquent, equity %, tax-to-value ratio, owner age,
      // absentee status, prior cure history, parcel size and zoning."
      // We don't have all those at import; this captures what we do have
      // (years + acres + completeness). The full scorer picks up later.
      score: scoreImportRecord(rec),
      tags: [TAX_DELINQUENT_TAG],
      campaignId: options.campaignId,
      notes: encodePayload({
        apn: rec.apn,
        county: rec.county || options.county,
        propertyAddress: rec.propertyAddress,
        delinquentAmount: rec.delinquentAmount?.toString(),
        delinquentYears: rec.delinquentYears,
        acres: rec.acres,
        // A real assessed value from the list — what mapLeadToDelinquentRow
        // reads as valueProvenance "assessed". Absent → absent, never invented.
        ...(rec.facts.assessedValue !== null ? { propertyValueCents: Math.round(Number(rec.facts.assessedValue) * 100) } : {}),
        importedAt: clock.now().toISOString(),
      }),
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
  }

  // Batch insert in chunks of 100
  const CHUNK_SIZE = 100;
  for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
    const chunk = toInsert.slice(i, i + CHUNK_SIZE);
    try {
      // Platform-wide owner opt-out (W5a): matching rows arrive do-not-contact.
      const { rows: stamped } = await stampOwnerSuppression(chunk);
      const inserted = await db.insert(leads).values(stamped).returning({ id: leads.id });
      result.importedLeadIds.push(...inserted.map(r => r.id));
      result.imported += inserted.length;
    } catch (err: any) {
      result.errors += chunk.length;
      result.errorDetails.push({ row: i, reason: err.message });
    }
  }

  return result;
}

// ─── Real implementations replacing the foundation-PR stubs ─────────────────
//
// Marcus's persona walkthrough: "the service is a stub. taxDelinquentPipeline.
// getLeads literally returns []. So the empty state is what I see no matter
// what I do, until I import a CSV." Below are the wired-in implementations
// that read from the leads table where tax-delinquent leads actually live
// (created by processTaxDelinquentImport above with taxDelinquent=true).

interface GetLeadsOpts {
  organizationId: number;
  stateCode?: string;
  risk?: string;
  limit?: number;
  page?: number;
  /** Narrows the list and its summary to one team member's assigned leads. */
  leadScope?: AssignedLeadScope;
}

/**
 * Provenance of `propertyValueCents` / `equityPercent`:
 *   - "assessed": a real assessed value arrived with the county data.
 *   - "none":     no value on file. We REFUSE to invent one (the old code
 *                 fabricated taxOwed × 8 and presented it as real — a direct
 *                 fabrication-doctrine violation). Value and equity are null
 *                 and the UI renders an explicit "no assessed value on file"
 *                 state instead of a number.
 */
export type ValueProvenance = "assessed" | "none";

export interface DelinquentLeadRow {
  id: number;
  ownerName: string;
  /** The PARCEL's address, never the owner's mailing address. "" when not on file. */
  propertyAddress: string;
  /** "" when not on file. */
  county: string;
  /** The state the PARCEL is in. "" when the list did not say. */
  stateCode: string;
  /** null when the county list didn't include years delinquent — never defaulted to 0. */
  yearsDelinquent: number | null;
  /** null when no delinquent amount is on file — never defaulted to $0. */
  taxOwedCents: number | null;
  /** Real assessed value only; null when valueProvenance === "none". */
  propertyValueCents: number | null;
  /** Derived from real values only; null when value or tax owed is unknown. */
  equityPercent: number | null;
  valueProvenance: ValueProvenance;
  daysUntilTaxSale?: number;
  /** null when neither years delinquent nor a sale date is on file: not known, which is not "low". */
  risk: "critical" | "high" | "medium" | "low" | null;
  /** null until the lead has been scored — never shown as 0. */
  score: number | null;
}

/**
 * Multi-factor import-time scoring. Caps at 90; live scoring nudges
 * higher when behavioral signals (mailers responded, calls answered)
 * accrue.
 */
function scoreImportRecord(rec: NormalizedDelinquentRecord): number {
  let s = 30; // base
  if (rec.delinquentYears != null) {
    if (rec.delinquentYears >= 3) s += 40;
    else if (rec.delinquentYears === 2) s += 30;
    else if (rec.delinquentYears === 1) s += 20;
    else s += 10;
  }
  // Larger parcels skew motivated (more carrying cost for chronic delinquents).
  if (rec.acres != null && rec.acres > 1) s += 10;
  if (rec.acres != null && rec.acres > 5) s += 5;
  // Address completeness signals data quality (likelier deliverable mail).
  if (rec.propertyAddress) s += 5;
  if (rec.zipCode) s += 5;
  return Math.min(90, s);
}

/**
 * Derive risk bucket from years delinquent + equity. Marcus: "the 11-day-out
 * owner is twenty times more motivated than the 180-day-out owner" — so when
 * we know daysUntilTaxSale, that dominates.
 *
 * Unknown inputs (null) never escalate risk: a lead with no equity data does
 * not get the equity-based "high" bump, and a lead with no years-delinquent
 * data doesn't get the years-based tiers. Escalation only from real signals.
 */
export function deriveRisk(input: {
  yearsDelinquent: number | null;
  daysUntilTaxSale?: number;
  equityPercent: number | null;
}): "critical" | "high" | "medium" | "low" {
  const { yearsDelinquent, daysUntilTaxSale, equityPercent } = input;
  if (daysUntilTaxSale !== undefined && daysUntilTaxSale <= 30) return "critical";
  if (yearsDelinquent !== null && yearsDelinquent >= 3) return "critical";
  if (daysUntilTaxSale !== undefined && daysUntilTaxSale <= 90) return "high";
  if (yearsDelinquent === 2 && equityPercent !== null && equityPercent >= 40) return "high";
  if (yearsDelinquent !== null && yearsDelinquent >= 1) return "medium";
  return "low";
}

/** The lead-table fields the row mapper reads. Kept narrow so the mapper is a pure, unit-testable function. */
export interface LeadRowInput {
  id: number;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  county: string | null;
  propertyAddress: string | null;
  /** Postgres numerics arrive as strings; null = the list did not say. */
  assessedValue: string | null;
  taxDelinquentAmount: string | null;
  taxDelinquentYears: number | null;
  score: number | null;
  notes: string | null;
}

/** Dollars as stored (a numeric column, or the payload's string) → integer cents; null when absent or unreadable. */
function dollarsToCents(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * The parcel's address. Before 2026-12-21 the importer filed the parcel in the
 * mailing block, with "" for city and ZIP; it is the only thing on file for
 * those leads, so it still shows. Any other `address` is where the owner gets
 * mail, and is not shown as the land.
 */
function parcelAddressOf(l: LeadRowInput, meta: TaxDelinquentPayload): string {
  if (l.propertyAddress?.trim()) return l.propertyAddress.trim();
  const fromPayload = Object.keys(meta).length > 0;
  const parcelInMailingBlock = fromPayload || (l.city === "" && l.zip === "");
  if (!parcelInMailingBlock) return "";
  return [meta.propertyAddress ?? l.address, l.city, l.state].filter(Boolean).join(", ");
}

/**
 * Pure mapper: lead row → API row. Each fact is the lead's column, else the
 * old notes payload, else null. Everything the page filters, counts or
 * averages by (state, risk, equity) is taken from THIS row, so a filter can
 * never disagree with what the row says.
 *
 * Refuse-not-fabricate: every field either comes from real imported data or
 * is null. The pre-fix version invented propertyValueCents = taxOwed × 8 when
 * no value was on file and served the derived equity% as if real; that
 * fabrication is removed. If a labeled heuristic is ever reintroduced it must
 * carry its own ValueProvenance tag and must never feed sorting/filtering/risk
 * as if it were an assessed value.
 */
export function mapLeadToDelinquentRow(l: LeadRowInput): DelinquentLeadRow {
  const meta = decodePayload(l.notes);
  const ownerName =
    [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || (l.email ?? "Unknown owner");

  // Tax owed: null when no delinquent amount is on file (never a fake $0).
  const taxOwedCents = dollarsToCents(l.taxDelinquentAmount) ?? dollarsToCents(meta.delinquentAmount);

  // Property value: assessed-only. No value on file → null + provenance "none".
  const columnValueCents = dollarsToCents(l.assessedValue);
  const payloadValueCents =
    typeof meta.propertyValueCents === "number" && Number.isFinite(meta.propertyValueCents)
      ? Math.round(meta.propertyValueCents)
      : null;
  const valueCents = columnValueCents ?? payloadValueCents;
  const assessedValueCents = valueCents !== null && valueCents > 0 ? valueCents : null;
  const valueProvenance: ValueProvenance = assessedValueCents !== null ? "assessed" : "none";

  // Equity: derivable only when both real inputs exist.
  const equityPercent =
    assessedValueCents !== null && taxOwedCents !== null
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(((assessedValueCents - taxOwedCents) / assessedValueCents) * 100),
          ),
        )
      : null;

  const yearsDelinquent = l.taxDelinquentYears ?? meta.delinquentYears ?? null;
  const daysUntilTaxSale = meta.daysUntilTaxSale;
  const riskBucket =
    yearsDelinquent === null && daysUntilTaxSale === undefined
      ? null
      : deriveRisk({ yearsDelinquent, daysUntilTaxSale, equityPercent });

  return {
    id: l.id,
    ownerName,
    propertyAddress: parcelAddressOf(l, meta),
    county: l.county?.trim() || meta.county || "",
    stateCode: (parcelStateOfLead(l) ?? "").toUpperCase(),
    yearsDelinquent,
    taxOwedCents,
    propertyValueCents: assessedValueCents,
    equityPercent,
    valueProvenance,
    daysUntilTaxSale,
    risk: riskBucket,
    score: l.score,
  };
}

/** The list's own summary, over every row the list is drawn from. */
export interface DelinquentListSummary {
  /** Rows matching the filters, across every page. */
  total: number;
  /** Of those, how many derive to the "critical" risk bucket. */
  critical: number;
  /** Mean equity % over the rows with a REAL equity figure; null when none have one. */
  avgEquityPercent: number | null;
  /** How many of those rows have a real equity figure (the mean's denominator). */
  withEquity: number;
}

/** The columns `mapLeadToDelinquentRow` reads, and nothing else. */
const LEAD_ROW_COLUMNS = {
  id: leads.id,
  firstName: leads.firstName,
  lastName: leads.lastName,
  email: leads.email,
  address: leads.address,
  city: leads.city,
  state: leads.state,
  zip: leads.zip,
  county: leads.county,
  propertyAddress: leads.propertyAddress,
  assessedValue: leads.assessedValue,
  taxDelinquentAmount: leads.taxDelinquentAmount,
  taxDelinquentYears: leads.taxDelinquentYears,
  score: leads.score,
  notes: leads.notes,
};

const RISK_RANK = { critical: 0, high: 1, medium: 2, low: 3 } as const;
const riskRank = (r: DelinquentLeadRow["risk"]) => (r === null ? 4 : RISK_RANK[r]);
/** Highest first; a lead with no score comes after every scored one. */
const byScore = (a: number | null, b: number | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a);

/**
 * One page of the tax-delinquent list, with a total and a summary that cover
 * the WHOLE filtered list.
 *
 * Risk, equity and the parcel's state are derived per row (a column, or an old
 * lead's notes payload), so SQL cannot filter, count or page by them. This used to pull
 * `limit × 4` rows from an offset of `(page − 1) × limit`, filter that window,
 * and report the window's size as `total`: the page's "Total leads" tile read
 * at most 200 for any book, and with a risk filter consecutive pages
 * overlapped. Now every tagged row (narrow columns) is read once, mapped,
 * filtered and summarised, and the page is a slice of that list.
 */
async function listDelinquentLeads(
  opts: GetLeadsOpts,
): Promise<{ leads: DelinquentLeadRow[]; total: number; summary: DelinquentListSummary }> {
  const { organizationId, stateCode, risk } = opts;
  const limit = Number.isFinite(opts.limit) && (opts.limit as number) > 0 ? Math.floor(opts.limit as number) : 50;
  const page = Number.isFinite(opts.page) && (opts.page as number) > 0 ? Math.floor(opts.page as number) : 1;

  const conditions = [
    eq(leads.organizationId, organizationId),
    sql`${leads.tags} @> ${JSON.stringify([TAX_DELINQUENT_TAG])}::jsonb`,
    isNull(leads.deletedAt),
    inLeadScope(opts.leadScope),
  ];

  const rows = await db
    .select(LEAD_ROW_COLUMNS)
    .from(leads)
    .where(and(...conditions))
    .orderBy(sql`${leads.score} DESC NULLS LAST`, leads.id);

  // State is filtered on the mapped row too: `leads.state` is the OWNER'S
  // mailing state, so in SQL a "TN" filter lost every Tennessee parcel whose
  // owner lives elsewhere.
  const wantedState = stateCode?.trim().toUpperCase();
  const mapped = rows.map((l) => mapLeadToDelinquentRow(l));
  const filtered = mapped
    .filter((m) => !wantedState || m.stateCode === wantedState)
    .filter((m) => !risk || risk === "all" || m.risk === risk)
    // A fresh import has no scores yet, so equal scores fall back to risk. The
    // sort is stable: the query's order (score, then id) decides the rest.
    .sort((a, b) => byScore(a.score, b.score) || riskRank(a.risk) - riskRank(b.risk));
  const summary = summarizeDelinquentList(filtered);
  const offset = (page - 1) * limit;
  return { leads: filtered.slice(offset, offset + limit), total: summary.total, summary };
}

/** Pure: the summary the list's tiles show, over every row of the list. */
function summarizeDelinquentList(rows: DelinquentLeadRow[]): DelinquentListSummary {
  const equities = rows
    .map((r) => r.equityPercent)
    .filter((e): e is number => e !== null);
  return {
    total: rows.length,
    critical: rows.filter((r) => r.risk === "critical").length,
    avgEquityPercent: equities.length > 0
      ? Math.round(equities.reduce((a, b) => a + b, 0) / equities.length)
      : null,
    withEquity: equities.length,
  };
}

// ORG FIRST, matching `storage.getLead(orgId, id)`. These two took the same
// two numbers in opposite orders under the same name, which the compiler cannot
// distinguish — reaching for the wrong one silently reads another tenant's row.
//
// It maps its own row. It used to re-read the top 200 of the list and search
// that, so any lead ranked below 200 answered 404 although it existed.
async function getLead(orgId: number, id: number): Promise<DelinquentLeadRow | null> {
  const [row] = await db
    .select(LEAD_ROW_COLUMNS)
    .from(leads)
    .where(and(
      eq(leads.id, id),
      eq(leads.organizationId, orgId),
      sql`${leads.tags} @> ${JSON.stringify([TAX_DELINQUENT_TAG])}::jsonb`,
      isNull(leads.deletedAt),
    ))
    .limit(1);
  return row ? mapLeadToDelinquentRow(row) : null;
}

// There is no "add to outreach" here. The old addToOutreach set the lead's
// status to "contacted" — a status claiming contact that never happened — and
// the page toasted "Lead added to outreach sequence" when no sequence existed.
// Outreach to these owners runs from the lead record and the mail composer.

// Namespace export for route consumption
export const taxDelinquentPipeline = {
  processTaxDelinquentImport,
  listDelinquentLeads,
  summarizeDelinquentList,
  getLead,
  // importFromCounty: scraper-driven pipeline. Wired in TD-6 (PDF OCR
  // + per-county scraper roster). For now, leave as a no-op rather than
  // pretending we have the data — same honesty as the rest of TD-1. The
  // route refuses on `available: false` rather than reporting an import.
  async importFromCounty(_opts: { organizationId: number; stateCode?: string; county?: string; limit?: number }) {
    return {
      available: false as const,
      imported: 0,
      errors: 0,
      message:
        "County import is not available: no per-county scraper exists, so nothing was imported. Upload the county's delinquency list as a CSV instead (POST /api/leads/import/tax-delinquent).",
    };
  },
};
