/**
 * Session-token claim checks beyond signature and expiry: `nbf` (not before)
 * and `azp` (authorized party). G-1 internal review, founder ruling
 * 2026-12-10: built behind a flag, proven on staging first.
 *
 * Three places verify a Clerk session token:
 *   1. clerkMiddleware (server/routes.ts) — the primary verifier. It already
 *      enforces `nbf`; `azp` is enforced only when it is given
 *      `authorizedParties`, which primaryAuthorizedParties() supplies.
 *   2. hydrateUser's JWT fallback (server/auth/clerkAuth.ts) — a hand-written
 *      verifier that checked signature, `sub` and `exp` only.
 *   3. validateWsSession (server/websocket.ts) — the same hand-written shape.
 * The two hand-written verifiers call checkFallbackTokenClaims() with the
 * header segment they verified the signature over and the decoded payload.
 *
 * FLAG OFF (the default) IS TODAY'S BEHAVIOUR EXACTLY: primaryAuthorizedParties()
 * returns undefined, so clerkMiddleware is built with the same options as
 * before, and checkFallbackTokenClaims() accepts every token without reading
 * its header or payload. The flag exists because the auth path has caused a sign-in
 * outage before (2026-05-27): a wrong allow-list here rejects every session.
 *
 * FLAG ON mirrors @clerk/backend's own assertions, so the fallback cannot be
 * stricter or looser than the primary verifier on these two claims:
 *   - nbf: absent → accepted; not a number → rejected; later than now plus
 *     the clock tolerance → rejected (assertActivationClaim).
 *   - azp: with an empty allow-list nothing is checked; with a non-empty one,
 *     a missing or unlisted azp is rejected (assertAuthorizedPartiesClaim).
 *   - header `cat` (token category): checked FIRST, before any claim, as
 *     verifyToken does. Only the session-token and JWT-template categories
 *     are accepted; a missing, malformed or any other category (e.g. a
 *     machine token) is rejected. A header that does not parse is rejected.
 *     Founder ruling 2026-12-10 (option b): a separate follow-up to #1291,
 *     under the same flag.
 *
 * Environment:
 *   AUTH_TOKEN_CLAIM_CHECKS   "on" / "true" / "1" enables the checks.
 *   CLERK_AUTHORIZED_PARTIES  comma-separated origins (scheme + host, no
 *                             path), e.g. "https://app.acreos.io". Every
 *                             origin a user signs in from must be listed —
 *                             including any white-label custom domain — or
 *                             those sessions are rejected once the flag is on.
 */

type Env = Record<string, string | undefined>;

/**
 * The fallback verifiers tolerate 30 s of `exp` skew (clerkAuth.ts,
 * websocket.ts), so `nbf` gets the same tolerance in the other direction.
 */
const FALLBACK_CLOCK_SKEW_MS = 30 * 1000;

/**
 * Clerk's token categories (@clerk/backend src/tokens/jwtCategories.ts).
 * verifyToken accepts a session token or a JWT template and nothing else.
 */
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";
const JWT_TEMPLATE_CATEGORY = "cl_B7d4PD222AAA";

/** The header's `cat`, or `undefined` when the header does not parse to an object. */
function headerCategory(headerB64: string): { parsed: boolean; cat?: unknown } {
  try {
    const header: unknown = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    if (typeof header !== "object" || header === null || Array.isArray(header)) return { parsed: false };
    return { parsed: true, cat: (header as { cat?: unknown }).cat };
  } catch {
    return { parsed: false };
  }
}

function tokenClaimChecksEnabled(env: Env): boolean {
  return /^(1|true|on)$/i.test((env.AUTH_TOKEN_CLAIM_CHECKS ?? "").trim());
}

function authorizedPartiesFrom(env: Env): string[] {
  return (env.CLERK_AUTHORIZED_PARTIES ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

/**
 * The `authorizedParties` option for clerkMiddleware. Undefined when the flag
 * is off, or on with an empty list, so the middleware's options are exactly
 * what they were before this module existed.
 */
export function primaryAuthorizedParties(env: Env = process.env): string[] | undefined {
  if (!tokenClaimChecksEnabled(env)) return undefined;
  const parties = authorizedPartiesFrom(env);
  return parties.length > 0 ? parties : undefined;
}

export type TokenClaimVerdict =
  | { ok: true }
  | { ok: false; reason: "not_a_session_token" | "nbf_not_a_number" | "not_yet_valid" | "unauthorized_party" };

/**
 * Claim checks for the hand-written fallback verifiers. Call after the
 * signature, `sub` and `exp` checks have passed, with the SAME header segment
 * the signature was verified over. With the flag off nothing is read, not
 * even the header.
 */
export function checkFallbackTokenClaims(
  token: { headerB64: string; payload: { nbf?: unknown; azp?: unknown } },
  nowMs: number,
  env: Env = process.env,
): TokenClaimVerdict {
  if (!tokenClaimChecksEnabled(env)) return { ok: true };

  const header = headerCategory(token.headerB64);
  if (!header.parsed || (header.cat !== SESSION_TOKEN_CATEGORY && header.cat !== JWT_TEMPLATE_CATEGORY)) {
    return { ok: false, reason: "not_a_session_token" };
  }

  const { nbf, azp } = token.payload;
  if (nbf !== undefined) {
    if (typeof nbf !== "number") return { ok: false, reason: "nbf_not_a_number" };
    if (nbf * 1000 > nowMs + FALLBACK_CLOCK_SKEW_MS) return { ok: false, reason: "not_yet_valid" };
  }

  const parties = authorizedPartiesFrom(env);
  if (parties.length > 0 && (typeof azp !== "string" || !parties.includes(azp))) {
    return { ok: false, reason: "unauthorized_party" };
  }

  return { ok: true };
}
