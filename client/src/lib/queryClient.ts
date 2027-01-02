import { QueryClient, QueryCache, MutationCache, QueryFunction, type Query } from "@tanstack/react-query";
import { RequestFailedError } from "./fetch-honesty";
import { toast } from "@/hooks/use-toast";
import React from "react";
import { ToastAction } from "@/components/ui/toast";
import { getErrorMessage, getErrorTitle, shouldRetry, isAuthError, isThrottleError, retryAfterSecondsOf, retryWhen } from "@/lib/error-utils";
import { clientLogger } from "@/lib/clientLogger";
// Canonical 401-recovery Clerk-session touch. Aliased as
// `refreshSessionCookie` to preserve the historical call-site name in
// the three places this fires (fetchJsonArray, apiRequest 401 retry,
// query 401 retry). See client/src/lib/clerk-touch.ts.
import { touchClerkSession as refreshSessionCookie } from "@/lib/clerk-touch";
import { TIER_LIMITS, nextPaidTier as computeNextPaidTier, type SubscriptionTier, type TierLimits } from "@shared/billing/tier-limits";
import { TIER_PRICES_CENTS, type Tier } from "@shared/billing/tier-pricing";
import { usd } from "@/lib/format";
import { refusalFromBody, type RefusalView } from "@/lib/refusal";
import { dealsGoingNow } from "@/lib/deal-endings";

// Per-request timeout (ms). Short enough that a stalled endpoint
// surfaces as a retry-able error rather than a perpetual spinner; long
// enough that genuinely slow but successful requests (PDF generation,
// AI drafts, exports) still complete. Tune via env if needed.
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Standardized API error shape returned by the server.
 */
interface ApiErrorBody {
  error: string;
  message: string;
  details?: unknown;
  statusCode: number;
  /**
   * Optional KB deep-link populated by `Errors.*` helpers when the route
   * handler sets `docsSlug`. Surfaced in the failure toast as "Learn why".
   */
  docsUrl?: string;
}

/**
 * Custom error subclass that preserves the parsed server response so
 * downstream toast/error handlers can render the KB deep-link, structured
 * details, etc. The parent (Error) message is kept as
 * `"<status>: <message>"` for backwards compatibility with every
 * `error.message.includes("403")`-style check in the codebase.
 */
export class ApiError extends Error {
  status: number;
  body: ApiErrorBody | null;
  docsUrl?: string;
  /**
   * Set when the body is a refusal that names its own next step (a plan
   * limit, Pax credits, teammate seats — see `@/lib/refusal`). The global
   * query / mutation handlers toast it with that step instead of generic copy
   * (a background read stays silent, as for any other failure).
   */
  refusal: RefusalView | null;
  /**
   * Seconds the server asked the client to wait (`Retry-After`, else the gap to
   * `RateLimit-Reset` / `X-RateLimit-Reset`). Only ever set on a response that
   * carried one; never guessed.
   */
  retryAfterSeconds: number | null;
  constructor(status: number, message: string, body: ApiErrorBody | null, retryAfterSeconds: number | null = null) {
    super(`${status}: ${message}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.docsUrl = body?.docsUrl;
    this.refusal = refusalFromBody(body);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Seconds to wait, read from a response's rate-limit headers; null when it named none. */
export function retryAfterSecondsFrom(headers: Pick<Headers, "get"> | null | undefined, nowMs: number = Date.now()): number | null {
  if (!headers) return null;
  const direct = Number(headers.get("Retry-After"));
  if (Number.isFinite(direct) && direct > 0) return Math.ceil(direct);
  for (const name of ["RateLimit-Reset", "X-RateLimit-Reset"]) {
    const raw = Number(headers.get(name));
    if (!Number.isFinite(raw) || raw <= 0) continue;
    // Epoch seconds (the server's X-RateLimit-Reset) or a delta (the draft standard's RateLimit-Reset).
    const seconds = raw > 1e9 ? raw - nowMs / 1000 : raw;
    if (seconds > 0) return Math.ceil(seconds);
  }
  return null;
}

function toastRefusal(refusal: RefusalView): void {
  toast({
    title: refusal.title,
    description: refusal.description,
    variant: "destructive",
    action: React.createElement(
      ToastAction as any,
      {
        altText: refusal.action.label,
        onClick: () => {
          window.location.href = refusal.action.href;
        },
      },
      refusal.action.label,
    ) as any,
  });
}

/**
 * Lens 3 (Pricing Coherence) — translate a 429 limit-exceeded body into a
 * tier-specific upgrade-wall message that quotes the *real* diff between
 * the current and next-up tier. The server (`server/middleware/usageLimitGate.ts`)
 * sends a fully-resolved payload:
 *
 *   details = {
 *     resourceType, currentTier, currentCount, currentLimit,
 *     nextTier, nextTierLimit, nextTierMonthlyPriceCents, upgradeUrl
 *   }
 *
 * For back-compat with any older 429 source (the prior payload was
 * `{ tier, current, limit, resourceType }`) we ALSO accept the loose
 * shape and fill in the missing fields from `shared/billing/*`.
 */
interface LimitExceededDetails {
  // New (canonical) shape — emitted by usageLimitGate.ts
  resourceType?: keyof typeof TIER_LIMITS["free"] | string;
  currentTier?: SubscriptionTier | string;
  currentCount?: number;
  currentLimit?: number | null;
  nextTier?: SubscriptionTier | string | null;
  nextTierLimit?: number | null;
  nextTierMonthlyPriceCents?: number | null;
  upgradeUrl?: string;
  // Legacy shape — pre-Lens-3 callers
  current?: number;
  limit?: number;
  tier?: SubscriptionTier | string;
}

function resourceLabel(resourceType: string | undefined): string {
  if (!resourceType) return "this resource";
  if (resourceType === "ai_requests") return "Pax messages";
  if (resourceType in TIER_LIMITS.free) return resourceType;
  return resourceType.replace(/_/g, " ");
}

function tierDisplay(tier: string | null | undefined): string {
  if (!tier) return "current plan";
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

function formatLimitNumber(value: number | null | undefined): string {
  if (value == null) return "unlimited";
  return value.toLocaleString("en-US");
}

function formatUpgradeUpsell(body: {
  message?: string;
  details?: LimitExceededDetails;
  docsUrl?: string;
  upgradeUrl?: string;
}): { title: string; description: string; cta: string; upgradeUrl: string } {
  const details = body.details ?? {};

  // Resolve fields from either the new payload shape or the legacy one.
  const resourceType = details.resourceType;
  const currentTier = (details.currentTier ?? details.tier) as
    | SubscriptionTier
    | string
    | undefined;
  const currentCount =
    typeof details.currentCount === "number"
      ? details.currentCount
      : details.current;
  const currentLimit =
    details.currentLimit !== undefined ? details.currentLimit : details.limit;

  // If the server didn't compute nextTier (legacy), compute it client-side.
  const resolvedNextTier =
    (details.nextTier as SubscriptionTier | null | undefined) ??
    computeNextPaidTier(currentTier);

  // Resolve next-tier limit/price from shared modules if missing.
  const resolvedNextLimit =
    details.nextTierLimit !== undefined
      ? details.nextTierLimit
      : resolvedNextTier && resourceType && resourceType in TIER_LIMITS.free
        ? (TIER_LIMITS[resolvedNextTier][
            resourceType as keyof TierLimits
          ] as number | null)
        : null;

  const resolvedNextPriceCents =
    details.nextTierMonthlyPriceCents ??
    (resolvedNextTier && resolvedNextTier !== "free" && resolvedNextTier !== "enterprise"
      ? TIER_PRICES_CENTS[resolvedNextTier as Tier]?.priceMonthlyCents ?? null
      : null);

  const resource = resourceLabel(resourceType);

  // Fall back to the generic message when we lack enough context to do
  // the diff math (no resource, no target tier).
  if (!resolvedNextTier || !resourceType) {
    return {
      title: "Usage limit reached",
      description: body.message || "You've reached the plan limit.",
      cta: body.docsUrl ? "Learn why" : "Upgrade",
      upgradeUrl: body.docsUrl || details.upgradeUrl || body.upgradeUrl || "/settings#billing",
    };
  }

  const currentTierName = tierDisplay(currentTier);
  const nextTierName = tierDisplay(resolvedNextTier);
  const nextLimitLabel = formatLimitNumber(resolvedNextLimit);
  const currentLimitLabel = formatLimitNumber(currentLimit);
  const priceClause = resolvedNextPriceCents
    ? ` at ${usd(resolvedNextPriceCents / 100, { noCents: true })}/mo`
    : "";

  return {
    title: `You've maxed out your ${currentTierName} ${resource}`,
    description: `Upgrade to ${nextTierName} for ${nextLimitLabel} ${resource} (vs. your ${currentLimitLabel} cap)${priceClause}.${
      typeof currentCount === "number"
        ? ` You're at ${currentCount.toLocaleString("en-US")}.`
        : ""
    }`,
    cta: "Upgrade →",
    // Deep-link to the upgrade modal preselecting the recommended tier.
    upgradeUrl:
      body.docsUrl ||
      details.upgradeUrl ||
      body.upgradeUrl ||
      `/pricing#${resolvedNextTier}`,
  };
}

/**
 * A burst-cap 429 is a speed limit, not a plan limit: every tier hits it, and
 * no upgrade lifts it. Offering "Upgrade" there sells the customer something
 * that does not fix their problem. Returns null for any other 429.
 *
 * Recognised by `kind: "burst_cap"` (top level or in `details`), or by the
 * expensive-endpoint guard's `reason: "per_user_burst_cap"`. The wait comes
 * from the server's own value first, then the Retry-After header, and is never
 * invented: with neither, the toast says "in a moment".
 */
export function burstCapRetryNotice(
  body: { kind?: unknown; retryAfterSeconds?: unknown; details?: unknown } | null | undefined,
  retryAfterHeader: string | null | undefined,
): { title: string; description: string } | null {
  if (!body || typeof body !== "object") return null;
  const details =
    body.details && typeof body.details === "object"
      ? (body.details as { kind?: unknown; reason?: unknown; retryAfterSeconds?: unknown })
      : {};
  const isBurst =
    body.kind === "burst_cap" ||
    details.kind === "burst_cap" ||
    details.reason === "per_user_burst_cap";
  if (!isBurst) return null;

  const positive = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.ceil(v) : null;
  let seconds = positive(body.retryAfterSeconds) ?? positive(details.retryAfterSeconds);
  if (seconds == null && retryAfterHeader) {
    const h = retryAfterHeader.trim();
    if (/^\d+$/.test(h)) {
      seconds = positive(Number(h));
    } else {
      const at = Date.parse(h);
      if (!Number.isNaN(at)) seconds = positive((at - Date.now()) / 1000);
    }
  }
  return {
    title: "That didn't go through",
    description: `A lot was asked for at once, so this was held back. Try again ${retryWhen(seconds)}.`,
  };
}

/**
 * Throws an ApiError (status, body, Retry-After) for a non-ok response. Pass
 * `read: true` for a GET: a throttled read is retried quietly
 * (`retryThrottledRead`), so it does not toast.
 */
export async function throwIfResNotOk(res: Response, { read = false }: { read?: boolean } = {}) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;

    // Try to parse standardized { error, message, details } response
    let parsed: ApiErrorBody | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON — fall through to raw error
    }

    // Handle 429 usage limit responses with an upgrade prompt.
    //
    // Lens 3 (Pricing Coherence): the toast now reads `tier`, `current`,
    // `limit`, and `resourceType` from the response body and renders a
    // tier-specific upsell — "Starter unlocks 250 leads (you're at 10) for
    // $20/mo" — with a deep link to /settings#billing?tier=<next>. Falls
    // back to the generic copy when the body doesn't include details.
    if (res.status === 429) {
      try {
        const body = parsed ?? JSON.parse(text);
        const burst = burstCapRetryNotice(body, res.headers?.get?.("Retry-After"));
        if (burst) {
          // A burst cap is lifted by waiting, not by paying — no upgrade CTA.
          if (!read) toast({ title: burst.title, description: burst.description });
        } else if (body.error === "limit_exceeded" || body.error === "LIMIT_EXCEEDED") {
          const upsell = formatUpgradeUpsell(body);
          toast({
            title: upsell.title,
            description: upsell.description,
            variant: "destructive",
            action: React.createElement(
              ToastAction as any,
              {
                altText: upsell.cta,
                onClick: () => {
                  window.location.href = upsell.upgradeUrl;
                },
              },
              upsell.cta,
            ) as any,
          });
        }
      } catch {
        // Not JSON — fall through to normal error
      }
    }

    // Use the parsed message if available, otherwise fall back to raw text
    const errorMessage = parsed?.message ?? text;
    // A refusal that names its way forward (PLAN_LIMIT_REACHED, Pax credits,
    // seats) carries it on `refusal`; the query/mutation handlers below show
    // it — after their background-read and 403/404 suppression, which this
    // layer cannot see.
    throw new ApiError(res.status, errorMessage, parsed, retryAfterSecondsFrom(res.headers));
  }
}

/** A 429 that waiting clears: not a plan cap, nor a refusal that names another step. */
function isThrottled(err: Error): boolean {
  if (!isThrottleError(err)) return false;
  if (!(err instanceof ApiError)) return true;
  if (err.refusal) return false;
  const planCap = String(err.body?.error).toLowerCase() === "limit_exceeded";
  return !planCap || burstCapRetryNotice(err.body, null) !== null;
}

interface ThrottledQuery {
  state: Pick<Query["state"], "dataUpdateCount" | "errorUpdateCount" | "fetchStatus">;
  fetch(): Promise<unknown>;
  isActive(): boolean;
}
const MAX_THROTTLED_RETRIES = 3;
/** Longer than this is a daily cap: the page's error state says when, and nothing waits on a timer. */
const MAX_THROTTLE_WAIT_SECONDS = 300;
/** The wait when the server named none. */
const DEFAULT_THROTTLE_WAIT_SECONDS = 15;
let throttledSpread = 0;
const throttledTries = new WeakMap<ThrottledQuery, { tries: number; loads: number }>();

/**
 * A read the rate limiter turned away is asked for again once the server's wait
 * is over, with no toast: opening pages is not something to be told off for.
 * Until then the page shows what it already had, or its own error state. At
 * most three times in a row, and never for a query nothing on screen is using.
 */
function retryThrottledRead(err: Error, query: ThrottledQuery): void {
  const loads = query.state.dataUpdateCount;
  const prior = throttledTries.get(query);
  const tries = prior && prior.loads === loads ? prior.tries : 0;
  const waitSeconds = retryAfterSecondsOf(err) ?? DEFAULT_THROTTLE_WAIT_SECONDS;
  if (tries >= MAX_THROTTLED_RETRIES || waitSeconds > MAX_THROTTLE_WAIT_SECONDS) return;
  throttledTries.set(query, { tries: tries + 1, loads });
  const failures = query.state.errorUpdateCount;
  // A quarter second apart, so a page's reads do not all come back at once.
  const waitMs = waitSeconds * 1000 + (throttledSpread++ % 8) * 250;
  setTimeout(() => {
    const untouched =
      query.state.dataUpdateCount === loads && query.state.errorUpdateCount === failures && query.state.fetchStatus === "idle";
    // A failure comes back through handleQueryError; nothing to do with it here.
    if (untouched && query.isActive()) query.fetch().catch(() => undefined);
  }, waitMs);
}

function handleQueryError(error: unknown, query?: { meta?: Record<string, unknown> } & Partial<ThrottledQuery>): void {
  const err = error instanceof Error ? error : new Error(String(error));

  if (isAuthError(err)) {
    return;
  }

  if (isThrottled(err)) {
    clientLogger.warn("[Query Error — rate limited, will ask again]", err);
    if (query?.state && query.fetch && query.isActive) retryThrottledRead(err, query as ThrottledQuery);
    return;
  }

  // A BACKGROUND read (a polled badge, an ambient panel) that fails is an
  // unknown, rendered as such where it lives — not an interruption. Without
  // this, a badge polled every two minutes toasted every two minutes once its
  // failure stopped being swallowed as "0" (roadmap W10.1). Opt in with
  // `meta: { backgroundRead: true }`.
  if (query?.meta?.backgroundRead === true) {
    clientLogger.warn("[Query Error — background read]", err);
    return;
  }

  // 404s on background queries are almost always "optional data that
  // wasn't there" (founder-only endpoints on non-founder accounts,
  // flags not yet set, etc.) and should NOT surface a red error toast
  // to the user. Log to console for diagnosis, but don't interrupt.
  // Same for 403 — silent permission boundaries. Real failures (500,
  // network) still toast.
  if (err.message.includes("404") || err.message.includes("403")) {
    clientLogger.error("[Query Error — suppressed toast]", err);
    return;
  }

  // A refusal names its own next step — show that, not the generic copy.
  if (err instanceof ApiError && err.refusal) {
    toastRefusal(err.refusal);
    clientLogger.warn("[Query Error — refusal shown]", err);
    return;
  }

  const title = getErrorTitle(err);
  const description = getErrorMessage(err);
  const docsUrl = (err as ApiError).docsUrl;

  toast({
    title,
    description,
    variant: "destructive",
    action: React.createElement(
      ToastAction as any,
      {
        altText: docsUrl ? "Learn why" : "Copy details",
        onClick: () => {
          if (docsUrl) {
            window.location.href = docsUrl;
            return;
          }
          const details = `${title}: ${String((error as Error)?.message || error)}`;
          navigator.clipboard?.writeText(details).catch(() => {});
        },
      },
      docsUrl ? "Learn why" : "Copy details"
    ) as any,
  });

  clientLogger.error("[Query Error]", err);
}

function handleMutationError(error: unknown): void {
  const err = error instanceof Error ? error : new Error(String(error));

  if (isAuthError(err)) {
    toast({
      title: "Session expired",
      description: "Your session has expired. Please sign in again.",
      variant: "destructive",
    });
    return;
  }

  // The window that asked before deleting stays open and says this itself.
  if (dealsGoingNow(err)) return;

  // A refusal names its own next step — show that, not the generic copy.
  if (err instanceof ApiError && err.refusal) {
    toastRefusal(err.refusal);
    clientLogger.warn("[Mutation Error — refusal shown]", err);
    return;
  }

  const title = getErrorTitle(err);
  const description = getErrorMessage(err);
  const docsUrl = (err as ApiError).docsUrl;

  toast({
    title,
    description,
    variant: "destructive",
    action: React.createElement(
      ToastAction as any,
      {
        altText: docsUrl ? "Learn why" : "Copy details",
        onClick: () => {
          if (docsUrl) {
            window.location.href = docsUrl;
            return;
          }
          const details = `${title}: ${String((error as Error)?.message || error)}`;
          navigator.clipboard?.writeText(details).catch(() => {});
        },
      },
      docsUrl ? "Learn why" : "Copy details"
    ) as any,
  });

  clientLogger.error("[Mutation Error]", err);
}

function readCsrfToken(): string {
  if (typeof document === "undefined") return "";
  const match = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Cycles 7–11 repeatedly hit the same class of bug: pages use
 * `fetch(url).then(r => r.json())` as their React Query queryFn,
 * but many of our API endpoints return a paginated envelope
 * `{ data: [...], total, page, ... }`. Consumer code then calls
 * `.filter()` / `.map()` on the envelope, which throws
 * `q.filter is not a function` and fires the global error boundary.
 *
 * Use `fetchJsonArray<T>(url)` as a drop-in replacement for those
 * inline queryFns when the endpoint is supposed to return an array.
 * It handles: 401 retry via refreshSessionCookie (inherited from
 * apiRequest) and array vs `{data}` envelope normalization.
 *
 * ── IT NO LONGER RETURNS [] ON FAILURE (2026-09-04) ────────────────────────
 * It used to, and its own docstring called that "empty fallback on network
 * failure". Across 47 call sites in 15 files, that meant a 500, an unparseable
 * body or an unrecognised shape all rendered as AN EMPTY LIST — "you have no
 * deals", "no results", "nothing in your pipeline" — stated as fact about the
 * customer's own data out of a failure to read it.
 *
 * `client/src/lib/fetch-honesty.ts` exists in this same directory to stop
 * exactly that, and documents the worst case it already cost: a customer with
 * two hundred parcels shown the NEW-USER ONBOARDING STATE during an API blip
 * and invited to add their first parcels. Four files adopted those helpers.
 * This function, with 47 call sites, did the opposite — which is the shape
 * CLAUDE.md names: authoritative semantics with no adoption is not canonical,
 * and the surface everyone actually uses is the one that decides product truth.
 *
 * Failure now THROWS `RequestFailedError`, so the react-query call lands in its
 * error state and the page renders `QueryErrorState` with a retry, which is
 * what CLAUDE.md's UI patterns already prescribe. An empty ARRAY from a
 * successful response is still an empty array — that is a real answer and is
 * returned unchanged.
 */
export async function fetchJsonArray<T>(url: string): Promise<T[]> {
  let res = await fetch(url, { credentials: "include" });
  if (res.status === 401 && url.startsWith("/api/")) {
    await refreshSessionCookie();
    res = await fetch(url, { credentials: "include" });
  }
  if (!res.ok) throw new RequestFailedError(res.status, url);
  let j: unknown;
  try {
    j = await res.json();
  } catch {
    // A body that will not parse is not an empty collection.
    throw new RequestFailedError(res.status, url);
  }
  if (Array.isArray(j)) return j as T[];
  const envelope = j as { data?: unknown; items?: unknown } | null;
  if (Array.isArray(envelope?.data)) return envelope!.data as T[];
  if (Array.isArray(envelope?.items)) return envelope!.items as T[];
  // An unrecognised shape is a contract failure, not emptiness.
  throw new Error(`Expected a list or a { data | items: [...] } envelope from ${url}`);
}

/**
 * Per-request options for `apiRequest`.
 *
 * `idempotent: true` — for non-GET requests (POST/PATCH/PUT/DELETE),
 * generate a UUID v4 and send it as `Idempotency-Key`. The server's
 * idempotency middleware (server/middleware/idempotency.ts) replays
 * the prior response if the same key is seen again within the TTL.
 * Use this on every mutation that has a non-trivially-undoable side
 * effect: charging a card, sending a message, queuing a mailer, etc.
 *
 * `idempotencyKey: "..."` — explicitly set the key (overrides UUID).
 * Use a deterministic value (e.g. `refund:${request.id}`) when the
 * caller already has a stable identifier for the operation. Useful
 * when the underlying request can be retried by the user (e.g. a
 * "Process refund" button) and you want every retry to collapse to
 * the same idempotency key, regardless of how many times they click.
 */
export interface ApiRequestOptions {
  idempotent?: boolean;
  idempotencyKey?: string;
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID — RFC4122-ish
  // but not crypto-grade. The server treats the key as opaque.
  return "k-" + Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
}

async function doApiFetch(
  method: string,
  url: string,
  data?: unknown | undefined,
  options?: ApiRequestOptions,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (data) {
    headers["Content-Type"] = "application/json";
  }
  // Mirror the csrf_token cookie into the x-csrf-token header for the
  // server's double-submit CSRF check. Safe on GETs (harmless extra header).
  if (MUTATING_METHODS.has(method.toUpperCase())) {
    const csrf = readCsrfToken();
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  // Idempotency-Key: only meaningful on mutating methods. Caller opts in
  // either by passing a deterministic key (for retryable ops keyed off
  // a server-side id, e.g. `refund:${request.id}`) or by passing
  // `idempotent: true` to get a fresh UUID for the lifetime of the call.
  if (MUTATING_METHODS.has(method.toUpperCase())) {
    const key = options?.idempotencyKey ?? (options?.idempotent ? generateIdempotencyKey() : undefined);
    if (key) headers["Idempotency-Key"] = key;
  }
  return fetch(url, {
    method,
    headers,
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
    // 30s ceiling on every API request — without this every fetch can
    // hang forever on a stalled server / network drop, which was the
    // single biggest cause of the "indefinite spinner" UX symptom in
    // the 2026-05-01 audit. AbortSignal.timeout throws a TimeoutError
    // which the existing retry logic + error toasts handle cleanly.
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  options?: ApiRequestOptions,
): Promise<Response> {
  // Generate the idempotency key ONCE, in this wrapper, so that the
  // post-401 retry below uses the same key as the original attempt
  // (the server collapses both into one effect — that's the whole
  // point). Without this, a mid-flight session refresh would mint a
  // fresh UUID and bypass the dedupe.
  const resolvedOptions: ApiRequestOptions | undefined = options
    ? {
        ...options,
        idempotencyKey:
          options.idempotencyKey ??
          (options.idempotent && MUTATING_METHODS.has(method.toUpperCase())
            ? generateIdempotencyKey()
            : undefined),
      }
    : undefined;

  let res = await doApiFetch(method, url, data, resolvedOptions);

  // Transparent 401 recovery for /api/* endpoints: refresh the Clerk
  // __session cookie via /__clerk/v1/client/sessions/:sid/touch (NOT
  // /api/auth/*), then retry once. Safe on /api/auth/user because the
  // refresh path doesn't loop through Express auth middleware.
  if (res.status === 401 && url.startsWith("/api/")) {
    await refreshSessionCookie();
    res = await doApiFetch(method, url, data, resolvedOptions);
  }

  await throwIfResNotOk(res, { read: method.toUpperCase() === "GET" });
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const url = queryKey.join("/") as string;
    let res = await fetch(url, {
      credentials: "include",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    // Same 401 recovery as apiRequest: refresh Clerk session cookie,
    // retry once. See apiRequest for rationale.
    if (res.status === 401 && url.startsWith("/api/")) {
      await refreshSessionCookie();
      res = await fetch(url, {
        credentials: "include",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    }

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res, { read: true });
    return await res.json();
  };

export const CACHE_TIMES = {
  static: 1000 * 60 * 60,
  short: 1000 * 60 * 2,
  // gcTime default bumped from 5min → 30min — keeping query data warm
  // through tab switches makes nav feel instant. The audit found
  // tab-back round-trips were re-fetching everything because the data
  // was already garbage-collected at 5min.
  medium: 1000 * 60 * 30,
  long: 1000 * 60 * 60,
};

export const STALE_TIMES = {
  static: 1000 * 60 * 60,
  short: 1000 * 30,
  medium: 1000 * 60 * 2,
  long: 1000 * 60 * 5,
};

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: handleQueryError,
  }),
  mutationCache: new MutationCache({
    onError: handleMutationError,
  }),
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      // Perf audit 2026-07-04: queries that opt INTO an interval must not
      // keep polling a backgrounded tab — roughly halves idle polling load
      // (battery + server) across every interval query in the app.
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
      staleTime: STALE_TIMES.medium,
      gcTime: CACHE_TIMES.medium,
      retry: (failureCount, error) => {
        const err = error as Error;
        if (err?.message?.includes("401") || err?.message?.includes("403")) {
          return false;
        }
        // A 429 is the server saying "wait". Retrying it spends more of the
        // same budget that just ran out, so the page stays loading instead of
        // saying so. retryThrottledRead asks again once the wait is over.
        if ((err as { status?: number })?.status === 429) return false;
        return shouldRetry(err, failureCount);
      },
      retryDelay: (attemptIndex) => Math.min(500 * 2 ** attemptIndex, 3000),
    },
    mutations: {
      // Offline, react-query's default is to HOLD a mutation and run it when
      // the connection returns: the button spins with no word, and a text or a
      // payment typed an hour ago goes out by itself. Send it now instead. It
      // fails and the screen says so, or the service worker keeps it
      // (OFFLINE_QUEUEABLE in client/public/sw.js).
      networkMode: "always",
      // P0 (Ines §1, Hessam §2, Alaric §2.3): mutations MUST NOT
      // retry by default. A 502 from Stripe on /api/stripe/checkout
      // or /api/credits/purchase looks identical to a transient
      // network error from the client's perspective, but the upstream
      // call may have already succeeded — retrying double-charges
      // the customer. The correct primitive for "safe to retry" is
      // an Idempotency-Key on the outbound request (see apiRequest's
      // ApiRequestOptions); call sites that need at-most-once
      // semantics opt in explicitly. Default is no retry.
      retry: false,
      retryDelay: (attemptIndex) => Math.min(500 * 2 ** attemptIndex, 3000),
    },
  },
});

/**
 * Endpoints whose bare-key cache shape is, by consumer contract, a FLAT
 * ARRAY: every subscribing queryFn (inbox, pipeline, decision-queue,
 * command-palette, PersonaMapStrip, type-specific-widgets, …) normalizes
 * the paginated envelope to `T[]` before caching. Prefetching these with
 * the default fetcher cached the RAW envelope object under the same key —
 * a consumer mounting while that entry was still fresh then served the
 * envelope to code expecting an array and crashed
 * (`leads.forEach is not a function` → 500 boundary on /inbox, caught by
 * the ipad-mini sidebar tab-walk in nav-smoke, 2026-06-10). The poison was
 * desktop-only because only the sidebar hover/click prefetch path fires
 * `prefetchRoute` for these keys.
 */
const ARRAY_SHAPE_PREFETCH_PATHS = new Set([
  "/api/leads",
  "/api/properties",
  "/api/deals",
  "/api/notes",
]);

/**
 * The ONLY sanctioned way to warm an API path's bare-key cache entry.
 * Every prefetch surface (sidebar handlePrefetch, command palette,
 * PrefetchLink) MUST route through here — a second prefetch path calling
 * queryClient.prefetchQuery directly with the default fetcher
 * reintroduces the envelope-poisoning crash for the array-contract keys
 * (exactly how PrefetchLink re-broke the ipad-mini tab walk after the
 * first fix, 2026-06-11: link focus on click → prefetch → envelope
 * cached fresh → /inbox `leads.forEach` crash).
 */
export function prefetchRoute(path: string, staleTime: number = STALE_TIMES.short) {
  queryClient.prefetchQuery({
    queryKey: [path],
    // Match the shape the key's consumers store — see
    // ARRAY_SHAPE_PREFETCH_PATHS. Object-shaped endpoints keep the default
    // fetcher (raw JSON is what their consumers expect).
    ...(ARRAY_SHAPE_PREFETCH_PATHS.has(path)
      ? { queryFn: () => fetchJsonArray(path) }
      : {}),
    staleTime,
  });
}

export function prefetchCommonRoutes() {
  const routes = ['/api/leads', '/api/properties', '/api/deals', '/api/notes'];
  routes.forEach(route => prefetchRoute(route));
}
