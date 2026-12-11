/**
 * T185 — Lead Enrichment Service
 *
 * Augments lead records with enriched data:
 * - Property ownership lookup from APN/address
 * - Email/phone validation scoring
 * - Social presence signals
 * - Ownership duration estimation (proxy for seller motivation)
 * - Property value context from AVM
 *
 * Enrichment is async. It writes the dedicated parcel columns on the lead
 * (propertyAddress, county, estimatedValue) and returns the full change set;
 * `leads` has no enrichment-data column, so nothing else is persisted.
 */

import { db } from "../db";
import { leads, properties, type Lead } from "@shared/schema";
import { eq, and } from "drizzle-orm";
import { clock } from "../utils/clock";
import { isEmailShape } from "@shared/security/emailShape";

interface EnrichmentData {
  emailValid?: boolean;
  emailDomain?: string;
  phoneFormatted?: string;
  phoneValid?: boolean;
  estimatedOwnershipYears?: number;
  propertyCount?: number;
  estimatedEquity?: number;
  enrichedAt: string;
  enrichmentVersion: number;
}

interface EnrichmentResult {
  leadId: number;
  changes: Partial<EnrichmentData>;
  enrichedAt: string;
}

const ENRICHMENT_VERSION = 1;

/**
 * Validate email format and domain
 */
export function validateEmail(email: string | null | undefined): { valid: boolean; domain?: string } {
  if (!email) return { valid: false };

  if (!isEmailShape(email)) return { valid: false };

  const domain = email.split("@")[1]?.toLowerCase();

  // Common free email domains (not necessarily invalid, but note them)
  const freeDomains = new Set(["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com", "aol.com"]);
  const isFreeDomain = freeDomains.has(domain || "");

  return { valid: true, domain, isFreeDomain } as any;
}

/**
 * Format and validate US phone number
 */
export function formatPhone(phone: string | null | undefined): { formatted: string | null; valid: boolean } {
  if (!phone) return { formatted: null, valid: false };

  // Strip all non-numeric
  const digits = phone.replace(/\D/g, "");

  // Handle 10 or 11 digit numbers
  let core = digits;
  if (digits.length === 11 && digits.startsWith("1")) {
    core = digits.substring(1);
  }

  if (core.length !== 10) return { formatted: null, valid: false };

  // Check for invalid area codes (000, 555-0100-0199 test numbers, etc.)
  const areaCode = parseInt(core.substring(0, 3));
  if (areaCode < 200 || areaCode === 555) return { formatted: null, valid: false };

  const formatted = `+1 (${core.substring(0, 3)}) ${core.substring(3, 6)}-${core.substring(6)}`;
  return { formatted, valid: true };
}

/**
 * Estimate ownership duration from property data
 */
export function estimateOwnershipYears(
  lastTransferDate: string | null | undefined,
  currentDate = clock.now()
): number | null {
  if (!lastTransferDate) return null;

  const transfer = new Date(lastTransferDate);
  if (isNaN(transfer.getTime())) return null;

  const diffMs = currentDate.getTime() - transfer.getTime();
  const years = diffMs / (1000 * 60 * 60 * 24 * 365.25);

  return Math.max(0, Math.round(years * 10) / 10);
}

/**
 * Calculate lead quality score based on contact completeness
 */
export function calculateContactCompleteness(lead: {
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  propertyAddress?: string | null;
}): number {
  let score = 0;
  const weights = {
    hasEmail: 25,
    hasPhone: 25,
    hasName: 20,
    hasAddress: 15,
    hasPropertyAddress: 15,
  };

  if (lead.email && lead.email.length > 3) score += weights.hasEmail;
  if (lead.phone && lead.phone.replace(/\D/g, "").length >= 10) score += weights.hasPhone;
  if (lead.firstName && lead.lastName) score += weights.hasName;
  else if (lead.firstName || lead.lastName) score += weights.hasName / 2;
  if (lead.address) score += weights.hasAddress;
  if (lead.propertyAddress) score += weights.hasPropertyAddress;

  return Math.min(100, score);
}

/** The lead does not exist in the caller's organization (→ 404, not 500). */
export class LeadNotFoundForEnrichmentError extends Error {
  readonly code = "LEAD_NOT_FOUND";
  constructor(readonly leadId: number) {
    super(`Lead ${leadId} not found`);
    this.name = "LeadNotFoundForEnrichmentError";
  }
}

/**
 * Enrich a single lead with available data
 */
/**
 * ORG FIRST — deliberately, and this argument order is load-bearing.
 *
 * `propertyEnrichment.ts` also exports an `enrichLead`, and it takes
 * `(organizationId, leadId, …)`. Two identically-named functions in one
 * codebase whose first two parameters are both `number` and in OPPOSITE order
 * is a silent swap waiting for the first person who reaches for the wrong
 * import — the compiler cannot object, because both slots take a number.
 *
 * This session found two live bugs of exactly that shape:
 * `suggestOfferRange(leadId, propertyId)` against `(propertyId, signals)`, and
 * `resolveAlert(alertId, resolution)` against `(organizationId, alertId)`.
 * Neither was caught by tsc; both were found by reading argument lists.
 *
 * Org-first is the house convention (`storage.getLead`, `complianceAI`,
 * `leadQualification`, `writingStyle`, `marketWatchlist`, `predictIntent`), so
 * aligning to it removes the inversion rather than adding a third order.
 */
export async function enrichLead(organizationId: number, leadId: number): Promise<EnrichmentResult> {
  const [lead] = await db.select().from(leads)
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

  if (!lead) throw new LeadNotFoundForEnrichmentError(leadId);

  const changes: Partial<EnrichmentData> = {};

  // Validate email
  if (lead.email) {
    const emailValidation = validateEmail(lead.email);
    changes.emailValid = emailValidation.valid;
    changes.emailDomain = emailValidation.domain;
  }

  // Validate/format phone
  if (lead.phone) {
    const phoneValidation = formatPhone(lead.phone);
    changes.phoneValid = phoneValidation.valid;
    if (phoneValidation.formatted) {
      changes.phoneFormatted = phoneValidation.formatted;
    }
  }

  // Parcel/ownership columns inherited from a matched property-of-record
  // (county GIS / Regrid data already landed on the property). Only set when
  // the lead doesn't already carry the value.
  const parcelCols: {
    propertyAddress?: string;
    county?: string;
    estimatedValue?: string;
  } = {};
  if (lead.address) {
    const orgProperties = await db.select().from(properties)
      .where(eq(properties.organizationId, organizationId))
      .limit(10);

    const matchingProps = orgProperties.filter(p =>
      p.address?.toLowerCase().includes(lead.address!.toLowerCase().substring(0, 10))
    );

    if (matchingProps.length > 0) {
      changes.propertyCount = matchingProps.length;
      const prop = matchingProps[0];
      if (!lead.propertyAddress && prop.address) parcelCols.propertyAddress = prop.address;
      if (!lead.county && prop.county) parcelCols.county = prop.county;
      if (!lead.estimatedValue && prop.assessedValue != null) parcelCols.estimatedValue = String(prop.assessedValue);
    }
  }

  changes.enrichedAt = clock.now().toISOString();
  changes.enrichmentVersion = ENRICHMENT_VERSION;

  // Persist the dedicated parcel columns. (This used to also write an
  // `enrichmentData` blob through an untyped cast; `leads` has no such column,
  // Drizzle dropped the key, and the merged blob was never stored.)

  // Org-scoped like the read above: the write must not be able to reach a row
  // the read would not have returned.
  await db.update(leads)
    .set({ ...parcelCols, updatedAt: clock.now() })
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

  return {
    leadId,
    changes,
    enrichedAt: changes.enrichedAt,
  };
}

/**
 * Batch enrich multiple leads
 */
export async function batchEnrichLeads(
  leadIds: number[],
  organizationId: number
): Promise<{ enriched: number; errors: number; results: EnrichmentResult[] }> {
  const results: EnrichmentResult[] = [];
  let errors = 0;

  for (const id of leadIds) {
    try {
      // enrichLead is org-first; pinned by tests/unit/enrichmentRefusesWithoutCoordinates.test.ts.
      const result = await enrichLead(organizationId, id);
      results.push(result);
    } catch (err) {
      errors++;
    }
  }

  return {
    enriched: results.length,
    errors,
    results,
  };
}
