/**
 * tracerfyDncProvider — real DNC / litigator scrub adapter for the dncScrub seam.
 *
 * VENDOR SELECTED 2026-12-09: Tracerfy (Tom, main chat). The 2026-07-29 pick
 * (Searchbug) never produced an account — its signup was blocked at every
 * automated route and abandoned 2026-12-08; 1Lookup ($99/mo, card up front)
 * and DNCScrub ($219/mo, no free tier) were rejected on their signup facts.
 * Tracerfy is pay-as-you-go with no subscription and no card to start, which
 * matches the launch-volume rationale in docs/company/dnc-vendor-comparison.md.
 * The Searchbug adapter stays registered; selecting between vendors remains a
 * `DNC_SCRUB_PROVIDER` config change, exactly as the seam was designed.
 *
 * API (verified 2026-12-09 against Tracerfy's published OpenAPI 3.1.0 docs,
 * https://www.tracerfy.com/skip-tracing-api-documentation/, and against the
 * free mock sandbox at https://mock.tracerfy.com, which mirrors the live API):
 *
 *   POST {TRACERFY_API_BASE_URL}/v2/api/dnc/lookup/
 *       Authorization: Bearer <TRACERFY_API_KEY>
 *       Content-Type: application/json
 *       { "phone": "4805551234" }
 *
 *   Response (one object per lookup):
 *     {
 *       "phone": "4805551234", "hit": true,
 *       "national_dnc": true, "state_dnc": true, "state_dnc_list": ["PA"],
 *       "litigator": false, "is_clean": false, "credits_deducted": 5,
 *       "meta": { "request_id": "...", "timestamp": "...", "api_version": "..." }
 *     }
 *
 * WHY THE LOOKUP ENDPOINT, NOT THE BATCH SCRUB: the seam's contract is a
 * synchronous per-number verdict (`scrub(phoneLast10)`), evaluated inline at
 * the SMS send choke point. Tracerfy's batch Scrub (POST /v2/api/dnc/scrub/)
 * is asynchronous (start → poll a queue → download a results CSV), which
 * cannot answer a send that is happening now. The Lookup endpoint is the
 * synchronous per-number check (5 credits/number live vs the Scrub's
 * 1 credit/number — the price of a real-time verdict; revisit if a batch
 * pre-scrub of campaign lists is ever built as its own path).
 *
 * MOCK-VERIFIED CORRECTIONS to the pre-build doc summary (2026-12-09 probes
 * against https://mock.tracerfy.com, OpenAPI fetched first-hand):
 *   • The mock serves the batch Scrub ONLY at /v1/api/dnc/scrub/ (no /v2
 *     Scrub path) and the queue poll ONLY at GET /v1/api/dnc/queue/{id};
 *     both /v2 poll variants return 404. (This adapter uses neither.)
 *   • The v2 Lookup accepts a single { "phone": "..." } object only — the
 *     documented array forms are rejected by the mock ("Missing 'phone'
 *     field"). We only ever send one number, so this does not bind us.
 *   • Error bodies are { "error": "..." } (validation) or
 *     { "detail": "..." } (auth) — never a verdict shape.
 *
 * MAPPING ONTO THE SEAM'S VERDICTS
 * ────────────────────────────────
 *   litigator == true                       → `litigator`   (always blocked)
 *   national_dnc or state_dnc == true       → `dnc_listed`  (blocked w/o consent)
 *   all flags false and is_clean == true    → `clean`
 *   anything else                           → `error` (= NOT CHECKED)
 *
 *   The vendor flags outrank `is_clean`: a body claiming is_clean=true while
 *   also flagging a list is contradictory, and the flags are the conservative
 *   read. The inverse contradiction (is_clean=false with NO flag set) names
 *   no list we can act on, so it is `error`, not a block — a block must be
 *   able to say which list it came from (`listSource` carries the raw flags:
 *   FED and/or the state codes, verbatim, into `dnc_scrub_results`).
 *
 * WHAT THIS ADAPTER WILL NEVER DO
 * ───────────────────────────────
 * Return `clean` for a number it did not actually get a verdict on. No key, a
 * non-200 (401 bad token / 402 no credits / 429 / 5xx), a malformed body, a
 * missing verdict field, a timeout — every one resolves to `error`, which the
 * gate treats as "unverifiable" and fails CLOSED for lead-matched marketing
 * traffic. A number that could not be checked is not a number that passed.
 */

import { logger } from "../../utils/logger";
import type { DncScrubOutcome, DncScrubProvider } from "./dncScrub";

/** API key (secret — the dashboard's Account Settings → API & Integrations value). */
export const TRACERFY_API_KEY_ENV = "TRACERFY_API_KEY";
/** Base URL override (not secret). Staging points this at the free mock sandbox. */
export const TRACERFY_API_BASE_URL_ENV = "TRACERFY_API_BASE_URL";

/** Documented production host. The mock sandbox is https://mock.tracerfy.com. */
export const TRACERFY_DEFAULT_BASE_URL = "https://tracerfy.com";

/** Synchronous per-number DNC lookup (v2). */
export const TRACERFY_LOOKUP_PATH = "/v2/api/dnc/lookup/";

const DEFAULT_TIMEOUT_MS = 8000;

type ProviderVerdict = Omit<DncScrubOutcome, "provider" | "fromCache">;

/** An honest "not checked" verdict. Never cached, never opens the gate. */
function unavailable(reason: string): ProviderVerdict {
  return { status: "error", listSource: null, reason };
}

function readApiKey(): string | null {
  const key = (process.env[TRACERFY_API_KEY_ENV] || "").trim();
  return key ? key : null;
}

/**
 * Base URL from env, defaulting to the production host. Trailing slashes are
 * stripped so the composed URL is stable in tests and logs. An operator who
 * points this anywhere other than tracerfy.com / mock.tracerfy.com owns that
 * choice — the value comes from server config, never from request input.
 */
export function tracerfyBaseUrl(): string {
  const raw = (process.env[TRACERFY_API_BASE_URL_ENV] || "").trim();
  return (raw || TRACERFY_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function buildTracerfyLookupUrl(): string {
  return `${tracerfyBaseUrl()}${TRACERFY_LOOKUP_PATH}`;
}

function timeoutMs(): number {
  const parsed = Number.parseInt(process.env.TRACERFY_TIMEOUT_MS || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function asStateList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

/**
 * Pure mapper over a parsed Tracerfy lookup body → seam verdict. Exported so
 * the mapping is unit-testable without touching the network.
 */
export function mapTracerfyLookupResponse(body: unknown): ProviderVerdict {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return unavailable("Tracerfy returned a non-object body — number NOT checked");
  }
  const record = body as Record<string, unknown>;

  // Documented failure shapes: { "error": "..." } for validation failures,
  // { "detail": "..." } for auth failures. Neither carries verdict fields,
  // but name them explicitly so the reason is honest if the shape drifts.
  if (typeof record.error === "string" && record.error.trim() !== "") {
    return unavailable(`Tracerfy returned an error body (${record.error.trim()}) — number NOT checked`);
  }
  if (typeof record.detail === "string" && record.detail.trim() !== "") {
    return unavailable(`Tracerfy returned a detail body (${record.detail.trim()}) — number NOT checked`);
  }

  const nationalDnc = record.national_dnc;
  const stateDnc = record.state_dnc;
  const litigator = record.litigator;
  const isClean = record.is_clean;

  // Every verdict field is mandatory and boolean. A missing or mistyped one
  // means we do not know — and "do not know" is never "clean".
  if (
    typeof nationalDnc !== "boolean" ||
    typeof stateDnc !== "boolean" ||
    typeof litigator !== "boolean" ||
    typeof isClean !== "boolean"
  ) {
    return unavailable(
      "Tracerfy response was missing one or more verdict fields (national_dnc / state_dnc / litigator / is_clean) — number NOT checked",
    );
  }

  // Litigator first: it outranks everything and consent cannot override it.
  if (litigator) {
    return {
      status: "litigator",
      listSource: "tracerfy-litigator",
      reason: "flagged as a known TCPA litigator by Tracerfy",
    };
  }

  const lists: string[] = [];
  if (nationalDnc) lists.push("FED");
  if (stateDnc) {
    const states = asStateList(record.state_dnc_list);
    lists.push(...(states.length > 0 ? states : ["STATE"]));
  }
  if (lists.length > 0) {
    return {
      status: "dnc_listed",
      listSource: `tracerfy-dnc:${lists.join(",")}`,
      reason: `on DNC list(s): ${lists.join(", ")}`,
    };
  }

  if (!isClean) {
    // is_clean=false with no list flag set names no list we can act on —
    // a contradiction, not a verdict.
    return unavailable(
      "Tracerfy reported is_clean=false with no DNC/litigator flag set — number NOT checked",
    );
  }

  return { status: "clean", listSource: "tracerfy", reason: "not DNC-listed; not a known litigator" };
}

export const tracerfyDncProvider: DncScrubProvider = {
  name: "tracerfy",

  isConfigured(): boolean {
    return readApiKey() !== null;
  },

  async scrub(phoneLast10: string): Promise<ProviderVerdict> {
    const apiKey = readApiKey();
    if (!apiKey) {
      // No key provisioned. Say so plainly — do NOT pretend the number cleared.
      logger.warn("[tracerfyDnc] API key absent — returning UNAVAILABLE (not clean)", {
        metadata: { required: [TRACERFY_API_KEY_ENV], __pii_safe: true },
      });
      return unavailable(
        `Tracerfy API key not configured (${TRACERFY_API_KEY_ENV}) — number NOT checked`,
      );
    }

    let response: Response;
    try {
      response = await fetch(buildTracerfyLookupUrl(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ phone: phoneLast10 }),
        signal: AbortSignal.timeout(timeoutMs()),
      });
    } catch (err) {
      logger.error(
        "[tracerfyDnc] request failed — returning UNAVAILABLE (not clean)",
        err instanceof Error ? err : undefined,
        { metadata: { __pii_safe: true } },
      );
      return unavailable("Tracerfy request failed (network/timeout) — number NOT checked");
    }

    if (!response.ok) {
      // 401 (bad token), 402 (no credits on the live host), 429, 5xx — all
      // mean the same thing to the gate: this number was NOT checked.
      logger.error("[tracerfyDnc] non-OK response — returning UNAVAILABLE (not clean)", undefined, {
        metadata: { statusCode: response.status, __pii_safe: true },
      });
      return unavailable(`Tracerfy HTTP ${response.status} — number NOT checked`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (err) {
      logger.error(
        "[tracerfyDnc] response was not valid JSON — returning UNAVAILABLE (not clean)",
        err instanceof Error ? err : undefined,
        { metadata: { __pii_safe: true } },
      );
      return unavailable("Tracerfy response was not valid JSON — number NOT checked");
    }

    const verdict = mapTracerfyLookupResponse(body);
    if (verdict.status === "error") {
      logger.warn("[tracerfyDnc] unusable response — returning UNAVAILABLE (not clean)", {
        metadata: { reason: verdict.reason, __pii_safe: true },
      });
    }
    return verdict;
  },
};
