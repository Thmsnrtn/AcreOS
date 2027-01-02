import crypto from "crypto";
import { OWN_DOMAINS } from "@shared/brand";
import type { Request, Response, NextFunction } from "express";
import { e2eTestAuthEnabled } from "../auth/testAuth";
import { sendError } from "../utils/errors";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";

// ─── F-A05-1: Per-request CSP nonce ─────────────────────────────────────────
// In production, generate a unique nonce per response and embed it in the CSP.
// The nonce must also be injected into the HTML shell (see static.ts / index.html).
// In development, fall back to 'unsafe-inline'/'unsafe-eval' for HMR compatibility.
// The nonce is stored in res.locals.cspNonce for use by the static file server.

// Routes that are allowed to render inside a third-party iframe. The
// public Land Deal Calculator, Land Credit Score, and Parcel Check are
// intentionally embeddable on partner land-investing sites; nothing else
// is. Keep this allow-list narrow — every entry here is a clickjacking
// attack surface we accept the cost of in exchange for distribution.
const IFRAME_ALLOWED_PATHS = new Set<string>([
  "/tools/calculator/embed",
  "/land-credit-score/embed",
  "/tools/parcel-check/embed",
]);

function isIframeAllowed(path: string): boolean {
  return IFRAME_ALLOWED_PATHS.has(path);
}

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  // Skip CSP for Clerk proxy — Clerk manages its own headers
  if (req.path.startsWith("/__clerk")) return next();

  res.setHeader("X-Content-Type-Options", "nosniff");
  // X-Frame-Options is set per-path. Default: DENY (no iframes anywhere).
  // The embed route opts in to ALLOWALL so partners can drop an
  // <iframe src="https://acreos.io/tools/calculator/embed"> into their
  // own pages. ALLOWALL is non-standard but widely supported; the
  // canonical modern equivalent is the frame-ancestors CSP directive
  // (set below).
  const embedFriendly = isIframeAllowed(req.path);
  res.setHeader("X-Frame-Options", embedFriendly ? "ALLOWALL" : "DENY");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // Scope powerful features to our OWN origin (self), not blanket-disable them:
  // Drive Mode / Field Scout / Map locate-me need geolocation, the field scanner
  // needs camera, and voice capture (Pax rail, field notes) needs the microphone.
  // A blanket `geolocation=()` disables the feature at the document level, which no
  // browser/OS setting can override — that silently killed those flows for every
  // web user. `(self)` grants our origin while still denying third-party iframes.
  // interest-cohort=() stays fully off (FLoC opt-out).
  res.setHeader("Permissions-Policy", "geolocation=(self), microphone=(self), camera=(self), interest-cohort=()");

  // Generate a per-request nonce for inline scripts/styles.
  // Available to downstream handlers (e.g. static.ts) via res.locals.cspNonce.
  const nonce = crypto.randomBytes(16).toString("base64");
  res.locals.cspNonce = nonce;

  const isDev = process.env.NODE_ENV !== "production";

  const scriptSrcSources = [
    "'self'",
    "https://js.stripe.com",
    "https://*.clerk.accounts.dev",
    "https://challenges.cloudflare.com",
    // PostHog ships array.js + config from a CDN subdomain
    // (us-assets.i.posthog.com) distinct from its event-ingest host
    // (us.i.posthog.com). Wildcard covers EU + other regions for
    // cross-region resilience. Without this entry the SDK fails CSP on
    // every page load — analytics were silently dead pre-audit.
    "https://*.i.posthog.com",
  ];

  if (isDev) {
    // Dev needs both unsafe-eval (Vite HMR / source maps) AND unsafe-inline
    // (the @vitejs/plugin-react preamble is injected as an inline <script>
    // without our per-request nonce). Per CSP spec, 'unsafe-inline' is
    // silently ignored when a nonce is also present — so dev intentionally
    // omits the nonce and relies on unsafe-inline alone. Prod keeps the
    // nonce-only path; nothing relaxes.
    scriptSrcSources.push("'unsafe-eval'");
    scriptSrcSources.push("'unsafe-inline'");
  } else {
    scriptSrcSources.push(`'nonce-${nonce}'`);
  }

  const cspDirectives = [
    "default-src 'self'",
    `script-src ${scriptSrcSources.join(" ")}`,
    // Fonts are self-hosted from /fonts/* per design-system §0.1 — no
    // runtime Google Fonts CDN. The map engine (MapLibre) CSS is bundled.
    `style-src 'self' 'unsafe-inline'`,
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    // F-D09: Sentry ingest endpoints must be in connect-src or every event
    // POST is refused and the dashboard sees nothing. Whitelist the wildcard
    // (Sentry assigns per-org subdomains like o4511…ingest.us.sentry.io).
    // PostHog ingest + asset CDN: wildcard covers us/eu/asset subdomains.
    // Map engine (W2): OpenFreeMap vector tiles/styles/glyphs, USGS The
    // National Map NAIP imagery, and the AWS terrain DEM tiles.
    "connect-src 'self' https://api.stripe.com https://tiles.openfreemap.org https://basemap.nationalmap.gov https://imagery.nationalmap.gov https://s3.amazonaws.com https://*.clerk.accounts.dev https://*.clerk.dev https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.ingest.de.sentry.io https://*.i.posthog.com wss: ws:",
    "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://*.clerk.accounts.dev https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // frame-ancestors is the modern (CSP-level) replacement for
    // X-Frame-Options. Modern browsers honour CSP over the legacy
    // header, so the X-Frame-Options ALLOWALL above is functionally
    // dead unless this directive also opens up — keep the two in sync.
    `frame-ancestors ${embedFriendly ? "*" : "'none'"}`,
  ];

  // Only upgrade to HTTPS in production — but NOT under E2E test-auth, where
  // the suite runs the production build over plain HTTP on localhost. HSTS /
  // upgrade-insecure-requests would make WebKit force HTTPS on localhost and
  // fail every resource load with a TLS error. e2eTestAuthEnabled() is false
  // on Fly, so real production HSTS is unaffected.
  const isProd = process.env.NODE_ENV === "production" && !e2eTestAuthEnabled();
  if (isProd) {
    cspDirectives.push("upgrade-insecure-requests");
    // Task #F-A05-2: CSP violation reporting endpoint
    cspDirectives.push("report-uri /api/csp-report");
  }

  res.setHeader("Content-Security-Policy", cspDirectives.join("; "));

  if (isProd) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  }

  next();
}

const ALLOWED_ORIGINS: (string | RegExp)[] = [];

// Only allow localhost origins in non-production environments
if (process.env.NODE_ENV !== "production") {
  ALLOWED_ORIGINS.push(
    "http://localhost:3000",
    "http://localhost:5000",
    "http://localhost:8080",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:5000",
    "http://127.0.0.1:8080",
  );
}

// Add production domain from APP_URL env var
if (process.env.APP_URL) {
  try {
    const appUrl = new URL(process.env.APP_URL);
    ALLOWED_ORIGINS.push(appUrl.origin);
    // Served on one of our own domains: accept the others too, so a page still
    // open on the earlier address keeps working through a domain move. A
    // staging or self-hosted APP_URL is none of them and gains nothing.
    if (OWN_DOMAINS.includes(appUrl.hostname)) ALLOWED_ORIGINS.push(...OWN_DOMAINS.map((d) => `https://${d}`));
  } catch {
    // Invalid APP_URL, skip
  }
}

export function corsMiddleware(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  
  if (origin) {
    const isAllowed = ALLOWED_ORIGINS.some((allowed) => {
      if (typeof allowed === "string") {
        return allowed === origin;
      }
      return allowed.test(origin);
    });
    
    if (isAllowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  }
  
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-CSRF-Token");
  res.setHeader("Access-Control-Max-Age", "86400");
  
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  
  next();
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
// AI / LLM routes are intentionally slow (model inference latency, tool
// calls, etc). Keep them on a dedicated longer cap so Pax/Atlas prompts
// don't die at the 30s wall. If this gets too long we should add a
// streaming response path; until then 90s covers p95 of OpenRouter.
const AI_REQUEST_TIMEOUT_MS = 90000;

function timeoutForPath(path: string): number {
  if (path.startsWith("/api/ai/") || path.startsWith("/api/pax/") || path.startsWith("/api/atlas/")) {
    return AI_REQUEST_TIMEOUT_MS;
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

export function requestTimeout(req: Request, res: Response, next: NextFunction) {
  const startTime = clock.nowMs();
  const timeoutMs = timeoutForPath(req.originalUrl || req.path);
  const timeout = setTimeout(() => {
    if (!res.headersSent) {
      logger.warn("Request timeout exceeded", {
        method: req.method,
        path: req.originalUrl || req.path,
        duration: clock.nowMs() - startTime,
        timeoutMs,
      });
      // The work carries on: this answer is ours, not the handler's.
      res.locals.timeLimitAnswered = true;
      sendError(res, 504, "Gateway Timeout", "Request took too long to process");
    }
  }, timeoutMs);

  res.on("finish", () => clearTimeout(timeout));
  res.on("close", () => clearTimeout(timeout));

  next();
}

export function validateContentType(req: Request, res: Response, next: NextFunction) {
  if (["POST", "PUT", "PATCH"].includes(req.method)) {
    const contentType = req.headers["content-type"];

    if (req.path.includes("/webhook")) {
      return next();
    }

    // Browsers post CSP violations as application/csp-report (legacy) or
    // application/reports+json (Report-To). Let them through to the handler.
    if (req.path === "/api/csp-report") {
      return next();
    }

    if (contentType && !contentType.includes("application/json") &&
        !contentType.includes("application/x-www-form-urlencoded") &&
        !contentType.includes("multipart/form-data")) {
      return sendError(res, 415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported Media Type");
    }
  }

  next();
}

/**
 * Does `value` contain an inline event-handler assignment — exactly what
 * `/on\w+\s*=/i.test(value)` answers, in LINEAR time.
 *
 * That regex is quadratic on "onononon…": the engine retries `\w+` from every
 * "on" to the end of the word. It ran on every query value of every request,
 * unauthenticated, and 16 KB of "on" held the event loop ~45 ms per value.
 *
 * Same answer, one pass: a match needs "on" followed by at least one more word
 * character INSIDE one maximal run of word characters (`\w+` can only stop at
 * the run's end, because `\s` and "=" are not word characters), then optional
 * whitespace, then "=". So walk the word runs once, and for each run test its
 * text and the characters right after it. `linearPublicPathPatterns.test.ts`
 * proves equivalence to the regex by differential fuzzing.
 */
function hasEventHandlerAssignment(value: string): boolean {
  const wordRun = /\w+/g;
  let m: RegExpExecArray | null;
  while ((m = wordRun.exec(value))) {
    const run = m[0];
    if (!run.slice(0, -1).toLowerCase().includes("on")) continue;
    let k = m.index + run.length;
    while (k < value.length && /\s/.test(value[k])) k++;
    if (value[k] === "=") return true;
  }
  return false;
}

// Patterns that indicate attempted XSS or header injection in query parameters.
// Covers common vectors: script tags, event handlers, javascript: URIs, data: URIs,
// and CRLF injection (\r or \n that could split HTTP headers).
export function sanitizeQueryParams(req: Request, res: Response, next: NextFunction) {
  for (const key of Object.keys(req.query)) {
    const value = req.query[key];
    if (typeof value === "string") {
      if (
        /<script/i.test(value) ||
        /javascript\s*:/i.test(value) ||
        /vbscript\s*:/i.test(value) ||
        /data\s*:\s*text\/html/i.test(value) ||
        hasEventHandlerAssignment(value) || // event handlers like onerror=, onclick=
        /[\r\n]/.test(value) // CRLF injection
      ) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid query parameter");
      }
    }
  }
  next();
}
