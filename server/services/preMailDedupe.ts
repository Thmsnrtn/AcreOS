/**
 * Pre-Mail Dedupe Scanner — Tom Hsiao / Lens 36 fix
 *
 * Runs before any Lob send to keep land investors from accidentally
 * mailing letters to:
 *   1. their own owned parcels (lead.address ↔ properties.address)
 *   2. recipients they mailed in the last 90 days (returns are still
 *      attribution-tagged to the prior touch — don't waste postage)
 *   3. addresses that came back returned-to-sender on any prior piece
 *   4. anyone flagged do_not_contact / opted out
 *
 * Returns the filtered set + a per-bucket breakdown so the UI can show
 * the investor exactly which leads were skipped and why. No more silent
 * "letter to my own parcel" moments.
 */
import { db } from "../db";
import {
  leads,
  mailingOrderPieces,
  mailingOrders,
  mailShipmentPieces,
  mailShipments,
  properties,
  TEST_MAIL_PIECE_STATUS,
} from "@shared/schema";
import { and, eq, inArray, gte, isNotNull, isNull, notInArray } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { leadHasStoppedMail } from "./leadContactability";

/**
 * Pieces that never reached a mailbox, so they are not a recent mailing.
 * An UNCONFIRMED piece (the provider's answer was lost) is deliberately not
 * here: it may have been printed, and a second letter cannot be recalled. Nor
 * is one still waiting in a campaign mailing that is going out now.
 */
const NOT_MAILED_PIECE_STATUSES = ["failed", TEST_MAIL_PIECE_STATUS, "suppressed"];

/** Composer mailings that never left. Cancelling one leaves its pieces "pending", so the mailing itself is asked. */
const NOT_MAILED_SHIPMENT_STATUSES = ["cancelled", "failed"];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * THE rule for "mailed recently": leads with a piece that went out (or may
 * have) since `since`. The two mail tables are the campaign's
 * (`mailing_order_pieces`) and the Outreach composer's
 * (`mail_shipment_pieces`); the composer and the campaign both ask here. A
 * composer mailing still in its hold counts, so the same person is not mailed
 * twice in the half hour before it leaves.
 */
export async function leadsMailedSince(organizationId: number, since: Date): Promise<Set<number>> {
  const [campaign, composer] = await Promise.all([
    db
      .selectDistinct({ leadId: mailingOrderPieces.leadId })
      .from(mailingOrderPieces)
      .innerJoin(mailingOrders, eq(mailingOrderPieces.mailingOrderId, mailingOrders.id))
      .where(and(
        eq(mailingOrders.organizationId, organizationId),
        isNotNull(mailingOrderPieces.leadId),
        gte(mailingOrderPieces.createdAt, since),
        notInArray(mailingOrderPieces.status, NOT_MAILED_PIECE_STATUSES),
      )),
    db
      .selectDistinct({ leadId: mailShipmentPieces.leadId })
      .from(mailShipmentPieces)
      .innerJoin(mailShipments, eq(mailShipmentPieces.shipmentId, mailShipments.id))
      .where(and(
        eq(mailShipments.organizationId, organizationId),
        eq(mailShipmentPieces.organizationId, organizationId),
        isNotNull(mailShipmentPieces.leadId),
        gte(mailShipmentPieces.createdAt, since),
        notInArray(mailShipmentPieces.status, NOT_MAILED_PIECE_STATUSES),
        notInArray(mailShipments.status, NOT_MAILED_SHIPMENT_STATUSES),
      )),
  ]);
  return new Set([...campaign, ...composer].map((p) => p.leadId).filter((id): id is number => id !== null));
}

/** Addresses the post office returned a piece from since `since`, in either mail table. */
async function returnedAddressKeysSince(organizationId: number, since: Date): Promise<Set<string>> {
  const [campaign, composer] = await Promise.all([
    db
      .select({ address: mailingOrderPieces.recipientAddressLine1, zip: mailingOrderPieces.recipientZipCode })
      .from(mailingOrderPieces)
      .innerJoin(mailingOrders, eq(mailingOrderPieces.mailingOrderId, mailingOrders.id))
      .where(and(
        eq(mailingOrders.organizationId, organizationId),
        eq(mailingOrderPieces.status, "returned"),
        gte(mailingOrderPieces.createdAt, since),
      )),
    db
      .select({ address: mailShipmentPieces.addressLine1, zip: mailShipmentPieces.zip })
      .from(mailShipmentPieces)
      .where(and(
        eq(mailShipmentPieces.organizationId, organizationId),
        eq(mailShipmentPieces.status, "returned"),
        gte(mailShipmentPieces.createdAt, since),
      )),
  ]);
  return new Set(
    [...campaign, ...composer].filter((r) => r.address).map((r) => `${normalizeAddress(r.address)}|${normalizeAddress(r.zip)}`),
  );
}

export interface PreMailDedupeInput {
  organizationId: number;
  leadIds: number[];
  /** Skip leads mailed within this many days (default 90). */
  recentMailWindowDays?: number;
}

export interface DedupedLead {
  id: number;
  firstName: string | null;
  lastName: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

export interface PreMailDedupeResult {
  acceptedLeads: DedupedLead[];
  skipped: {
    ownedParcel: DedupedLead[];
    recentlyMailed: DedupedLead[];
    returnedMail: DedupedLead[];
    doNotContact: DedupedLead[];
    missingAddress: DedupedLead[];
  };
  totals: {
    input: number;
    accepted: number;
    skipped: number;
  };
}

function normalizeAddress(a?: string | null): string {
  if (!a) return "";
  return a
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function runPreMailDedupe(
  input: PreMailDedupeInput,
): Promise<PreMailDedupeResult> {
  const { organizationId, leadIds, recentMailWindowDays = 90 } = input;

  if (leadIds.length === 0) {
    return {
      acceptedLeads: [],
      skipped: { ownedParcel: [], recentlyMailed: [], returnedMail: [], doNotContact: [], missingAddress: [] },
      totals: { input: 0, accepted: 0, skipped: 0 },
    };
  }

  // 1. Load the lead universe (org-scoped — never cross-tenant)
  const candidateRows = await db
    .select({
      id: leads.id,
      firstName: leads.firstName,
      lastName: leads.lastName,
      address: leads.address,
      city: leads.city,
      state: leads.state,
      zip: leads.zip,
      doNotContact: leads.doNotContact,
      optOutDate: leads.optOutDate,
      mailOptOutDate: leads.mailOptOutDate,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), inArray(leads.id, leadIds), isNull(leads.deletedAt)));

  const skippedDnc: DedupedLead[] = [];
  const skippedMissing: DedupedLead[] = [];
  const survivors: DedupedLead[] = [];

  for (const row of candidateRows) {
    const dl: DedupedLead = {
      id: row.id,
      firstName: row.firstName,
      lastName: row.lastName,
      address: row.address,
      city: row.city,
      state: row.state,
      zip: row.zip,
    };
    if (leadHasStoppedMail(row)) {
      skippedDnc.push(dl);
      continue;
    }
    if (!row.address || !row.city || !row.state || !row.zip) {
      skippedMissing.push(dl);
      continue;
    }
    survivors.push(dl);
  }

  if (survivors.length === 0) {
    const skipped =
      skippedDnc.length + skippedMissing.length;
    return {
      acceptedLeads: [],
      skipped: { ownedParcel: [], recentlyMailed: [], returnedMail: [], doNotContact: skippedDnc, missingAddress: skippedMissing },
      totals: { input: leadIds.length, accepted: 0, skipped },
    };
  }

  // 2. Pull owned parcels (status = owned/listed/sold) for this org, build
  //    a normalized address set. Anyone in the lead set whose mailing
  //    address matches a parcel we hold is skipped.
  let ownedAddressKeys = new Set<string>();
  try {
    const ownedRows = await db
      .select({ address: properties.address, city: properties.city, zip: properties.zip })
      .from(properties)
      .where(and(
        eq(properties.organizationId, organizationId),
        inArray(properties.status, ["owned", "listed", "sold"]),
      ));
    for (const p of ownedRows) {
      if (p.address) {
        ownedAddressKeys.add(`${normalizeAddress(p.address)}|${normalizeAddress(p.zip)}`);
      }
    }
  } catch (err) {
    logger.warn("[PreMailDedupe] owned-parcel lookup failed (non-fatal)", err instanceof Error ? err : undefined);
  }

  // 3. Pull mail pieces sent in the last N days for this org so we can
  //    skip re-mails inside the cooldown window.
  const since = new Date(clock.nowMs() - recentMailWindowDays * DAY_MS);
  let recentMailedLeadIds = new Set<number>();
  let returnedAddressKeys = new Set<string>();
  try {
    recentMailedLeadIds = await leadsMailedSince(organizationId, since);
    // Returned-mail lookup — broader window (the address is bad regardless of
    // when it returned). One year is the right horizon for USPS DPV churn.
    returnedAddressKeys = await returnedAddressKeysSince(organizationId, new Date(clock.nowMs() - 365 * DAY_MS));
  } catch (err) {
    logger.warn("[PreMailDedupe] mail history lookup failed (non-fatal)", err instanceof Error ? err : undefined);
  }

  // 4. Bucket each survivor
  const acceptedLeads: DedupedLead[] = [];
  const skippedOwned: DedupedLead[] = [];
  const skippedRecent: DedupedLead[] = [];
  const skippedReturned: DedupedLead[] = [];

  for (const lead of survivors) {
    const key = `${normalizeAddress(lead.address)}|${normalizeAddress(lead.zip)}`;
    if (ownedAddressKeys.has(key)) {
      skippedOwned.push(lead);
      continue;
    }
    if (returnedAddressKeys.has(key)) {
      skippedReturned.push(lead);
      continue;
    }
    if (recentMailedLeadIds.has(lead.id)) {
      skippedRecent.push(lead);
      continue;
    }
    acceptedLeads.push(lead);
  }

  const skippedTotal =
    skippedOwned.length +
    skippedRecent.length +
    skippedReturned.length +
    skippedDnc.length +
    skippedMissing.length;

  return {
    acceptedLeads,
    skipped: {
      ownedParcel: skippedOwned,
      recentlyMailed: skippedRecent,
      returnedMail: skippedReturned,
      doNotContact: skippedDnc,
      missingAddress: skippedMissing,
    },
    totals: {
      input: leadIds.length,
      accepted: acceptedLeads.length,
      skipped: skippedTotal,
    },
  };
}
