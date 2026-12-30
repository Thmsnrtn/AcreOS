import * as Sentry from "@sentry/node";

let initialized = false;

/**
 * Drop expected 4xx errors before they hit Sentry. They're already in the
 * access logs and they swamp the free-tier quota. We treat them as "known
 * client errors" — anything 5xx still goes through.
 *
 * We also drop a small set of well-known client-disconnect / abort errors
 * that Node surfaces during normal request lifecycles.
 */
const NOISE_ERROR_NAMES = new Set([
  "AbortError",
  "RequestAbortedError",
  "NotAuthenticatedError", // 401 — captured at access log
]);

const NOISE_MESSAGE_PATTERNS = [
  /aborted$/i,
  /ECONNRESET/i,
  /Client network socket disconnected/i,
];

function shouldDropEvent(event: Sentry.ErrorEvent, hint?: Sentry.EventHint): boolean {
  // Drop expected 4xx — these belong in access logs, not Sentry.
  // Express/Sentry usually populates `event.contexts.response.status_code`,
  // and our middleware puts the status into `tags.http_status`.
  const tagStatus = Number((event.tags as Record<string, unknown> | undefined)?.["http_status"]);
  const ctxStatus = Number(
    (event.contexts as Record<string, { status_code?: number }> | undefined)?.response?.status_code,
  );
  const status = Number.isFinite(tagStatus) && tagStatus > 0
    ? tagStatus
    : Number.isFinite(ctxStatus) && ctxStatus > 0
      ? ctxStatus
      : 0;
  if (status >= 400 && status < 500) return true;

  const original = hint?.originalException as
    | { name?: string; message?: string; statusCode?: number; status?: number }
    | undefined;
  const errStatus = original?.statusCode ?? original?.status;
  if (typeof errStatus === "number" && errStatus >= 400 && errStatus < 500) return true;
  if (original?.name && NOISE_ERROR_NAMES.has(original.name)) return true;

  const msg = event.message || event.exception?.values?.[0]?.value || original?.message || "";
  if (msg && NOISE_MESSAGE_PATTERNS.some((re) => re.test(msg))) return true;

  return false;
}

/**
 * Initialize Sentry once at server startup.
 * No-op when SENTRY_DSN is not set (local dev / test environments).
 */
export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;
  if (initialized) return;

  // Release tag matches the client (VITE_GIT_SHA → SENTRY_RELEASE).
  // CI/Fly should set SENTRY_RELEASE=$VITE_GIT_SHA at deploy time so
  // server-side stack traces align with the same release as the
  // browser bundle's source maps.
  const release = process.env.SENTRY_RELEASE ?? process.env.VITE_GIT_SHA ?? undefined;

  // Cost-tuning: traces drop to 5% by default; founder can re-tune via env
  // without redeploy. Errors remain at 100% (we want every 5xx).
  const tracesRate = parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE ?? "0.05");

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? "development",
    ...(release ? { release } : {}),
    tracesSampleRate: Number.isFinite(tracesRate) && tracesRate >= 0 && tracesRate <= 1 ? tracesRate : 0.05,
    beforeSend(event, hint) {
      // Drop expected 4xx — they belong in access logs, not Sentry.
      if (shouldDropEvent(event, hint)) return null;

      // Never send sensitive auth / session data to Sentry
      if (event.request?.headers) {
        delete event.request.headers["cookie"];
        delete event.request.headers["authorization"];
        delete event.request.headers["x-csrf-token"];
      }

      // Pillar D / D7 — strip PII (SSN, credit cards, email, phone) from
      // event payload before it leaves the box. Uses the same redactor as
      // server/utils/logger.ts. Lazy import to avoid a startup cycle.
      try {
        // Inline reference to avoid circular import with logger.ts
        // (logger doesn't import sentry; we import logger here lazily).
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { redactPII } = require("./logger") as { redactPII: (s: string) => string };
        if (event.message) event.message = redactPII(event.message);
        if (event.exception?.values) {
          for (const ex of event.exception.values) {
            if (ex.value) ex.value = redactPII(ex.value);
          }
        }
        if (event.request?.data && typeof event.request.data === "string") {
          event.request.data = redactPII(event.request.data);
        }
        // The request URL and query string carry URL bearer secrets
        // (server/utils/urlSecrets.ts); redactPII masks them.
        if (typeof event.request?.url === "string") event.request.url = redactPII(event.request.url);
        const qs = event.request?.query_string;
        if (typeof qs === "string") {
          event.request!.query_string = redactPII(qs.startsWith("?") ? qs : `?${qs}`).replace(/^\?/, "");
        } else if (qs !== undefined && event.request) {
          // Object or [key, value][] form: re-encode and mask the same way.
          const params = new URLSearchParams(qs as Record<string, string> | Array<[string, string]>);
          event.request.query_string = redactPII(`?${params.toString()}`).replace(/^\?/, "");
        }
        if (typeof event.transaction === "string") event.transaction = redactPII(event.transaction);
      } catch {
        /* redactor failure must never block the Sentry pipeline */
      }
      return event;
    },
  });

  initialized = true;
}

/**
 * The result of a founder-initiated Sentry check. Each variant says only what
 * this process can know: whether a DSN is set, whether Sentry was initialised
 * here, and whether the event left the local transport queue. Whether Sentry
 * ACCEPTED it is only visible in Sentry, so no variant claims that.
 */
export type SentryCheckResult =
  | { status: "not_configured" }
  | { status: "not_initialized" }
  | { status: "sent"; eventId: string }
  | { status: "unconfirmed"; eventId: string };

/** Tag every check event carries, so it can be found (and filtered) in Sentry. */
export const SENTRY_CHECK_TAG = "acreos_sentry_check";

/**
 * Send one tagged info-level event and wait for the transport to drain.
 * Nothing is sent when no DSN is set or Sentry was never initialised.
 */
export async function sendSentryCheck(timeoutMs = 5000): Promise<SentryCheckResult> {
  if (!process.env.SENTRY_DSN) return { status: "not_configured" };
  if (!initialized) return { status: "not_initialized" };
  const eventId = Sentry.captureMessage("RangeMeridian Sentry check (founder-initiated)", {
    level: "info",
    tags: { [SENTRY_CHECK_TAG]: "1" },
  });
  const drained = await Sentry.flush(timeoutMs);
  return drained ? { status: "sent", eventId } : { status: "unconfirmed", eventId };
}

/**
 * Capture an exception manually (e.g. inside try/catch blocks
 * where you still want to re-throw or handle the error yourself).
 */
export function captureException(err: unknown, context?: Record<string, unknown>): void {
  if (!initialized) return;
  Sentry.withScope((scope) => {
    if (context) scope.setExtras(context);
    Sentry.captureException(err);
  });
}

/**
 * Attach the current authenticated user to Sentry events for the
 * lifetime of the request. Call this from a middleware after auth.
 */
export function setSentryUser(user: { id: string | number; email?: string; orgId?: number }): void {
  if (!initialized) return;
  Sentry.setUser({
    id: String(user.id),
    email: user.email,
    // Custom tag — useful for multi-tenant debugging
    ...(user.orgId !== undefined ? { segment: `org-${user.orgId}` } : {}),
  });
}

export { Sentry };
