import { db } from "../db";
import { storage } from "../storage";
import { leads, activityLog } from "@shared/schema";
import { eq, and, ilike } from "drizzle-orm";
import type { Lead } from "@shared/schema";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { leadHasOptedOut, leadHasStoppedMail, hasWrittenSmsConsent, INBOUND_TEXT_OPT_OUT_KINDS, optOutCameFromInboundText } from "./leadContactability";

// ─── TCPA QUIET-HOURS NOTE ────────────────────────────────────────────────────
// TCPA § 64.1200(c)(1) and most state mini-TCPAs require contact between
// 8:00 AM and 9:00 PM in the *recipient's* local time. The recipient's
// location is NOT reliably inferable from a phone number — a 503 area
// code could belong to a Portland resident or someone who kept their
// Oregon mobile number after relocating to Miami. The only correct
// source for quiet-hours math is `leads.timezone` (an IANA zone) set
// from explicit user signal (address, profile, IP-geolocation at
// signup). The area-code fallback below is a *defensive* heuristic for
// leads with no timezone on file — when in doubt, it skews toward
// blocking (we use the wider envelope, treating ambiguity as "do not
// send").
//
// THAT SENTENCE WAS ASPIRATIONAL UNTIL 2026-08-18. The code took the
// Eastern default and applied ONE 8–21 window to it, so an unmapped area
// code was cleared at 08:30 Eastern while the recipient might be at
// 05:30 Pacific — the opposite of a wider envelope, on the exact path
// §64.1200(c)(1) governs. It is implemented now: an INFERRED zone must
// satisfy the window in every continental extreme, and `resolveZoneForPhone`
// reports whether the zone was known so the guess is never mistaken for a
// fact. 907 and 808 were also unmapped and are now known zones.
//
// TODO: add `timezone` column to `leads` (IANA, e.g. "America/Chicago")
// and call `isWithinQuietHoursForLead(lead, now)` from every send site.
// Area-code inference is preserved only as a last-resort fallback.
// ─────────────────────────────────────────────────────────────────────────────

export interface TcpaConsentResult {
  allowed: boolean;
  reason?: string;
  blockedChannels: ('email' | 'sms' | 'direct_mail' | 'phone')[];
}

export interface TcpaCheckResult {
  canEmail: boolean;
  canSms: boolean;
  canCall: boolean;
  canDirectMail: boolean;
  blocked: boolean;
  reason?: string;
}

// TCPA quiet hours: 8 AM – 9 PM in the recipient's local timezone.
//
// Primary: when the lead has an IANA zone on file (`leads.timezone`),
//   compute the current wall-clock hour in *that* zone via
//   Intl.DateTimeFormat — this is the only DST-correct path.
// Fallback: area-code → IANA-zone lookup. Plaintiff-side experts will
//   point out that area codes are unreliable post-LNP (Local Number
//   Portability, 2003), but it's better than nothing for unknown leads.
//   We pick a representative IANA zone per area code so Intl handles
//   DST automatically.
//
// Data corrections in this revision:
//   * 253 (Tacoma WA) was Pacific in original — now America/Los_Angeles.
//   * 503 (Portland OR) was incorrectly marked Pacific in original
//     code but grouped under the "Central" comment block — now
//     America/Los_Angeles, comment removed.
//   * 670 (Saipan / Northern Marianas) and 671 (Guam) were grouped
//     under "Mountain" — both are ChST (UTC+10, no DST). Now
//     Pacific/Saipan + Pacific/Guam.
//   * 506 (New Brunswick CA) and 787/340 (PR/USVI) were grouped wrong
//     — corrected to America/Halifax / America/Puerto_Rico /
//     America/St_Thomas.
//   * Several area codes lived under a comment block whose UTC range
//     contradicted their actual offset. The comment blocks are gone;
//     IANA zones carry the truth.
const AREA_CODE_TZ: Record<string, string> = {
  // Eastern Time (US)
  '201': 'America/New_York', '202': 'America/New_York', '203': 'America/New_York',
  '207': 'America/New_York', '212': 'America/New_York', '215': 'America/New_York',
  '216': 'America/New_York', '217': 'America/Chicago',  '218': 'America/Chicago',
  '219': 'America/Chicago',  '224': 'America/Chicago',  '225': 'America/Chicago',
  '229': 'America/New_York', '231': 'America/Detroit',  '234': 'America/New_York',
  '239': 'America/New_York', '240': 'America/New_York', '248': 'America/Detroit',
  '251': 'America/Chicago',  '252': 'America/New_York', '253': 'America/Los_Angeles',
  '256': 'America/Chicago',  '267': 'America/New_York', '269': 'America/Detroit',
  '270': 'America/Chicago',  '272': 'America/New_York', '276': 'America/New_York',
  '301': 'America/New_York', '302': 'America/New_York', '304': 'America/New_York',
  '305': 'America/New_York', '309': 'America/Chicago',  '310': 'America/Los_Angeles',
  '312': 'America/Chicago',  '313': 'America/Detroit',  '315': 'America/New_York',
  '317': 'America/Indiana/Indianapolis', '318': 'America/Chicago',
  '319': 'America/Chicago',  '320': 'America/Chicago',  '321': 'America/New_York',
  '323': 'America/Los_Angeles', '325': 'America/Chicago', '330': 'America/New_York',
  '331': 'America/Chicago',  '332': 'America/New_York', '334': 'America/Chicago',
  '336': 'America/New_York', '337': 'America/Chicago',  '339': 'America/New_York',
  '340': 'America/St_Thomas', // USVI — Atlantic, no DST
  '346': 'America/Chicago',  '347': 'America/New_York', '351': 'America/New_York',
  '352': 'America/New_York', '361': 'America/Chicago',  '364': 'America/Chicago',
  '380': 'America/New_York', '385': 'America/Denver',   '386': 'America/New_York',
  '401': 'America/New_York', '404': 'America/New_York', '405': 'America/Chicago',
  '406': 'America/Denver',   '407': 'America/New_York', '408': 'America/Los_Angeles',
  '409': 'America/Chicago',  '410': 'America/New_York', '412': 'America/New_York',
  '413': 'America/New_York', '414': 'America/Chicago',  '415': 'America/Los_Angeles',
  '417': 'America/Chicago',  '419': 'America/New_York', '423': 'America/New_York',
  '424': 'America/Los_Angeles', '425': 'America/Los_Angeles',
  '430': 'America/Chicago',  '432': 'America/Chicago',  '434': 'America/New_York',
  '435': 'America/Denver',   '440': 'America/New_York', '442': 'America/Los_Angeles',
  '443': 'America/New_York', '458': 'America/Los_Angeles', '463': 'America/Indiana/Indianapolis',
  '469': 'America/Chicago',  '470': 'America/New_York', '475': 'America/New_York',
  '478': 'America/New_York', '479': 'America/Chicago',  '480': 'America/Phoenix',
  '484': 'America/New_York',
  '501': 'America/Chicago',  '502': 'America/New_York', '503': 'America/Los_Angeles',
  '504': 'America/Chicago',  '505': 'America/Denver',
  '506': 'America/Halifax',  // New Brunswick CA — Atlantic with DST
  '507': 'America/Chicago',  '508': 'America/New_York', '509': 'America/Los_Angeles',
  '510': 'America/Los_Angeles', '512': 'America/Chicago', '513': 'America/New_York',
  '515': 'America/Chicago',  '516': 'America/New_York', '517': 'America/Detroit',
  '518': 'America/New_York', '520': 'America/Phoenix',  '530': 'America/Los_Angeles',
  '531': 'America/Chicago',  '534': 'America/Chicago',  '539': 'America/Chicago',
  '540': 'America/New_York', '541': 'America/Los_Angeles', '551': 'America/New_York',
  '557': 'America/Chicago',  '559': 'America/Los_Angeles', '561': 'America/New_York',
  '562': 'America/Los_Angeles', '563': 'America/Chicago', '564': 'America/Los_Angeles',
  '567': 'America/New_York', '570': 'America/New_York', '571': 'America/New_York',
  '573': 'America/Chicago',  '574': 'America/Indiana/Indianapolis',
  '575': 'America/Denver',   '580': 'America/Chicago',  '585': 'America/New_York',
  '586': 'America/Detroit',
  '601': 'America/Chicago',  '602': 'America/Phoenix',  '603': 'America/New_York',
  '605': 'America/Chicago',  '606': 'America/New_York', '607': 'America/New_York',
  '608': 'America/Chicago',  '609': 'America/New_York', '610': 'America/New_York',
  '612': 'America/Chicago',  '614': 'America/New_York', '615': 'America/Chicago',
  '616': 'America/Detroit',  '617': 'America/New_York', '618': 'America/Chicago',
  '619': 'America/Los_Angeles', '620': 'America/Chicago', '623': 'America/Phoenix',
  '626': 'America/Los_Angeles', '628': 'America/Los_Angeles', '629': 'America/Chicago',
  '630': 'America/Chicago',  '631': 'America/New_York', '636': 'America/Chicago',
  '641': 'America/Chicago',  '646': 'America/New_York', '650': 'America/Los_Angeles',
  '651': 'America/Chicago',  '657': 'America/Los_Angeles', '659': 'America/Chicago',
  '660': 'America/Chicago',  '661': 'America/Los_Angeles', '662': 'America/Chicago',
  '667': 'America/New_York', '669': 'America/Los_Angeles',
  '670': 'Pacific/Saipan',   // Northern Mariana Islands — ChST UTC+10, no DST
  '671': 'Pacific/Guam',     // Guam — ChST UTC+10, no DST
  '678': 'America/New_York', '679': 'America/Detroit',
  '701': 'America/Chicago',  '702': 'America/Los_Angeles', '703': 'America/New_York',
  '704': 'America/New_York', '706': 'America/New_York', '707': 'America/Los_Angeles',
  '708': 'America/Chicago',  '712': 'America/Chicago',  '713': 'America/Chicago',
  '714': 'America/Los_Angeles', '715': 'America/Chicago', '716': 'America/New_York',
  '717': 'America/New_York', '718': 'America/New_York', '719': 'America/Denver',
  '720': 'America/Denver',   '724': 'America/New_York', '725': 'America/Los_Angeles',
  '726': 'America/Chicago',  '727': 'America/New_York', '731': 'America/Chicago',
  '732': 'America/New_York', '734': 'America/Detroit',  '737': 'America/Chicago',
  '740': 'America/New_York', '747': 'America/Los_Angeles', '754': 'America/New_York',
  '757': 'America/New_York', '760': 'America/Los_Angeles', '762': 'America/New_York',
  '763': 'America/Chicago',  '765': 'America/Indiana/Indianapolis',
  '769': 'America/Chicago',  '770': 'America/New_York', '772': 'America/New_York',
  '773': 'America/Chicago',  '774': 'America/New_York', '775': 'America/Los_Angeles',
  '779': 'America/Chicago',  '781': 'America/New_York', '785': 'America/Chicago',
  '786': 'America/New_York',
  '787': 'America/Puerto_Rico', // PR — Atlantic, no DST
  // Added 2026-08-18. Both are single-zone and unambiguous, and both were
  // falling through to the Eastern guess — which puts 8 AM Eastern at 4 AM in
  // Anchorage and 2 AM in Honolulu.
  '907': 'America/Anchorage', // AK
  '808': 'Pacific/Honolulu', // HI — no DST
};

/**
 * The continental extremes. When the recipient's zone is INFERRED rather than
 * known, the send must be inside the calling window in BOTH — that is the
 * "wider envelope, treat ambiguity as do-not-send" this file's header promises.
 *
 * Deliberately continental: 907 and 808 are mapped above, so an Alaska or
 * Hawaii number resolves to a KNOWN zone and is never guessed. Widening the
 * envelope to Honolulu for every unknown number would collapse the permitted
 * window to a few hours for recipients who are almost certainly continental.
 */
const GUESS_ENVELOPE_ZONES = ['America/New_York', 'America/Los_Angeles'] as const;

/**
 * Resolve a zone AND say whether it is known or guessed.
 *
 * `getZoneForPhone` returned `AREA_CODE_TZ[areaCode] ?? 'America/New_York'`, so
 * its answer meant BOTH "this recipient's zone" and "we had no idea and picked
 * the easternmost continental zone" — and every caller read the second as the
 * first. On a TCPA path that is not a cosmetic ambiguity: measured, at 12:30
 * UTC New York is 08:30 (permitted) while Los Angeles is 05:30, so an unknown
 * area code was cleared to send to someone who may be asleep, in violation of
 * §64.1200(c)(1).
 */
export function resolveZoneForPhone(
  phoneNumber: string,
): { zone: string; inferred: boolean } {
  const digits = phoneNumber.replace(/\D/g, '');
  // Strip country code if present
  const local = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
  const areaCode = local.slice(0, 3);
  const known = AREA_CODE_TZ[areaCode];
  return known
    ? { zone: known, inferred: false }
    : { zone: 'America/New_York', inferred: true };
}

/**
 * Compute current wall-clock hour & minute for an IANA zone. Uses
 * Intl.DateTimeFormat so DST transitions are honored (this is the only
 * correct way — manually adding a fixed UTC offset is broken twice a year).
 */
function getLocalHourInZone(zone: string, now: Date = clock.now()): { hour: number; minute: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).formatToParts(now);
    const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '0';
    const minutePart = parts.find((p) => p.type === 'minute')?.value ?? '0';
    // Intl with hour12:false can emit "24" at midnight in some locales — normalize.
    let hour = Number(hourPart);
    if (hour === 24) hour = 0;
    return { hour, minute: Number(minutePart) };
  } catch (err) {
    logger.warn(`[TCPA] Unknown IANA zone "${zone}" — defaulting to America/New_York`);
    return getLocalHourInZone('America/New_York', now);
  }
}

/**
 * Check if current time is within TCPA-compliant calling hours
 * (8 AM – 9 PM local time of recipient).
 *
 * Primary path: pass an explicit IANA zone via the second argument when
 * the lead has `leads.timezone` set — this is the only legally defensible
 * source of truth. The fall-back area-code lookup is best-effort.
 */
export function isWithinQuietHours(
  phoneNumber: string,
  recipientZone?: string | null,
): { blocked: boolean; reason?: string; zone: string } {
  // An explicit lead zone is KNOWN; anything else may be a guess.
  const resolved = recipientZone
    ? { zone: recipientZone, inferred: false }
    : resolveZoneForPhone(phoneNumber);
  const zone = resolved.zone;

  // WHEN THE ZONE IS A GUESS, USE THE WIDER ENVELOPE.
  //
  // This file's header promises exactly that — "when in doubt, it skews toward
  // blocking (we use the wider envelope, treating ambiguity as 'do not
  // send')" — and the code did not do it: it took the Eastern default and
  // applied a single 8–21 window, clearing 08:30 Eastern while the recipient
  // might be at 05:30 Pacific. The stated safety property was not implemented.
  if (resolved.inferred) {
    for (const envelopeZone of GUESS_ENVELOPE_ZONES) {
      const t = getLocalHourInZone(envelopeZone);
      const local = t.hour + t.minute / 60;
      if (local < 8 || local >= 21) {
        return {
          blocked: true,
          zone,
          reason:
            `TCPA quiet hours: the recipient's timezone is UNKNOWN (area code not ` +
            `mapped), so the send must be inside 8 AM–9 PM in every continental ` +
            `zone. It is ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} ` +
            `in ${envelopeZone}. Set leads.timezone to send on the recipient's own clock.`,
        };
      }
    }
    return { blocked: false, zone };
  }

  const { hour, minute } = getLocalHourInZone(zone);
  const localTime = hour + minute / 60;

  if (localTime < 8 || localTime >= 21) {
    return {
      blocked: true,
      zone,
      reason: `TCPA quiet hours: cannot contact before 8 AM or after 9 PM recipient local time (${zone}). Current local time: ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}.`,
    };
  }
  return { blocked: false, zone };
}

/**
 * Lead-aware quiet-hours check. Prefers the lead's explicit IANA zone if
 * present; otherwise falls back to area-code inference. Use this from
 * every send site that has the lead object in hand.
 */
export function isWithinQuietHoursForLead(
  lead: Pick<Lead, 'phone'> & { timezone?: string | null },
  phoneOverride?: string,
): { blocked: boolean; reason?: string; zone: string } {
  const phone = phoneOverride ?? lead.phone ?? '';
  return isWithinQuietHours(phone, lead.timezone ?? null);
}

// STOP keywords per CTIA/TCPA guidelines
const STOP_KEYWORDS = new Set([
  'stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout', 'opt-out',
  // FCC 2024 revocation order (47 CFR 64.1200(a)(10)) lists "revoke" among the
  // words that revoke consent per se.
  'revoke',
]);

// ─── RE-SUBSCRIBE: START / UNSTOP only — never a bare YES ────────────────────
// Twilio's Advanced Opt-Out (and the carriers) treat START, YES and UNSTOP as
// opt-in keywords: when a number that sent STOP later texts YES, Twilio lifts
// its own block on that sender. AcreOS deliberately does NOT follow it on YES:
//
//   - "Yes" is the most common reply a seller sends to anything ("Yes, still
//     own it", "yes call me"). Read as re-consent it turned an ordinary answer
//     into tcpaConsent=true — and into a re-subscribe of a lead who had said
//     STOP, on a word they did not send in answer to any opt-in prompt.
//   - Our own opt-out confirmation says "Reply START to re-subscribe", so the
//     re-subscribe we offer is START; honouring only what we offered is the
//     clear, affirmative re-consent the TCPA asks for.
//   - Being STRICTER than the carrier is always consistent with it: Twilio
//     lifting its block only means a send would no longer be refused at the
//     carrier; AcreOS still refusing to send cannot violate anything. The
//     reverse (re-subscribing where the carrier still blocks) would be the
//     inconsistent direction.
//
// So a bare YES is detected as 'carrier_opt_in': it is RECORDED (the carrier
// will have unblocked the number, and a later reviewer needs to see why sends
// now reach Twilio), it is stored as an ordinary reply, and it changes no
// consent. Only START / UNSTOP (and the explicit OPTIN) re-subscribe.
const START_KEYWORDS = new Set(['start', 'unstop', 'optin', 'opt-in']);
const CARRIER_ONLY_OPT_IN_KEYWORDS = new Set(['yes']);

// ─── NATURAL-LANGUAGE OPT-OUT ────────────────────────────────────────────────
// The FCC's 2024 revocation rule lets a consumer revoke consent "by any
// reasonable means", and a reply like "please stop texting me" is plainly
// one. Matching only a message that IS a keyword missed it entirely.
//
// The bias is deliberate: a wrongly honoured opt-out costs one lead; a missed
// one costs $500–$1,500 per subsequent text. Patterns are phrase-level (never
// a bare "stop" inside a sentence) so ordinary land talk — "stop by Friday?",
// "can't stop thinking about selling" — stays a conversation.
//
// Decisions on the ambiguous cases (pinned in tcpaNaturalLanguageOptOut.test.ts):
//   - "Don't call me after 5" → OPT-OUT. A request to limit contact is a
//     partial revocation; honouring it globally is the conservative reading.
//   - "Stop. Not selling" / "STOP please" → OPT-OUT. A clause that is
//     nothing but a STOP keyword (plus politeness) is the keyword.
//   - "How do I unsubscribe?" → OPT-OUT. Asking how to leave is leaving.
//   - "Wrong number" → OPT-OUT. Whoever this is never consented.
//   - "Not interested" → NOT an opt-out on its own. It is a price/terms answer
//     ("not interested at that price") far more often than a revocation, and
//     the FCC treats non-keyword wording as a question of fact. The operator
//     sees it in the inbox like any other reply.
//   - "No" / "no thanks" → NOT an opt-out, for the same reason.
const NL_OPT_OUT_PATTERNS: RegExp[] = [
  // stop / quit / cease + a contact verb
  /\b(stop|quit|cease)\s+(texting|txting|texing|messaging|msging|contacting|calling|sending|emailing|mailing|bothering|harass(ing)?|spamming|hitting me up)\b/,
  /\b(stop|quit)\s+(text|txt|message|msg|contact|call|email)\s*(ing)?\s+(me|us|this number)\b/,
  // remove / take off / delete
  /\bremove\s+(me|us|my\s+(number|name|info|information|phone|contact))\b/,
  /\btake\s+(me|us|my\s+(number|name|info))\s+off\b/,
  /\b(delete|lose|erase)\s+(my\s+(number|name|info|information|contact)|this\s+number)\b/,
  /\b(put|add)\s+(me|us|my number)\s+(on|to)\s+(your|the)\s+(do\s+not|dnc|don'?t)\b/,
  // unsubscribe / opt out in any position
  /\bun-?subscribe\b/,
  /\bopt\s*-?\s*(me\s+)?out\b/,
  /\brevoke\b/,
  // do not / don't contact
  /\bdo\s+not\s+(contact|text|txt|message|msg|call|email|e-mail)\b/,
  /\b(don'?t|dont|never)\s+(ever\s+)?(contact|text|txt|message|msg|call|email|e-mail)\s+(me|us|this number)\b/,
  /\bno\s+more\s+(texts?|txts?|messages?|msgs?|calls?|emails?|contact)\b/,
  /\bdnc\b/,
  /\bleave\s+(me|us)\s+alone\b/,
  /\bwrong\s+(number|person|guy|lady)\b/,
  // Found by the market twin's generated replies (2026-10-07):
  /\bcease\s+(all\s+)?(contact|communications?)\b/,
  // Identity denials — "wrong number" by another wording; whoever this is
  // never consented, and a deceased owner's number may be reassigned.
  /^not\s+me\b/,
  /^this\s+(isn'?t|is\s+not)\s+[a-z]+$/,
  /\bnever\s+heard\s+of\b/,
  /\b(passed\s+away|is\s+deceased|has\s+died)\b/,
  /\bi\s+(don'?t|do\s+not)\s+own\s+(any|this|that|the)\s+(land|property|lot|parcel|acres?)\b/,
  /\bnew\s+number\b/,
];

/** A clause that is nothing but a STOP keyword plus politeness ("stop please", "STOP!!"). */
const POLITE_WORDS = new Set(['please', 'pls', 'plz', 'now', 'it', 'thanks', 'thank', 'you', 'thx', 'ty', 'already', 'asap']);

function normalizeForPhrases(messageBody: string): string {
  return messageBody
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Clause-level keyword: "Stop. I'm not selling." / "STOP please". */
export function hasStopClause(messageBody: string): boolean {
  return messageBody.split(/[.!?,;:\n\r]+/).some((clause) => {
    const content = normalizeForPhrases(clause).split(' ').filter((w) => w && !POLITE_WORDS.has(w));
    return content.length === 1 && STOP_KEYWORDS.has(content[0]);
  });
}

/**
 * True when a free-text inbound message revokes consent ("please stop
 * texting me", "remove me from your list", "wrong number"). Conservative by
 * design — see the decision list above.
 */
function detectNaturalLanguageOptOut(messageBody: string): boolean {
  if (!messageBody) return false;
  if (hasStopClause(messageBody)) return true;
  const text = normalizeForPhrases(messageBody);
  return NL_OPT_OUT_PATTERNS.some((re) => re.test(text));
}

export type OptSignal = 'opt_out' | 'opt_in' | 'carrier_opt_in';

/**
 * Detect if an inbound SMS is an opt-out or opt-in signal.
 *   - 'opt_out'        — a STOP keyword, or natural-language revocation;
 *   - 'opt_in'         — START / UNSTOP / OPTIN (re-subscribes);
 *   - 'carrier_opt_in' — a bare YES: the carrier re-subscribes, AcreOS only records it;
 *   - null             — an ordinary message.
 */
export function detectOptKeyword(messageBody: string): OptSignal | null {
  const normalized = messageBody.trim().toLowerCase().replace(/[^a-z-]/g, '');
  if (STOP_KEYWORDS.has(normalized)) return 'opt_out';
  if (START_KEYWORDS.has(normalized)) return 'opt_in';
  if (CARRIER_ONLY_OPT_IN_KEYWORDS.has(normalized)) return 'carrier_opt_in';
  if (detectNaturalLanguageOptOut(messageBody)) return 'opt_out';
  return null;
}

/**
 * Process an inbound SMS opt-out/opt-in for a lead.
 * Updates doNotContact / tcpaConsent accordingly and logs to audit trail.
 */
export async function processOptKeyword(
  organizationId: number,
  phone: string,
  messageBody: string,
  messageSid: string
): Promise<{ action: OptSignal | 'none'; leadId?: number }> {
  const action = detectOptKeyword(messageBody);
  if (!action) return { action: 'none' };

  if (action === 'carrier_opt_in') {
    // Recorded, never applied: see the RE-SUBSCRIBE note above. Only leads
    // that are currently opted out get the record — for anyone else "yes" is
    // just an answer.
    const opted = (await storage.findLeadsByPhoneLast10(organizationId, phone, { includeDeleted: true }))
      .filter((l) => leadHasOptedOut(l));
    for (const lead of opted) {
      await db.insert(activityLog).values({
        organizationId,
        entityType: 'lead',
        entityId: lead.id,
        action: 'tcpa_carrier_opt_in_not_applied',
        description:
          'Lead replied YES after opting out. The carrier treats YES as re-subscribe; AcreOS does not — ' +
          'the lead stays do-not-contact until they reply START or UNSTOP.',
        metadata: { messageSid, phone, keyword: messageBody.trim(), inboundText: messageBody, channel: 'sms' },
      });
    }
    return { action, leadId: opted[0]?.id };
  }

  // EVERY lead at this number (DEFECT-0104): a STOP from a number two leads
  // share must revoke both, and a START must not re-consent a row the
  // sender never meant. Soft-deleted rows included — a restored lead must
  // come back with the revocation already on it.
  const matches = await storage.findLeadsByPhoneLast10(organizationId, phone, { includeDeleted: true });
  if (matches.length === 0) return { action };

  for (const matched of matches) {
    await applyOptKeywordToLead(organizationId, matched, action, phone, messageBody, messageSid);
  }
  return { action, leadId: matches[0].id };
}

function optOutKind(messageBody: string): string {
  const normalized = messageBody.trim().toLowerCase().replace(/[^a-z-]/g, '');
  return STOP_KEYWORDS.has(normalized) ? INBOUND_TEXT_OPT_OUT_KINDS[0] : INBOUND_TEXT_OPT_OUT_KINDS[1];
}

async function applyOptKeywordToLead(
  organizationId: number,
  matched: Lead,
  action: 'opt_out' | 'opt_in',
  phone: string,
  messageBody: string,
  messageSid: string,
): Promise<void> {
  const now = clock.now();
  if (action === 'opt_out') {
    await db
      .update(leads)
      .set({
        doNotContact: true,
        tcpaConsent: false,
        optOutDate: now,
        optOutReason: `${optOutKind(messageBody)}: "${messageBody.trim()}" (${messageSid})`,
        updatedAt: now,
      })
      .where(and(eq(leads.id, matched.id), eq(leads.organizationId, organizationId)));

    await db.insert(activityLog).values({
      organizationId,
      entityType: 'lead',
      entityId: matched.id,
      action: 'tcpa_opt_out',
      metadata: { messageSid, phone, keyword: messageBody.trim(), inboundText: messageBody, channel: 'sms', detection: STOP_KEYWORDS.has(messageBody.trim().toLowerCase().replace(/[^a-z-]/g, '')) ? 'keyword' : 'natural_language', revokedChannels: ['sms','email','phone','direct_mail'] },
    });
    try {
      const { recordConsentRevoked } = await import('./consentEvents');
      await recordConsentRevoked({
        organizationId,
        leadId: matched.id,
        channels: ['sms', 'email', 'phone', 'direct_mail'],
        source: 'inbound_stop',
        inboundMessageText: messageBody,
        inboundMessageSid: messageSid,
        inboundFromPhone: phone,
        recordedBy: 'tcpa_opt_keyword',
      });
    } catch { /* best-effort */ }
    logger.info(`[TCPA] Lead ${matched.id} opted OUT via ${optOutKind(messageBody)}`);
  } else {
    // START reverses what this number's own STOP did, and nothing more (sends
    // audit SND-2). It used to clear do-not-contact on EVERY lead at the
    // number and stamp each one `sms_double_optin` — written consent, so a
    // cold-textable lead — from one keyword, whoever had set the opt-out.
    //  - A lead that has not opted out: a START is not a grant; nothing changes.
    //  - An opt-out an inbound text did not make (operator do-not-contact,
    //    import DNC flag, owner opt-out): not lifted; recorded as not applied.
    //  - An opt-out this number's text made: lifted. The STOP set tcpaConsent
    //    false and left consentSource alone, so the consent restored is the
    //    one on record before it — a lead with no recorded source gets none,
    //    and no source is invented.
    if (!leadHasOptedOut(matched)) return;
    if (!optOutCameFromInboundText(matched.optOutReason)) {
      await db.insert(activityLog).values({
        organizationId,
        entityType: 'lead',
        entityId: matched.id,
        action: 'tcpa_opt_in_not_applied',
        description:
          'Lead replied with an opt-in keyword, but their do-not-contact was not set by a text from this number, ' +
          'so a text cannot lift it. It stays until whoever set it clears it.',
        metadata: { messageSid, phone, keyword: messageBody.trim(), inboundText: messageBody, channel: 'sms', optOutReason: matched.optOutReason ?? null },
      });
      logger.info(`[TCPA] Lead ${matched.id} START not applied: opt-out was not made by an inbound text`);
      return;
    }
    const restoredSource = matched.consentSource && matched.consentSource.trim() !== '' ? matched.consentSource : null;
    await db
      .update(leads)
      // Clears BOTH opt-out flags: clearing doNotContact alone left optOutDate
      // set, and every opt-out check (leadHasOptedOut) still read the lead as
      // opted out.
      .set({ doNotContact: false, optOutDate: null, optOutReason: null, tcpaConsent: restoredSource !== null, updatedAt: now })
      .where(and(eq(leads.id, matched.id), eq(leads.organizationId, organizationId)));

    await db.insert(activityLog).values({
      organizationId,
      entityType: 'lead',
      entityId: matched.id,
      action: 'tcpa_opt_in',
      metadata: { messageSid, phone, keyword: messageBody.trim(), inboundText: messageBody, channel: 'sms', restoredConsentSource: restoredSource },
    });
    try {
      // The re-subscribe itself, as its own source: it is not a double opt-in
      // and not written consent. One row per channel the STOP had suspended.
      const { recordConsentGranted, TCPA_CONSENT_CHANNELS } = await import('./consentEvents');
      await recordConsentGranted({
        organizationId,
        leadId: matched.id,
        channels: TCPA_CONSENT_CHANNELS,
        source: 'inbound_start',
        consentText: `Inbound re-subscribe keyword: "${messageBody.trim()}" (SID ${messageSid}); consent on record restored: ${restoredSource ?? 'none'}`,
        checkboxChecked: null,
        recordedBy: 'tcpa_opt_keyword',
        metadata: { fromPhone: phone, inboundText: messageBody, restoredConsentSource: restoredSource },
      });
    } catch { /* best-effort */ }
    logger.info(`[TCPA] Lead ${matched.id} re-subscribed via "${messageBody.trim()}" (consent restored: ${restoredSource ?? 'none'})`);
  }
}

/**
 * The opt-out flags are REQUIRED here, both of them: a caller that builds a
 * partial lead must carry `optOutDate` too, or this reads an opted-out lead as
 * contactable (it read `doNotContact` alone until 2026-10; see
 * leadContactability.ts).
 *
 * `consentSource` decides `canSms`: it is hasWrittenSmsConsent (founder
 * decision 2026-10-20 #1), the predicate the prospecting gate tcpaGateForSms
 * runs. It is optional only because omitting it FAILS CLOSED — a caller that
 * drops the source reads the lead as not textable, never as textable — so
 * pass it whenever SMS is the question.
 */
export type ConsentFlags = Pick<Lead, 'tcpaConsent' | 'doNotContact' | 'optOutDate' | 'mailOptOutDate'> & Partial<Pick<Lead, 'consentSource'>>;

export function checkTcpaConsentFromLead(lead: ConsentFlags): TcpaCheckResult {
  if (leadHasOptedOut(lead)) {
    return {
      canEmail: false,
      canSms: false,
      canCall: false,
      canDirectMail: false,
      blocked: true,
      reason: "Lead has opted out of all communications (do not contact / opt-out on file)",
    };
  }

  // They may have asked for no letters and nothing else.
  const canDirectMail = !leadHasStoppedMail(lead);

  // EMAIL IS NOT GATED ON TCPA CONSENT (founder decision 2026-10-20 #2).
  // `tcpaConsent` is consent to be TEXTED or CALLED (47 U.S.C. § 227). Email
  // runs on the CAN-SPAM opt-out model: reachable unless the person opted
  // out — the do-not-contact / opt-out check above — or is on the email
  // suppression list, which emailService enforces at its send chokepoint
  // (filterSuppressed) along with the unsubscribe footer. This used to
  // return canEmail: false here, so every imported lead was unreachable by
  // email until someone ticked a box about texting.
  if (!lead.tcpaConsent) {
    return {
      canEmail: true,
      canSms: false,
      canCall: false,
      canDirectMail,
      blocked: false,
      reason: "No TCPA consent on record — SMS and phone calls blocked. Email (opt-out list enforced at send) and direct mail allowed.",
    };
  }

  // A TCPA grant licenses a CALL; a TEXT needs the grant to be WRITTEN
  // (founder decision 2026-10-20 #1). Same predicate as tcpaGateForSms, so
  // every reader of canSms (Pax reachability, canSendViaChannel, campaign
  // pre-filters) agrees with the gate that actually sends.
  if (!hasWrittenSmsConsent(lead)) {
    return {
      canEmail: true,
      canSms: false,
      canCall: true,
      canDirectMail,
      blocked: false,
      reason: `TCPA consent on record is not written (source: ${lead.consentSource ?? "unknown"}) — a text needs prior express written consent. Calls, email and direct mail allowed.`,
    };
  }

  return {
    canEmail: true,
    canSms: true,
    canCall: true,
    canDirectMail,
    blocked: false,
  };
}

export async function checkTcpaConsent(leadId: number, organizationId: number): Promise<TcpaCheckResult> {
  const lead = await storage.getLead(organizationId, leadId);

  if (!lead) {
    return {
      canEmail: false,
      canSms: false,
      canCall: false,
      canDirectMail: false,
      blocked: true,
      reason: "Lead not found",
    };
  }

  return checkTcpaConsentFromLead(lead);
}

/**
 * Full TCPA gate for SMS: checks consent + quiet hours.
 * Returns { allowed, reason } — gate at the send site.
 */
// WRITTEN_SMS_CONSENT_SOURCES / hasWrittenSmsConsent / writtenSmsConsentSql
// live in leadContactability.ts (no storage import, so the light readers —
// autonomy guardrails, autopilot hands, Pax counts — can share them) and are
// re-exported here, where the gate that enforces them lives.
export { WRITTEN_SMS_CONSENT_SOURCES, hasWrittenSmsConsent, writtenSmsConsentSql } from "./leadContactability";

/**
 * The PROSPECTING (cold) text gate: written consent + not opted out + quiet
 * hours. sendOrgSMS's "prospecting" purpose calls this for every lead at the
 * number; servicing and reply texts have their own lawful bases and do not.
 */
export async function tcpaGateForSms(
  leadId: number,
  organizationId: number,
  phoneNumber: string
): Promise<{ allowed: boolean; reason?: string }> {
  const consent = await checkTcpaConsent(leadId, organizationId);
  if (!consent.canSms) {
    return { allowed: false, reason: consent.reason };
  }
  // Prefer the lead's explicit IANA zone over area-code inference — the
  // leads.timezone column landed with roadmap W1.5 (migration 0190).
  const lead = await storage.getLead(organizationId, leadId).catch(() => null);
  if (!lead || !hasWrittenSmsConsent(lead)) {
    return {
      allowed: false,
      reason: `No written consent on record (source: ${lead?.consentSource ?? "unknown"}) — a cold text needs prior express written consent`,
    };
  }
  const recipientZone = lead?.timezone ?? null;
  const quietHours = isWithinQuietHours(phoneNumber, recipientZone ?? null);
  if (quietHours.blocked) {
    return { allowed: false, reason: quietHours.reason };
  }
  return { allowed: true };
}

export function canSendViaChannel(
  lead: ConsentFlags,
  channel: 'email' | 'sms' | 'direct_mail' | 'phone'
): { allowed: boolean; reason?: string } {
  const consent = checkTcpaConsentFromLead(lead);

  switch (channel) {
    case 'email':
      return consent.canEmail
        ? { allowed: true }
        : { allowed: false, reason: consent.reason };
    case 'sms':
      return consent.canSms
        ? { allowed: true }
        : { allowed: false, reason: consent.reason || "TCPA consent required for SMS" };
    case 'phone':
      return consent.canCall
        ? { allowed: true }
        : { allowed: false, reason: consent.reason || "TCPA consent required for phone calls" };
    case 'direct_mail':
      return consent.canDirectMail
        ? { allowed: true }
        : { allowed: false, reason: consent.blocked ? consent.reason : "They asked for no more letters" };
    default:
      return { allowed: false, reason: "Unknown channel" };
  }
}

/**
 * A lead can be mailed only with a complete postal address. The direct-mail
 * send path and Pax's lead-reachability read both ask this one predicate.
 */
export function hasCompleteMailingAddress<T extends Pick<Lead, 'address' | 'city' | 'state' | 'zip'>>(
  lead: T,
): lead is T & { address: string; city: string; state: string; zip: string } {
  return Boolean(lead.address && lead.city && lead.state && lead.zip);
}

export function requiresTcpaConsent(channel: 'email' | 'sms' | 'direct_mail' | 'phone'): boolean {
  return channel === 'sms' || channel === 'phone';
}
