/**
 * Plain-English error classification.
 *
 * Voice rules: see `docs/voice.md`. Errors must explain *why* in plain English
 * and offer a CTA. Classification is status-code first, message second; we only
 * fall back to free-text matching when no status is available.
 */

import { PLAN_LIMIT_REACHED } from "@shared/billing/plan-limit-code";

export type ErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation"
  | "rate_limited"
  | "plan_limit"
  | "server"
  | "network"
  | "timeout"
  | "unknown";

interface ErrorShape {
  status?: number;
  message?: string;
}

function shapeFromError(error: unknown): ErrorShape {
  if (!error) return {};
  if (error instanceof Error) {
    const anyErr = error as Error & { status?: number; statusCode?: number };
    return {
      status: anyErr.status ?? anyErr.statusCode,
      message: error.message,
    };
  }
  if (typeof error === "object") {
    const obj = error as { status?: number; statusCode?: number; message?: string };
    return { status: obj.status ?? obj.statusCode, message: obj.message };
  }
  if (typeof error === "string") return { message: error };
  return {};
}

/**
 * Classify an error into a stable kind using status code first, then message
 * heuristics. Status codes come from `apiRequest` which throws Error instances
 * whose message starts with "<status>:" — we parse that as a fallback.
 */
/** The parsed server body an `ApiError` carries, read by shape (no import cycle). */
function serverBody(error: unknown): { error?: unknown; message?: unknown } | null {
  const body = (error as { body?: unknown } | null | undefined)?.body;
  return body && typeof body === "object" ? (body as { error?: unknown; message?: unknown }) : null;
}

export function classifyError(error: unknown): ErrorKind {
  const { status, message } = shapeFromError(error);

  // A plan cap is a 429 too, but it is not a rate limit: waiting does not
  // clear it, so "try again in a moment" is wrong advice. The server's code
  // says which it is; read it before the status.
  if (serverBody(error)?.error === PLAN_LIMIT_REACHED) return "plan_limit";

  // Prefer numeric status when available.
  if (typeof status === "number") {
    if (status === 401) return "unauthorized";
    if (status === 403) return "forbidden";
    if (status === 404) return "not_found";
    if (status === 409) return "conflict";
    if (status === 422) return "validation";
    if (status === 429) return "rate_limited";
    if (status >= 500 && status <= 599) return "server";
  }

  if (!message) return "unknown";

  // Status-prefix pattern from apiRequest: "401: ..." etc.
  const prefixMatch = message.match(/^(\d{3})\b/);
  if (prefixMatch) {
    const code = Number(prefixMatch[1]);
    if (code === 401) return "unauthorized";
    if (code === 403) return "forbidden";
    if (code === 404) return "not_found";
    if (code === 409) return "conflict";
    if (code === 422) return "validation";
    if (code === 429) return "rate_limited";
    if (code >= 500 && code <= 599) return "server";
  }

  const lower = message.toLowerCase();
  if (lower.includes("unauthorized") || lower.includes("not signed in")) return "unauthorized";
  if (lower.includes("forbidden") || lower.includes("permission")) return "forbidden";
  if (lower.includes("not found")) return "not_found";
  if (lower.includes("validation") || lower.includes("invalid")) return "validation";
  if (lower.includes("rate limit") || lower.includes("too many")) return "rate_limited";
  if (lower.includes("timeout") || lower.includes("timed out")) return "timeout";
  if (lower.includes("network") || lower.includes("fetch") || lower.includes("offline")) {
    return "network";
  }
  if (lower.includes("500") || lower.includes("server")) return "server";

  return "unknown";
}

/**
 * Plain-English message for a classified error. Each message explains *why*
 * and includes a CTA. Voice rules in `docs/voice.md`.
 */
export function getErrorMessage(error: unknown): string {
  const kind = classifyError(error);
  switch (kind) {
    case "unauthorized":
      return "You're signed out. Refresh and sign back in.";
    case "forbidden":
      return "You don't have permission for that. Ask the org owner if you need access.";
    case "not_found":
      return "We couldn't find that. It may have been deleted.";
    case "conflict": {
      // Someone else changed the record after it was opened (DEFECT-0276 (2)).
      // The server says what moved; without its sentence, say what to do.
      const sent = serverBody(error)?.message;
      return typeof sent === "string" && sent.trim() !== ""
        ? sent.trim()
        : "This was changed somewhere else after you opened it. Reload it and try again.";
    }
    case "validation":
      return "We couldn't process that — check the highlighted fields.";
    case "rate_limited":
      return `A lot was asked for at once, so this was held back. Try again ${retryWhen(retryAfterSecondsOf(error))}.`;
    case "plan_limit": {
      // Built server-side from the plan table — render it as sent.
      const sent = serverBody(error)?.message;
      return typeof sent === "string" && sent.length > 0
        ? sent
        : "You've reached a limit on your current plan. See Settings → Billing for plans that lift it.";
    }
    case "server":
      return "That one's on us — give it a second and try again. Still stuck? We're already looking.";
    case "network":
      return "Connection issue. Check your internet.";
    case "timeout":
      return "That took too long. Check your connection and try again.";
    default: {
      // Fall back to the raw message if it's already plain-English-ish.
      if (error instanceof Error && error.message && !/^\d{3}\b/.test(error.message)) {
        return error.message;
      }
      return "Something didn't work. Try again in a moment.";
    }
  }
}

/**
 * Short title suitable for toast headers / error cards.
 */
export function getErrorTitle(error: unknown): string {
  const kind = classifyError(error);
  switch (kind) {
    case "unauthorized":
      return "Signed out";
    case "forbidden":
      return "No permission";
    case "not_found":
      return "Not found";
    case "conflict":
      return "Changed elsewhere";
    case "validation":
      return "Check your input";
    case "rate_limited":
      return "That didn't go through";
    case "plan_limit":
      return "Plan limit reached";
    case "server":
      return "That's on us";
    case "network":
      return "Connection issue";
    case "timeout":
      return "Took too long";
    default:
      return "Something didn't work";
  }
}

/** Seconds the server asked us to wait, when the error carries it (ApiError.retryAfterSeconds). */
export function retryAfterSecondsOf(error: unknown): number | null {
  const v = (error as { retryAfterSeconds?: unknown } | null | undefined)?.retryAfterSeconds;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.ceil(v) : null;
}

/** "in 12 seconds" / "in about 2 minutes"; "in a moment" when the server named no wait. */
export function retryWhen(seconds: number | null): string {
  if (seconds === null) return "in a moment";
  if (seconds < 60) return `in ${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `in about ${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** True for a rate limit. A plan cap is a 429 too, and waiting does not lift that one. */
export function isThrottleError(error: unknown): boolean {
  return classifyError(error) === "rate_limited";
}

/** True for 401 / "unauthorized" classification. */
export function isAuthError(error: unknown): boolean {
  return classifyError(error) === "unauthorized";
}

/** True for 403 / "forbidden" classification. */
export function isPermissionError(error: unknown): boolean {
  return classifyError(error) === "forbidden";
}

/**
 * Errors safe to retry automatically. Keep this conservative: never retry
 * 4xx (the request itself is bad) and never retry 401/403 (no point).
 */
export function isRetryableError(error: unknown): boolean {
  const kind = classifyError(error);
  return kind === "network" || kind === "timeout" || kind === "server" || kind === "rate_limited";
}

/**
 * React-Query retry callback. Caps at 1 retry (2 total attempts) so a failing
 * query never blocks the UI for more than ~2s of retry backoff. Previously
 * 3 retries with exponential backoff felt like a broken page.
 */
export function shouldRetry(error: unknown, attempt: number): boolean {
  if (attempt >= 1) return false;
  return isRetryableError(error);
}

const LIMITER_VOICE = /requests faster than|slow down|too many requests/i;

/**
 * The sentence the server sent for a refused write, or null when it sent none.
 *
 * `ApiError.message` is `"<status>: <text>"`, and `getErrorMessage` hides that
 * behind generic copy ("Something didn't work", "check the highlighted
 * fields") — so a refused create/record told the customer nothing about WHY.
 * The refusal's own words live on `body.message`; this reads them, for a
 * client-error status only (a 5xx is ours to apologise for, not to quote).
 */
export function serverSentence(error: unknown): string | null {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== "number" || status < 400 || status >= 500) return null;
  const sent = serverBody(error)?.message;
  // A limiter's own sentence ("You're sending requests faster than…", "Please
  // slow down") blames the customer for what the app asked for.
  if (typeof sent === "string" && isThrottleError(error) && LIMITER_VOICE.test(sent)) return null;
  return typeof sent === "string" && sent.trim() !== "" ? sent.trim() : null;
}

/** What to tell the customer about a refused write: the server's sentence, else the plain-English fallback. */
export function refusalMessage(error: unknown): string {
  return serverSentence(error) ?? getErrorMessage(error);
}

/**
 * Words on their way to a pop-up. About 380 screens pass `error.message`
 * straight in, and an `ApiError` starts it with its status ("400: There is no
 * price…"); some then add ". Your inputs are kept." to a sentence that already
 * ended. Done where the pop-up is drawn, so a new screen can't bring it back.
 */
export function popUpText(text: string): string {
  return text
    .replace(/(^|[.!?] )[45]\d{2}: +(?=\S)/g, "$1")
    .replace(/([.!?])\.(?=\s|$)/g, (both, end: string, at: number, whole: string) =>
      end === "." && whole[at - 1] === "." ? both : end);
}
