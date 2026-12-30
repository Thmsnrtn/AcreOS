import type { Response } from "express";
import { logger } from "./logger";
import {
  PLAN_LIMIT_REACHED,
  planLimitMessage,
  type PlanLimitDetails,
} from "@shared/billing/plan-limit-copy";

/**
 * Standardized API error response shape.
 * All error responses from the API conform to this interface.
 */
export interface ApiErrorResponse {
  error: string;
  message: string;
  details?: unknown;
  statusCode: number;
  /**
   * Optional deep-link to the matching knowledge-base article. When set,
   * the client toast handler renders a "Learn why" link. Sourced from the
   * `docsSlug` option on each `Errors.*` helper.
   */
  docsUrl?: string;
  /**
   * Correlation / request ID surfaced on 5xx so users can paste it into
   * support. Pulled from `req.correlationId` (set by correlationIdMiddleware)
   * or the `X-Request-ID` response header.
   */
  requestId?: string;
}

/**
 * Optional per-call extras supported by every `Errors.*` helper. Right
 * now this is just `docsSlug` (rendered as `docsUrl: /help/article/<slug>`
 * on the response), but it's structured as an options bag so we can add
 * `traceId`, `retryAfter`, etc. without breaking 2,900 existing call sites.
 */
export interface ErrorOptions {
  /**
   * Slug of the knowledge-base article that explains this error. The
   * server resolves it to `docsUrl: /help/article/<slug>` so the client
   * doesn't need to know the route shape.
   */
  docsSlug?: string;
  /**
   * Optional structured details carried in the error body's `details`
   * field (sendError already supports it). Additive: callers that do not
   * set it produce the exact body they produced before.
   */
  details?: unknown;
}

function buildDocsUrl(opts?: ErrorOptions): string | undefined {
  if (!opts?.docsSlug) return undefined;
  return `/help/article/${opts.docsSlug}`;
}

/**
 * Pull the per-request correlation ID off the response. Prefers the value
 * set by `correlationIdMiddleware` on `req.correlationId`; falls back to
 * the `X-Request-ID` response header (set by the same middleware) so this
 * works even on code paths that bypass the typed Express augmentation.
 *
 * `getHeader` is probed rather than assumed. This runs INSIDE the error
 * responder, so a `res` that isn't a full Express response (a minimal handler
 * double, a stream already torn down) would otherwise turn a clean 500 body
 * into a TypeError thrown from the very code whose job is reporting the
 * failure. Absent correlation id → the field is simply omitted; it is never
 * invented.
 */
function resolveRequestId(res: Response): string | undefined {
  const req = res.req as (Response["req"] & { correlationId?: string }) | undefined;
  if (req?.correlationId) return req.correlationId;
  if (typeof res.getHeader !== "function") return undefined;
  const header = res.getHeader("X-Request-ID");
  if (typeof header === "string") return header;
  if (Array.isArray(header) && typeof header[0] === "string") return header[0];
  return undefined;
}

/**
 * The contract's `error` code for a status nobody named one for.
 *
 * The terminal error handler is the only caller and always will be: every
 * other producer of an error response is an `Errors.*` helper that knows its
 * own code. This exists because an UNCAUGHT throw carries a status and no
 * code, and `{ message }` alone is what broke the contract precisely where a
 * client most needs to tell one failure from another.
 */
export function httpErrorCode(status: number): string {
  switch (status) {
    case 400: return "BAD_REQUEST";
    case 401: return "UNAUTHORIZED";
    case 402: return "PAYMENT_REQUIRED";
    case 403: return "FORBIDDEN";
    case 404: return "NOT_FOUND";
    case 405: return "METHOD_NOT_ALLOWED";
    case 409: return "CONFLICT";
    case 410: return "GONE";
    case 413: return "PAYLOAD_TOO_LARGE";
    case 415: return "UNSUPPORTED_MEDIA_TYPE";
    case 422: return "VALIDATION_FAILED";
    case 423: return "LEGAL_HOLD_ACTIVE";
    case 429: return "LIMIT_EXCEEDED";
    default: return `HTTP_${status}`;
  }
}

/**
 * Send a standardized error response.
 */
export function sendError(
  res: Response,
  statusCode: number,
  error: string,
  message: string,
  details?: unknown,
  docsUrl?: string,
  includeRequestId = false,
): void {
  const body: ApiErrorResponse = {
    error,
    message,
    statusCode,
    ...(details !== undefined && { details }),
    ...(docsUrl !== undefined && { docsUrl }),
    ...(includeRequestId && (() => {
      const rid = resolveRequestId(res);
      return rid ? { requestId: rid } : {};
    })()),
  };
  writeErrorBody(res, statusCode, body);
}

/**
 * The contract body plus fields a client already reads at the TOP level of
 * this response (a refusal's `retryAfter`, the paused-until date, a usury
 * refusal's `limit`/`rate`/`state`, the reconciliation variances).
 *
 * The body is always `{ ...fields, error, message, statusCode }`: the three
 * contract keys are written LAST, so a field can never overwrite them. A
 * client that reads `message ?? error` gets real text, and a client that read
 * an extra field at the top level before still finds it there. Prefer
 * `sendError(…, details)` for anything new; this exists so a raw 4xx/5xx
 * body with extra fields has a contract-complete replacement that does not
 * move a field out from under its reader (DEFECT-0050 round 4).
 */
export function sendErrorWithFields(
  res: Response,
  statusCode: number,
  error: string,
  message: string,
  fields: Record<string, unknown>,
): void {
  writeErrorBody(res, statusCode, { ...fields, error, message, statusCode });
}

/** The one place an error body is written. */
function writeErrorBody(res: Response, statusCode: number, body: ApiErrorResponse | Record<string, unknown>): void {
  res.status(statusCode).json(body);
}

type LimitDetails = Record<string, unknown>;

const RATE_LIMIT_MESSAGE =
  "You're sending requests faster than the system can handle. Wait a few seconds and try again.";

const GENERIC_LIMIT_MESSAGE =
  "You've reached a usage limit for this action. Check Settings → Billing for your plan's limits and how to raise them.";

function asLimitDetails(details: unknown): LimitDetails | null {
  return details && typeof details === "object" && !Array.isArray(details) ? (details as LimitDetails) : null;
}

/** A pure rate limit: the caller told us when to come back. */
function isRateLimitDetails(details: unknown): boolean {
  const d = asLimitDetails(details);
  if (!d) return false;
  return (
    typeof d.retryAfter === "number" ||
    typeof d.retryAfterSeconds === "number" ||
    typeof d.reset === "number"
  );
}

/**
 * The customer-facing sentence for a 429, derived from
 * what the caller says was hit:
 *   - an explicit `message` (or a plain string) wins — the caller knows best;
 *   - a plan cap (`resourceType` + a limit) names the resource and the plan,
 *     and says upgrading raises it;
 *   - a credit shortfall (`needed`, or reason `insufficient_credits` /
 *     `pool_exhausted`) says credits ran out and where to buy more;
 *   - a rate limit (`retryAfter*`) keeps the "slow down" voice;
 *   - anything else names it as a usage limit and points to billing, rather
 *     than claiming a rate limit nobody measured.
 */
function limitExceededMessage(details: unknown): string {
  if (typeof details === "string" && details.trim()) return details.trim();
  const d = asLimitDetails(details);
  if (!d) return GENERIC_LIMIT_MESSAGE;
  if (typeof d.message === "string" && d.message.trim()) return d.message.trim();

  const reason = typeof d.reason === "string" ? d.reason : undefined;
  if (
    typeof d.needed === "number" ||
    reason === "insufficient_credits" ||
    reason === "pool_exhausted" ||
    d.resourceType === "credit_pool"
  ) {
    const needed = typeof d.needed === "number" ? ` — this needs ${d.needed}¢` : "";
    return (
      `You don't have enough RangeMeridian credits for this${needed}. ` +
      "Buy a credit pack in Settings → Usage & Credits to continue, or add your own provider key in Settings → Your provider keys where one applies."
    );
  }

  if (typeof d.resourceType === "string") {
    const resource = d.resourceType.replace(/_/g, " ");
    const limit = typeof d.currentLimit === "number" ? d.currentLimit : typeof d.limit === "number" ? d.limit : null;
    const tier = typeof d.currentTier === "string" ? d.currentTier : typeof d.tier === "string" ? d.tier : null;
    const plan = tier ? `your ${tier} plan's` : "your plan's";
    return (
      `You've reached ${plan} limit for ${resource}${limit !== null ? ` (${limit})` : ""}. ` +
      "Upgrade your plan in Settings → Billing to raise it."
    );
  }

  if (isRateLimitDetails(details)) {
    const secs = typeof d.retryAfterSeconds === "number" ? d.retryAfterSeconds : typeof d.retryAfter === "number" ? d.retryAfter : null;
    return secs !== null && secs > 5
      ? `You're sending requests faster than this allows. Wait ${Math.ceil(secs)} seconds and try again.`
      : RATE_LIMIT_MESSAGE;
  }

  return GENERIC_LIMIT_MESSAGE;
}

/**
 * Standardized error helpers — use `Errors.notFound(res, "Lead")` etc.
 * in route handlers instead of raw `res.status(X).json(...)`.
 *
 * Every helper accepts an optional final `opts: { docsSlug }` arg. When
 * set, the response body includes `docsUrl: /help/article/<slug>` so the
 * client can render a "Learn why" link in the failure toast.
 */
/**
 * Voice pattern: every default copy line uses RangeMeridian's client-toast
 * voice — "Couldn't X — what's still true / what to try". Mirrors the
 * tone the front-end toast handler uses so users get one coherent
 * experience whether the failure surfaces in the UI or in a raw API
 * response. Status codes are unchanged; only the human-readable
 * `message` is rewritten.
 */
function resolveRetryAfter(error: unknown, fallbackSeconds: number): number {
  const raw = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : fallbackSeconds;
}

function setRetryAfter(res: Response, seconds: number): void {
  if (typeof res.setHeader === "function") {
    res.setHeader("Retry-After", String(seconds));
  }
}

/** What a customer sees when Stripe refuses checkout because Stripe Tax is not set up. */
const CHECKOUT_UNAVAILABLE_COPY =
  "Checkout isn't available right now, and our team has been told. Your card wasn't charged and your plan wasn't changed.";

/** The setting the founder finishes, named in the log line. */
const STRIPE_TAX_SETUP_FIX =
  "Stripe Dashboard > Settings > Tax: add the head office address and finish setup (in test mode for staging, live mode for production).";

/**
 * A Stripe SDK error whose code is `stripe_tax_inactive`: Stripe refused a
 * request that asked for automatic tax because the account's Tax settings are
 * not finished. Detected by shape so utils does not import the Stripe SDK.
 */
function isStripeTaxInactive(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "stripe_tax_inactive"
  );
}

export const Errors = {
  notFound(res: Response, entity: string, opts?: ErrorOptions): void {
    const message = `We couldn't find that ${entity} — it may have been deleted, archived, or moved between organizations.`;
    sendError(res, 404, "NOT_FOUND", message, opts?.details, buildDocsUrl(opts) ?? "/help/article/not-found");
  },

  badRequest(res: Response, message?: string, details?: unknown, opts?: ErrorOptions): void {
    const finalMessage =
      message && message.length > 0
        ? message
        : "We couldn't process that request — the input didn't match what we expected.";
    sendError(res, 400, "BAD_REQUEST", finalMessage, details, buildDocsUrl(opts));
  },

  /**
   * 404 for a surface that exists but is not switched on for this caller.
   *
   * A gated feature is not a missing entity, so `notFound` is the wrong copy —
   * "we couldn't find that Feature, it may have been deleted or moved between
   * organizations" is three false suggestions about a route that is simply off.
   * 404 rather than 403 is deliberate and predates this helper: a feature the
   * caller is not in the cohort for should not advertise its own existence.
   */
  featureUnavailable(res: Response, opts?: ErrorOptions): void {
    sendError(
      res,
      404,
      "FEATURE_NOT_AVAILABLE",
      "That feature isn't available on this account.",
      undefined,
      buildDocsUrl(opts),
    );
  },

  /**
   * 501 for an endpoint that exists but does not do the thing it names.
   *
   * Reserved for a route whose backing implementation is genuinely absent — not
   * for a temporary outage (`serviceUnavailable`) and not for bad input
   * (`badRequest`). Returning 200 with a plausible object instead is the
   * failure this exists to replace: a caller cannot tell a stored record from a
   * fabricated one, and every downstream decision inherits the lie.
   *
   * The message must name WHAT is missing, so the response is actionable rather
   * than merely honest.
   */
  notImplemented(res: Response, message: string, opts?: ErrorOptions): void {
    sendError(res, 501, "NOT_IMPLEMENTED", message, undefined, buildDocsUrl(opts));
  },

  /**
   * 422 for a request that is perfectly well-formed but cannot be carried out
   * in the system's current state — as distinct from `badRequest` (the input is
   * wrong) and `validationFailed` (named fields are wrong). The caller has
   * nothing to correct in what they sent; something else has to change first.
   */
  unprocessable(res: Response, message: string, details?: unknown, opts?: ErrorOptions): void {
    sendError(res, 422, "UNPROCESSABLE", message, details, buildDocsUrl(opts));
  },

  validationFailed(res: Response, details: unknown, opts?: ErrorOptions): void {
    sendError(
      res,
      422,
      "VALIDATION_FAILED",
      "Some fields need a fix:",
      details,
      buildDocsUrl(opts) ?? "/help/article/validation",
    );
  },

  unauthorized(res: Response, opts?: ErrorOptions): void {
    sendError(
      res,
      401,
      "UNAUTHORIZED",
      "Your session is no longer valid. Sign in again to pick up where you left off.",
      undefined,
      buildDocsUrl(opts) ?? "/help/article/session-expired",
    );
  },

  forbidden(res: Response, message?: string, opts?: ErrorOptions): void {
    const finalMessage =
      message && message.length > 0
        ? message
        : "Your role doesn't include this action. An organization owner can update permissions in Settings → Team.";
    sendError(res, 403, "FORBIDDEN", finalMessage, undefined, buildDocsUrl(opts) ?? "/help/article/permissions");
  },

  /**
   * 409 — the request was valid when it was made, but the thing it changes
   * has moved on since the caller read it (a concurrent write). The message
   * says what to do: reload and try again. Not 400: nothing about the request
   * itself was wrong, and repeating it after a reload can succeed.
   */
  conflict(res: Response, message: string, details?: unknown, opts?: ErrorOptions): void {
    sendError(res, 409, "CONFLICT", message, details, buildDocsUrl(opts));
  },

  /**
   * 410 — the resource existed once and was deliberately removed. Used by
   * stubs left behind when a subsystem is deleted (deletion-ledger execution
   * rule: ungated webhooks get a permanent-failure signal, not a 404 that
   * reads as a routing bug to the external caller).
   */
  gone(res: Response, message: string, opts?: ErrorOptions): void {
    sendError(res, 410, "GONE", message, undefined, buildDocsUrl(opts));
  },

  /**
   * 429 for every kind of limit — a rate limit, a plan cap, a credit
   * shortfall, a daily budget. The message says WHICH limit was hit and how to
   * get past it (see `limitExceededMessage`); it used to be the rate-limit
   * sentence for all of them, so a customer out of credits or at a plan cap
   * was told to "wait a few seconds", which never works. The caller's own
   * sentence (`details` as a string, or `details.message`) always wins. Plan
   * caps that should say what unlocks them use `planLimitReached`.
   */
  limitExceeded(res: Response, details: unknown, opts?: ErrorOptions): void {
    sendError(
      res,
      429,
      "LIMIT_EXCEEDED",
      limitExceededMessage(details),
      details,
      buildDocsUrl(opts) ?? (isRateLimitDetails(details) ? "/help/article/rate-limit" : undefined),
    );
  },

  /**
   * 429 `PLAN_LIMIT_REACHED` — the org is at its plan's cap for a metered
   * resource. Not a rate limit: waiting does not clear it. The message is
   * built from the canonical tier table (shared/billing/plan-limit-copy.ts)
   * and names the plan that lifts the cap; `details.upgradeUrl` is the path.
   */
  planLimitReached(res: Response, details: PlanLimitDetails, opts?: ErrorOptions): void {
    sendError(res, 429, PLAN_LIMIT_REACHED, planLimitMessage(details), details, buildDocsUrl(opts));
  },

  /**
   * 402 for an action the account cannot pay for yet, with the step that
   * unlocks it. `code` is the machine-readable reason (e.g.
   * `PAX_CREDITS_REQUIRED`, `SEAT_PURCHASE_REQUIRED`) and `details.nextStep`
   * is the `{ label, href }` the client renders as the call to action.
   */
  refusedUntil(
    res: Response,
    code: string,
    message: string,
    details: { nextStep: { label: string; href: string } } & Record<string, unknown>,
    opts?: ErrorOptions,
  ): void {
    sendError(res, 402, code, message, details, buildDocsUrl(opts));
  },

  /**
   * 402 — the account can read everything but must resolve a billing state
   * (dunning read-only window, paused subscription) before mutating.
   */
  paymentRequired(res: Response, message: string, details?: unknown, opts?: ErrorOptions): void {
    sendError(res, 402, "PAYMENT_REQUIRED", message, details, buildDocsUrl(opts) ?? "/help/article/billing");
  },

  legalHoldActive(res: Response, message: string, details?: unknown, opts?: ErrorOptions): void {
    // 423 Locked — surface the FRCP 37(e) delete-block as a distinct status
    // so client UI can render a "this is under legal hold" panel rather than
    // a generic error. See server/services/legalHold.ts.
    sendError(res, 423, "LEGAL_HOLD_ACTIVE", message, details, buildDocsUrl(opts));
  },

  serviceUnavailable(res: Response, message?: string, opts?: ErrorOptions): void {
    // 503 — a dependency the request needs isn't configured/reachable right now
    // (e.g. no AI provider key set). Distinct from 500 so the client can render a
    // "temporarily unavailable, try later" state and retries are sane, rather than
    // treating it as a bug on our end.
    const finalMessage =
      message && message.length > 0
        ? message
        : "This feature is temporarily unavailable. Please try again in a few minutes.";
    sendError(res, 503, "SERVICE_UNAVAILABLE", finalMessage, undefined, buildDocsUrl(opts));
  },

  badGateway(res: Response, message?: string, opts?: ErrorOptions): void {
    // 502 — an upstream dependency we proxy returned an unusable response
    // (e.g. the Clerk reverse proxy). Distinct from 500 (our bug) and 503
    // (we're up but a dependency is unconfigured); the client should treat it
    // as a transient upstream problem and retry.
    const finalMessage =
      message && message.length > 0
        ? message
        : "An upstream service returned an unexpected response. Please try again in a moment.";
    sendError(res, 502, "BAD_GATEWAY", finalMessage, undefined, buildDocsUrl(opts));
  },

  gatewayTimeout(res: Response, message?: string, opts?: ErrorOptions): void {
    // 504 — an upstream dependency we proxy didn't respond in time (the Clerk
    // upstream timeout guard). Retry-safe by nature.
    const finalMessage =
      message && message.length > 0
        ? message
        : "An upstream service took too long to respond. Please try again in a moment.";
    sendError(res, 504, "GATEWAY_TIMEOUT", finalMessage, undefined, buildDocsUrl(opts));
  },

  internal(res: Response, error: unknown, opts?: ErrorOptions): void {
    // A missing AI provider is a config/operational state, not a code bug — every
    // route that funnels its AI failure through internal() should surface a 503,
    // not a 500. Detect the typed error by shape (no import of aiRouter — that
    // would invert the layering) and delegate. See aiRouter.NoAIProviderError.
    if (
      error instanceof Error &&
      ((error as { code?: string }).code === "NO_AI_PROVIDER" || error.name === "NoAIProviderError")
    ) {
      this.serviceUnavailable(
        res,
        "AI features are temporarily unavailable. Our team has been notified — please try again shortly.",
        opts,
      );
      return;
    }
        // Spend-guard refusals (G10): a concurrency or quota refusal caught inside
    // a route must keep its designed shape instead of collapsing to the
    // generic 500 below. The terminal handler already maps these for uncaught
    // throws; this mirrors that mapping for the route-level internal() path,
    // including the Retry-After header clients use to back off.
    if (
      error instanceof Error &&
      ((error as { code?: string }).code === "AI_CONCURRENCY_EXCEEDED" ||
        error.name === "AIConcurrencyExceeded")
    ) {
      setRetryAfter(res, resolveRetryAfter(error, 2));
      sendError(res, 429, "AI_CONCURRENCY_EXCEEDED", error.message, undefined, buildDocsUrl(opts));
      return;
    }
    if (
      error instanceof Error &&
      ((error as { code?: string }).code === "AI_QUOTA_UNAVAILABLE" ||
        error.name === "AIQuotaUnavailable")
    ) {
      setRetryAfter(res, resolveRetryAfter(error, 30));
      sendError(res, 503, "AI_QUOTA_UNAVAILABLE", error.message, undefined, buildDocsUrl(opts));
      return;
    }

// The shared monthly AI allowance (founder decision 2026-10-08): past it,
    // with no own AI key, a call is refused RECOVERABLY — 429 byok_required
    // with the path forward, never a 500. Shape-detected (utils does not
    // import services).
    if (error instanceof Error && (error as { code?: string }).code === "AI_ALLOWANCE_BYOK_REQUIRED") {
      const e = error as Error & { spentCents?: number; allowanceCents?: number; byokAvailable?: boolean; byokSettingsUrl?: string; addCreditsUrl?: string };
      this.limitExceeded(res, {
        reason: "byok_required",
        resourceType: "ai_requests",
        current: e.spentCents,
        threshold: e.allowanceCents,
        unit: "cents",
        remaining: 0,
        byokAvailable: e.byokAvailable ?? true,
        byokSettingsUrl: e.byokSettingsUrl ?? "/settings/byok",
        message: e.message,
        upgradeUrl: "/settings#billing",
        ...(e.addCreditsUrl ? { addCreditsUrl: e.addCreditsUrl } : {}),
      }, opts);
      return;
    }
    // A founder-plane write with no founder organization configured
    // (services/founder.ts FounderOrgUnresolvedError) is a deployment
    // configuration state, not a code bug — and the refusal to guess an org is
    // deliberate. Same shape detection.
    if (
      error instanceof Error &&
      ((error as { code?: string }).code === "FOUNDER_ORG_UNRESOLVED" || error.name === "FounderOrgUnresolvedError")
    ) {
      this.serviceUnavailable(res, "The founder workspace isn't configured on this deployment yet.", opts);
      return;
    }
    // Stripe refuses every Checkout Session that asks for automatic tax while
    // the Stripe account's Tax settings are not finished (Stripe error code
    // `stripe_tax_inactive`). That is an account setup state, not a code bug:
    // the customer gets a clear 503 instead of the generic 500, and the log
    // names the setting so the founder can see exactly what to finish. Tax is
    // NOT switched off here; whether to charge tax is a founder decision.
    // Shape-detected by the Stripe error code (utils does not import stripe).
    if (isStripeTaxInactive(error)) {
      // logger.error's second argument is the error itself; the detail goes
      // in metadata so the real logger prints it (an object passed second is
      // stringified to "[object Object]").
      logger.error("Stripe Tax is not set up, so Stripe refused to start checkout", undefined, {
        metadata: {
          code: "STRIPE_TAX_INACTIVE",
          fix: STRIPE_TAX_SETUP_FIX,
          stripeRequestId: (error as { requestId?: string }).requestId,
        },
      });
      sendError(res, 503, "CHECKOUT_UNAVAILABLE", CHECKOUT_UNAVAILABLE_COPY, undefined, buildDocsUrl(opts));
      return;
    }
    // A whole-book read that refused past its ceiling (DEFECT-0170) says so:
    // "nothing was truncated, contact support" — not a generic 500. Same
    // shape-detection as above, so utils does not import storage.
    if (error instanceof Error && error.name === "ExportTooLargeError") {
      sendError(res, 413, "EXPORT_TOO_LARGE", error.message);
      return;
    }
    // A property write carrying a value that is not a land status
    // (utils/landStatus.ts InvalidLandStatusError) is the caller's input, not
    // our bug: 400 with the allowed values, from any route that lands here.
    if (error instanceof Error && error.name === "InvalidLandStatusError") {
      sendError(res, 400, "INVALID_LAND_STATUS", error.message);
      return;
    }
    // A property write naming a parent parcel outside the caller's
    // organization (utils/parentParcel.ts) is the caller's input: 400.
    if (error instanceof Error && error.name === "ParentParcelNotFoundError") {
      sendError(res, 400, "INVALID_PARENT_PARCEL", error.message);
      return;
    }
    // In production we never leak the raw error to the client — it goes
    // to the logger so SRE can correlate via the request ID we surface
    // alongside the message. In dev we keep the underlying message so
    // local debugging stays painless.
    // No external links here: the copy previously pointed at
    // status.acreos.io, which was never stood up — a dead link inside an
    // error message reads as a second failure. Plain, honest, retryable.
    const prodMessage =
      "Something broke on our end. It's been logged automatically — please try again in a moment.";
    const message =
      process.env.NODE_ENV === "production"
        ? prodMessage
        : error instanceof Error
          ? error.message
          : prodMessage;

    logger.error("Internal server error", error instanceof Error ? error : undefined);
    sendError(
      res,
      500,
      "INTERNAL_ERROR",
      message,
      undefined,
      buildDocsUrl(opts) ?? "/help/article/internal-error",
      true,
    );
  },
} as const;
