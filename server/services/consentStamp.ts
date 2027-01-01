/**
 * Consent timestamps are stamped by the server, never accepted from a client.
 *
 * `leads.consent_date` is the TCPA evidence of WHEN consent was recorded. It
 * was a plain writable column of every lead create/update body
 * (insertLeadSchema), so a request could set `tcpaConsent: true` with any
 * `consentDate` it liked — backdated consent, or a consent date on a lead that
 * never consented. Only two paths stamped it themselves (the consent PATCH and
 * SMS double opt-in), both with a server clock.
 *
 * The rule, applied at the lead repository so every writer that goes through
 * it is covered (routes, bulk update, import, the public API, Pax tools):
 *   - a client-supplied `consentDate` is always discarded;
 *   - when a write GIVES consent, `consentDate` is the server's clock and
 *     `consentSource` is `admin_manual` — an operator's attestation (sends
 *     audit SND-3, below);
 *   - re-asserting consent on a lead that already has it keeps the original
 *     date and source (an edit is not a new grant);
 *   - a write that does not give consent carries no consent source;
 *   - consent belongs to the number it was given for: a write that changes the
 *     lead's phone takes the consent, its date and its source off the row
 *     unless the same write gives consent anew (2026-12-31).
 */
import { sql, type SQL } from "drizzle-orm";
import { leads } from "@shared/schema";
import type { ConsentSource } from "./consentEvents";
import { clock } from "../utils/clock";
import { phoneLast10 } from "@shared/phone/sameNumber";

/**
 * The grant sources a CALLER may name: only the operator's attestation.
 *
 * Sends audit SND-3 (#1099). This list used to include "website",
 * "phone_ivr" and "written", and the lead form offered them in a dropdown, so
 * an operator's tick was stored as WRITTEN consent and passed
 * `hasWrittenSmsConsent` — the gate for a prospecting text. The standing
 * founder decision (2026-10-20) is that an unevidenced manual tick is not
 * written consent. A request body naming any of them now records
 * `admin_manual`: the lead may be called, and is texted only once consent is
 * captured with evidence (today, the lead's own opt-in reply, recorded by the
 * inbound keyword handler as `sms_double_optin`). The method the operator
 * named is kept as evidence metadata on the grant's consent event, not as the
 * source. `sms_double_optin` and `inbound_stop` were never nameable: only the
 * inbound-SMS keyword handler records them.
 */
const CLIENT_GRANT_SOURCES: readonly ConsentSource[] = ["admin_manual"];

/**
 * Sources that describe a LIST, not the lead's own opt-in. An import never
 * grants consent (doctrine; constitution `imports-never-grant-consent`): a
 * write that names one of these as the source of a grant carries NO grant at
 * all. It is not downgraded to the default source — that would launder a
 * list flag into an operator attestation nobody made.
 */
export const LIST_LEVEL_SOURCES: ReadonlySet<string> = new Set([
  "imported",
  "import",
  "csv",
  "csv_import",
  "bulk_import",
  "list_vendor",
  "purchased_list",
  "migration",
]);

function namesListLevelSource(raw: unknown): boolean {
  return typeof raw === "string" && LIST_LEVEL_SOURCES.has(raw.trim().toLowerCase());
}

/** The one default for a grant whose caller named no (or no valid) source. */
export const DEFAULT_GRANT_SOURCE: ConsentSource = "admin_manual";

function normalizeConsentSource(raw: unknown, fallback: ConsentSource): ConsentSource {
  return typeof raw === "string" && (CLIENT_GRANT_SOURCES as readonly string[]).includes(raw)
    ? (raw as ConsentSource)
    : fallback;
}

type ConsentFields = {
  phone?: unknown;
  tcpaConsent?: unknown;
  consentDate?: unknown;
  consentSource?: unknown;
};

/** For an INSERT: there is no prior row, so a grant is always a new grant. */
export function stampConsentForInsert<T extends ConsentFields>(
  input: T,
  fallback: ConsentSource,
  now: Date = clock.now(),
): Omit<T, "consentDate" | "consentSource"> & { consentDate?: Date; consentSource?: ConsentSource } {
  const { consentDate: _clientDate, consentSource: rawSource, ...rest } = input;
  if (rest.tcpaConsent === true) {
    if (namesListLevelSource(rawSource)) {
      const { tcpaConsent: _refused, ...noGrant } = rest;
      return noGrant as typeof rest;
    }
    return { ...rest, consentDate: now, consentSource: normalizeConsentSource(rawSource, fallback) };
  }
  return rest;
}

/**
 * For a row that arrives through an IMPORT (CSV, migration, a list): whatever
 * the row says about consent is discarded. The lead lands with no consent, no
 * consent date and no consent source; do-not-contact is untouched (an import
 * may make a lead LESS contactable, never more).
 */
export function stripConsentForImport<T extends ConsentFields>(
  row: T,
): Omit<T, "tcpaConsent" | "consentDate" | "consentSource"> {
  const { tcpaConsent: _c, consentDate: _d, consentSource: _s, ...rest } = row;
  return rest;
}

/**
 * For an UPDATE: the stamp is SQL evaluated against the row being updated, so
 * an already-consented lead keeps its original date and source, and a lead
 * moving to consented gets the server's clock.
 *
 * A changed phone number is judged the same way, against the row: whoever
 * writes it (the lead form, the public API, a skip trace filling a blank, a
 * workflow, a merge), the consent on file was not given for the new number.
 * Kept, it made a number nobody had agreed to be reached on read as written
 * consent, with the old number's date as the evidence.
 */
export function stampConsentForUpdate<T extends ConsentFields>(
  updates: T,
  fallback: ConsentSource,
): Omit<T, "tcpaConsent" | "consentDate" | "consentSource"> & { tcpaConsent?: boolean | null | SQL; consentDate?: SQL; consentSource?: SQL } {
  const { tcpaConsent, consentDate: _clientDate, consentSource: rawSource, ...rest } = updates;
  const sameNumber = rest.phone === undefined
    ? sql`TRUE`
    : sql`right(${leads.phoneNormalized}, 10) = ${phoneLast10(rest.phone as string | null)}`;
  if (tcpaConsent === true && !namesListLevelSource(rawSource)) {
    const source = normalizeConsentSource(rawSource, fallback);
    return {
      ...rest,
      tcpaConsent: true,
      consentDate: sql`CASE WHEN ${sameNumber} AND ${leads.tcpaConsent} IS TRUE AND ${leads.consentDate} IS NOT NULL THEN ${leads.consentDate} ELSE now() END`,
      consentSource: sql`CASE WHEN ${sameNumber} AND ${leads.tcpaConsent} IS TRUE AND ${leads.consentSource} IS NOT NULL THEN ${leads.consentSource} ELSE ${source} END`,
    };
  }
  // Consent refused above (a list never gives it) is as if it was not sent.
  const said = tcpaConsent === true || tcpaConsent === undefined ? {} : { tcpaConsent: tcpaConsent as boolean | null };
  if (rest.phone === undefined) return { ...rest, ...said };
  return {
    ...rest,
    tcpaConsent: sql`CASE WHEN ${sameNumber} THEN ${leads.tcpaConsent} ELSE FALSE END`,
    // A source left behind would be read back as consent by a later START.
    consentDate: sql`CASE WHEN ${sameNumber} THEN ${leads.consentDate} END`,
    consentSource: sql`CASE WHEN ${sameNumber} THEN ${leads.consentSource} END`,
    ...said,
  };
}
