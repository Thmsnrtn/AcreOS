/**
 * Twilio identifiers that go into a request URL.
 *
 * Every Twilio call in this codebase builds its URL by interpolating an
 * Account SID (and, for number search, a country code) into a path on
 * api.twilio.com. The host is fixed, but the value is not: a SID or a country
 * carrying `/`, `..`, `?` or `#` re-aims the request at a different Twilio
 * resource under the caller's credentials. These shapes are Twilio's own, so a
 * value that fails them is refused before any request is built — never
 * escaped and sent anyway.
 */

/** A Twilio Account SID: "AC" followed by 32 hex characters. */
const ACCOUNT_SID_RE = /^AC[0-9a-f]{32}$/i;

/**
 * One path segment after the account: a Twilio resource name or SID, letters
 * and digits only, optionally ending in ".json" ("Messages", "SM0123….json",
 * "Local.json"). No "/", "..", "?", "#" or "%" can pass.
 */
const SEGMENT_RE = /^[A-Za-z0-9]+(?:\.json)?$/;

const TWILIO_ACCOUNTS_BASE = "https://api.twilio.com/2010-04-01/Accounts";

/** An ISO 3166-1 alpha-2 country code, as Twilio's AvailablePhoneNumbers takes it. */
const ISO_COUNTRY_RE = /^[A-Z]{2}$/;

export function isTwilioAccountSid(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_SID_RE.test(value);
}

/**
 * The ISO country code for a number search, upper-cased. Absent → `fallback`.
 * Anything that is not two letters → null (refuse; do not guess).
 */
export function twilioCountryCode(value: unknown, fallback = "US"): string | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return ISO_COUNTRY_RE.test(upper) ? upper : null;
}

/**
 * The ONE way to build a Twilio REST URL under an account.
 *
 *   twilioAccountUrl(sid)                              → …/Accounts/{sid}.json
 *   twilioAccountUrl(sid, "Messages.json")             → …/Accounts/{sid}/Messages.json
 *   twilioAccountUrl(sid, "Messages", `${id}.json`)    → …/Accounts/{sid}/Messages/{id}.json
 *
 * Throws, building nothing, when the SID or any segment is not a shape Twilio
 * uses. Query strings are the caller's, appended with encodeURIComponent or
 * URLSearchParams. `twilioUrlsAreBuiltOneWay.test.ts` fails on any Twilio
 * account URL assembled by hand anywhere else in server/ or shared/.
 */
export function twilioAccountUrl(accountSid: unknown, ...segments: string[]): string {
  if (!isTwilioAccountSid(accountSid)) {
    throw new Error("Twilio Account SID is not a valid SID (AC + 32 hex characters)");
  }
  for (const seg of segments) {
    if (!SEGMENT_RE.test(seg)) {
      throw new Error("Twilio URL segment is not a Twilio resource name or SID");
    }
  }
  return segments.length === 0
    ? `${TWILIO_ACCOUNTS_BASE}/${accountSid}.json`
    : `${TWILIO_ACCOUNTS_BASE}/${accountSid}/${segments.join("/")}`;
}
