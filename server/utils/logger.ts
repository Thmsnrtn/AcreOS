import type { Request, Response, NextFunction } from "express";
import { captureException } from "./sentry";
import { currentTraceContext } from "./traceContext";
import { replaceEmailSpans } from "@shared/security/emailSpans";
import { redactUrlSecrets } from "./urlSecrets";

export type LogLevel = "info" | "warn" | "error" | "debug";

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  source?: string;
  requestId?: string;
  /** L4 — W3C trace_id (32-char hex). Auto-stamped from AsyncLocalStorage. */
  traceId?: string;
  /** L4 — W3C span_id (16-char hex). Auto-stamped from AsyncLocalStorage. */
  spanId?: string;
  userId?: string;
  organizationId?: number;
  /**
   * Alias for `organizationId`. Many callers use `orgId` as a shorthand;
   * accepting it here avoids forcing 50+ call sites to rename the key.
   * Both fields survive into the serialized log; downstream consumers
   * should prefer `organizationId` for canonical filtering.
   */
  orgId?: number;
  /**
   * Free-form structured tags. Routes/services pass arbitrary call-site
   * context (agent name, job key, ...) under the canonical fields and
   * also via top-level extras. The type is wide on purpose; downstream
   * serializers normalize before writing.
   */
  agent?: string;
  metadata?: Record<string, unknown>;
  /**
   * Error context. Accepted shapes:
   *   - { name, message, stack } — explicit Error-like context
   *   - string                   — coerced into { message: string }
   *   - Error                    — coerced via instanceof check
   * Logger functions normalize before serialization.
   */
  error?: { name: string; message: string; stack?: string } | string | Error;
  [key: string]: unknown;
}

interface RequestLogEntry extends LogEntry {
  method: string;
  path: string;
  statusCode?: number;
  duration?: number;
  userAgent?: string;
  ip?: string;
}

function formatTimestamp(): string {
  return clock.now().toISOString();
}

// ─── Pillar D / D7 — PII redaction ─────────────────────────────────────────
//
// Every log line passes through `redactPII` before serialization. Patterns
// are deliberately conservative (precision > recall) so that legitimate
// debug output isn't mangled. To bypass for a specific call site, pass
// `metadata: { __pii_safe: true }` — the redactor honors the flag.
//
// Pillar D / D7. The same redactor is used by sentry.ts beforeSend.

// Email is redacted by `replaceEmailSpans` (word-boundary dialect), between
// the card and phone passes: the unanchored email expression backtracks
// quadratically on a long run of domain characters, and this runs on every
// log line.
const PII_PATTERNS: Array<[RegExp, string] | "email"> = [
  // SSN / TIN — 3-2-4 digit groups with optional dashes/spaces
  [/\b(?<!\d-)\d{3}[-\s]?\d{2}[-\s]?\d{4}(?!-\d)\b/g, "***-**-****"],
  // Visa / MC / Amex / Disc — 13-16 digit runs with reasonable structure
  [/\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6011)[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{1,4}\b/g, "****-****-****-****"],
  "email",
  // E.164-ish + common US 10-digit phone
  [/\b\+?1?[-\s.]?\(?\d{3}\)?[-\s.]?\d{3}[-\s.]?\d{4}\b/g, "[redacted-phone]"],
];

export function redactPII(input: string): string {
  // URL bearer secrets first (portal tokens, signer `t=`, OAuth `code=`): see
  // server/utils/urlSecrets.ts. Sentry's beforeSend shares this function.
  let out = redactUrlSecrets(input);
  for (const pass of PII_PATTERNS) {
    out =
      pass === "email"
        ? replaceEmailSpans(out, { wordBoundaries: true }, () => "[redacted-email]")
        : out.replace(pass[0], pass[1]);
  }
  return out;
}

/** An Error's own fields are not enumerable, so walked as an object it comes out `{}`. */
const errorFields = (e: Error) => ({ name: e.name, message: e.message, stack: e.stack });

function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redactPII(v);
  if (v instanceof Error) return redactValue(errorFields(v));
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = redactValue(val);
    }
    return out;
  }
  return v;
}

/** URL-secret pass alone, for `__pii_safe` lines: that flag waives the PII
 * patterns, never credential masking. */
function redactUrlSecretsDeep(v: unknown): unknown {
  if (typeof v === "string") return redactUrlSecrets(v);
  if (v instanceof Error) return redactUrlSecretsDeep(errorFields(v));
  if (Array.isArray(v)) return v.map(redactUrlSecretsDeep);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = redactUrlSecretsDeep(val);
    }
    return out;
  }
  return v;
}

function formatLogEntry(entry: LogEntry): string {
  const parts = [
    `[${entry.timestamp}]`,
    `[${entry.level.toUpperCase()}]`,
    entry.source ? `[${entry.source}]` : "",
    entry.requestId ? `[req:${entry.requestId}]` : "",
    entry.message,
  ].filter(Boolean);

  let logLine = parts.join(" ");

  if (entry.metadata && Object.keys(entry.metadata).length > 0) {
    logLine += ` :: ${JSON.stringify(entry.metadata)}`;
  }

  if (entry.error) {
    if (typeof entry.error === "string") {
      logLine += ` :: Error: ${entry.error}`;
    } else {
      logLine += ` :: Error: ${entry.error.name}: ${entry.error.message}`;
    }
  }

  return logLine;
}

// Task #155: In production, emit structured JSON for log aggregators (Datadog, Logtail, etc.)
// In development, use human-readable format for readability.
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// One physical line per entry: message text can carry user-provided values,
// and an embedded newline would let a request forge extra log lines. JSON
// already escapes them; the dev format interpolates raw text, so strip both.
function toSingleLine(s: string): string {
  return s.replace(/[\r\n\u2028\u2029]+/g, " ");
}

function serializeEntry(entry: LogEntry): string {
  if (IS_PRODUCTION) {
    // Structured JSON — one log line per entry for aggregator parsing
    return toSingleLine(JSON.stringify(entry));
  }
  return toSingleLine(formatLogEntry(entry));
}

// ─── Pillar 9.3 — per-request log budget ───────────────────────────────────
//
// A handler that fires more than LOG_BUDGET_PER_REQUEST info logs is almost
// certainly chatty by accident — a loop logging each iteration, a debug
// spew that escaped into a hot path, etc. Hard-blocking would lose
// observability; instead, after the budget is exhausted we transparently
// demote remaining info logs to debug. The first N still surface at full
// fidelity; the rest stay in the dev console without flooding aggregators
// like Datadog / Logtail (where ingestion is the unit cost).
//
// Counters live on the Express request via AsyncLocalStorage. When we're
// not inside a request context (worker jobs, scheduled tasks, boot), the
// budget is a no-op and every info log flows through normally.

import { AsyncLocalStorage } from "node:async_hooks";
import { clock } from "./clock";

export const LOG_BUDGET_PER_REQUEST = 5;

interface RequestLogBudget {
  count: number;
}

const requestLogContext = new AsyncLocalStorage<RequestLogBudget>();

/**
 * Run `fn` inside a per-request log-budget context. After
 * LOG_BUDGET_PER_REQUEST info calls, additional info logs are demoted
 * to debug. Wraps middleware setup so handlers don't need to know.
 */
export function withRequestLogBudget<T>(fn: () => T): T {
  return requestLogContext.run({ count: 0 }, fn);
}

function shouldDemoteInfoToDebug(): boolean {
  const ctx = requestLogContext.getStore();
  if (!ctx) return false;
  ctx.count += 1;
  return ctx.count > LOG_BUDGET_PER_REQUEST;
}

/** Fields the logger itself sets or that carry ids, never free text. Every
 * other top-level option is scrubbed like `metadata`. */
const STRUCTURAL_LOG_FIELDS = new Set([
  "timestamp",
  "level",
  "message",
  "metadata",
  "source",
  "requestId",
  "traceId",
  "spanId",
  "userId",
  "organizationId",
  "orgId",
]);

function log(level: LogLevel, message: string, options: Partial<LogEntry> = {}): void {
  // Pillar 9.3 — demote info logs past the per-request budget.
  if (level === "info" && shouldDemoteInfoToDebug()) {
    level = "debug";
  }

  // Pillar D / D7 — strip PII unless explicitly waived. Callers can pass
  // `metadata: { __pii_safe: true }` for messages where the format guarantees
  // no PII leak (e.g. metric names + numeric values).
  const piiSafe = (options.metadata as Record<string, unknown> | undefined)?.__pii_safe === true;
  // `__pii_safe` waives the PII patterns only; URL bearer secrets are masked
  // on every line regardless.
  const safeMessage = piiSafe ? redactUrlSecrets(message) : redactPII(message);
  const scrub = piiSafe ? redactUrlSecretsDeep : redactValue;
  const safeMetadata = scrub(options.metadata) as Record<string, unknown> | undefined;
  // Free-form top-level extras (`logger.warn(msg, { path, ip })`) and the
  // error are serialised into the production JSON line exactly like metadata,
  // so they are scrubbed exactly like metadata. Before 2026-12-10 only the
  // message and `metadata` were, and a URL or email passed top-level was
  // written verbatim.
  const safeExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(options)) {
    if (STRUCTURAL_LOG_FIELDS.has(k)) continue;
    safeExtras[k] = scrub(v);
  }

  // L4 — stamp W3C trace context onto every log line. When we're outside a
  // request (worker, scheduled job, boot) the context is null and these
  // fields stay absent so consumers can filter on their presence.
  const trace = currentTraceContext();

  const entry: LogEntry = {
    timestamp: formatTimestamp(),
    level,
    message: safeMessage,
    ...options,
    ...safeExtras,
    metadata: safeMetadata,
    ...(trace
      ? {
          traceId: trace.traceId,
          spanId: trace.spanId,
          // requestId only set if the caller didn't already provide one.
          ...(options.requestId ? {} : { requestId: trace.correlationId }),
        }
      : {}),
  };

  const line = serializeEntry(entry);

  switch (level) {
    case "error":
      console.error(line);
      if (!IS_PRODUCTION && typeof entry.error === "object" && entry.error !== null && "stack" in entry.error && entry.error.stack) {
        console.error(entry.error.stack);
      }
      break;
    case "warn":
      console.warn(line);
      break;
    case "debug":
      if (!IS_PRODUCTION) {
        console.debug(line);
      }
      break;
    default:
      console.log(line);
  }
}

/**
 * Normalize whatever the caller passed as the second arg into a
 * Partial<LogEntry>. The legacy signature was `(message, options?)`
 * with `options` as a structured Partial<LogEntry>, but the actual call
 * sites pass a wide variety of shapes: Error, unknown (caught), strings.
 * Coerce them all here so info/warn/debug accept the same wide input as
 * error().
 */
function normalizeOptions(input?: unknown): Partial<LogEntry> | undefined {
  if (input == null) return undefined;
  if (input instanceof Error) {
    return { error: { name: input.name, message: input.message, stack: input.stack } };
  }
  if (typeof input === "string") return { error: input };
  if (typeof input === "object") {
    // `{ message: err.message }` is the reason, not a new text for the line.
    const { message, ...rest } = input as Record<string, unknown>;
    if (typeof message !== "string") return rest as Partial<LogEntry>;
    const { name, stack, ...others } = rest;
    return {
      ...others,
      error: (others.error as LogEntry["error"]) ?? {
        name: typeof name === "string" ? name : "UnknownError",
        message,
        ...(typeof stack === "string" ? { stack } : {}),
      },
    };
  }
  return { error: String(input) };
}

export const logger = {
  info(message: string, options?: Partial<LogEntry> | Error | unknown): void {
    log("info", message, normalizeOptions(options));
  },

  warn(message: string, options?: Partial<LogEntry> | Error | unknown): void {
    log("warn", message, normalizeOptions(options));
  },

  /**
   * The second argument is the thing that went wrong, or details about it, in
   * the shape info/warn take: `logger.error("failed", { jobId, error })`. Until
   * 2026-12-26 such an object was turned into text and every one of those lines
   * read "[object Object]".
   */
  error(message: string, error?: Error | unknown, options?: Partial<LogEntry>): void {
    if (typeof error !== "object" || error === null || error instanceof Error) {
      const errorDetails = error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : error
          ? { name: "UnknownError", message: String(error) }
          : undefined;
      log("error", message, { ...options, error: errorDetails });
      return;
    }
    const details = normalizeOptions(error) ?? {};
    const metadata = details.metadata || options?.metadata ? { ...details.metadata, ...options?.metadata } : undefined;
    try {
      log("error", message, { ...details, ...options, metadata });
    } catch {
      // Something thrown that cannot be written out (a cycle, a BigInt): the line still goes out.
      log("error", message, { ...options, error: { name: "UnknownError", message: "details could not be written" } });
    }
  },

  debug(message: string, options?: Partial<LogEntry> | Error | unknown): void {
    log("debug", message, normalizeOptions(options));
  },

  request(req: Request, options?: Partial<RequestLogEntry>): void {
    const entry: RequestLogEntry = {
      timestamp: formatTimestamp(),
      level: "info",
      message: `${req.method} ${req.path}`,
      method: req.method,
      path: req.path,
      userAgent: req.get("user-agent"),
      ip: req.ip || req.socket.remoteAddress,
      source: "http",
      ...options,
    };

    if (req.user?.id) {
      entry.userId = req.user.id;
    }

    log("info", formatLogEntry(entry));
  },

  response(req: Request, res: Response, duration: number, options?: Partial<RequestLogEntry>): void {
    const level: LogLevel = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
    
    const entry: RequestLogEntry = {
      timestamp: formatTimestamp(),
      level,
      message: `${req.method} ${req.path} ${res.statusCode} in ${duration}ms`,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      duration,
      source: "http",
      ...options,
    };

    log(level, formatLogEntry(entry));
  },
};

let requestCounter = 0;

function generateRequestId(): string {
  requestCounter++;
  return `${clock.nowMs()}-${requestCounter}`;
}

export function requestLoggingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startTime = clock.nowMs();
  const requestId = generateRequestId();

  (req as Request & { requestId: string }).requestId = requestId;
  // Task #155: Propagate request ID to client for correlation with server logs
  res.setHeader("X-Request-Id", requestId);

  // Pillar 9.3 — open a per-request log-budget context.  Info calls past
  // LOG_BUDGET_PER_REQUEST get auto-demoted to debug so a single chatty
  // handler can't drown out aggregator-bound output.
  withRequestLogBudget(() => {
    if (req.path.startsWith("/api")) {
      logger.debug(`Incoming request: ${req.method} ${req.path}`, {
        source: "http",
        requestId,
        metadata: {
          query: Object.keys(req.query).length > 0 ? req.query : undefined,
          contentType: req.get("content-type"),
        },
      });
    }

    res.on("finish", () => {
      const duration = clock.nowMs() - startTime;

      if (req.path.startsWith("/api")) {
        // Pillar 9.3 — demote successful response logs to debug.  4xx
        // and 5xx remain at warn/error per the logger.response level
        // ladder; only 2xx is noise on the hot path.
        if (res.statusCode < 400) {
          logger.debug(`${req.method} ${req.path} ${res.statusCode} in ${duration}ms`, {
            source: "http",
            requestId,
            metadata: { statusCode: res.statusCode, duration },
          });
        } else {
          logger.response(req, res, duration, { requestId });
        }
      }
    });

    next();
  });
}

export function errorLoggingMiddleware(err: Error, req: Request, res: Response, next: NextFunction): void {
  const requestId = (req as Request & { requestId?: string }).requestId;
  const status = (err as Error & { status?: number; statusCode?: number }).status ||
                 (err as Error & { status?: number; statusCode?: number }).statusCode || 500;

  logger.error(`Request error: ${req.method} ${req.path}`, err, {
    source: "http",
    requestId,
    metadata: { statusCode: status },
  });

  // Forward 5xx errors to Sentry; skip expected client errors
  if (status >= 500) {
    captureException(err, { requestId, method: req.method, path: req.path });
  }

  next(err);
}

export default logger;
