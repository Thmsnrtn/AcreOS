/**
 * Has this organization's lead at this email address opted out?
 *
 * Sends audit SND-1 (#1099): the counterparty email chokepoint checked the
 * suppression list and the platform owner opt-out, but never the lead's own
 * opt-out — and a STOP reply or an operator's do-not-contact writes the LEAD,
 * not the suppression list. So operator compose, Pax send_email and workflow
 * send_email reached a lead who had said stop. Email reachability is decided
 * by opt-outs and the suppression list, never by SMS consent (founder decision
 * 2026-10-20 #2); this is the opt-out half, read at the one place every
 * counterparty email passes through.
 *
 * Every lead at the address counts, soft-deleted rows included, the same
 * population an inbound STOP revokes (DEFECT-0104): a restored lead must not
 * become mailable because its opt-out sat on a deleted twin.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { leads } from "@shared/schema";
import { leadNotOptedOutSql } from "./leadContactability";

/**
 * "Pat <pat@example.com>" → "pat@example.com"; a bare address is trimmed and
 * lower-cased. The address is the LAST angle-bracketed part (a display name
 * may itself hold brackets). A linear scan, not a regex: `/<([^>]+)>/` was
 * quadratic on a long run of '<' in an address the caller supplies.
 */
function bareAddress(addr: string): string {
  const open = addr.lastIndexOf("<");
  const close = open >= 0 ? addr.indexOf(">", open + 1) : -1;
  return (close > open + 1 ? addr.slice(open + 1, close) : addr).trim().toLowerCase();
}

/**
 * True when any of the organization's leads at `address` has opted out.
 * Throws if the lookup fails: the caller refuses the send (fail closed).
 */
export async function leadAtAddressHasOptedOut(organizationId: number, address: string): Promise<boolean> {
  const needle = bareAddress(address);
  if (!needle) return false;
  const [hit] = await db
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, organizationId),
        sql`lower(trim(${leads.email})) = ${needle}`,
        sql`NOT ${leadNotOptedOutSql()}`,
      ),
    )
    .limit(1);
  return Boolean(hit);
}
