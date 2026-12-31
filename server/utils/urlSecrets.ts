/**
 * URL secrets never reach a log line, a trace span or an error report.
 *
 * Some URLs carry a bearer secret: the secret IS the credential, so anyone who
 * reads it can act as its holder. Two shapes exist in this codebase:
 *
 *   - a path segment, e.g. a borrower portal access token in
 *     `/api/portal/:accessToken/payment`;
 *   - a query parameter, e.g. the signer token in `/api/public/sign/:id?t=…`.
 *
 * Request URLs are logged in many places (the global `/api` request logger,
 * timeout and signature-failure warnings, the sunset logger, the OpenTelemetry
 * server span, Sentry's request context). Rather than defend each of those
 * sites, every one of them passes through `redactUrlSecrets`: the logger's
 * `redactPII` calls it on every string it serialises, and the span and Sentry
 * paths call it directly.
 *
 * THE POPULATION IS PINNED. `urlSecretsAreRedacted.test.ts` parses every route
 * registration in `server/` and every `req.query.<name>` read. A registered
 * path whose param is named like a token or secret must appear in
 * `SECRET_PATH_ROUTES`, and a query name in `SECRET_QUERY_NAMES` set must be
 * listed there. So adding a new token-bearing route without listing it here is
 * what fails.
 *
 * Leaf module: no imports, because logger.ts and sentry.ts both depend on it.
 */

/** Every registered route whose path carries a bearer secret. Params named in
 * `SECRET_PARAM` are masked; other params and literal segments are kept so the
 * log line still says which route was hit. */
const SECRET_PATH_ROUTES: readonly string[] = [
  "/api/portal/:accessToken/payment",
  "/api/portal/:accessToken/autopay",
  "/api/shared/deal/:token",
  "/u/:token",
  "/rent-payment/:token",
  "/pay-note/:token",
];

/** A route param with this name carries a secret. */
const SECRET_PARAM = /token|secret/i;

/** Query parameter names whose value is a bearer secret or a one-time code. */
const SECRET_QUERY_NAMES: readonly string[] = [
  "t",
  "token",
  "access_token",
  "accessToken",
  "code",
  "secret",
  "signature",
  "sig",
];

const REDACTED_URL_SECRET = "[redacted]";

const SEGMENT = "[^/?#\\s\"'<>]+";

function escapeLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One regex per template. Every segment is a capture group: a literal
 * segment or a single negated class, with no nesting, so a match is linear in
 * the input. There is no left anchor, because a full URL puts a hostname
 * character directly before the path; over-masking a look-alike path in a log
 * line costs nothing, and missing a secret is the defect. */
const PATH_RULES: Array<{ re: RegExp; segmentCount: number; secretIndexes: number[] }> =
  SECRET_PATH_ROUTES.map((template) => {
    const segments = template.split("/").slice(1);
    const secretIndexes: number[] = [];
    const pieces = segments.map((seg, i) => {
      if (seg.startsWith(":")) {
        if (SECRET_PARAM.test(seg.slice(1))) secretIndexes.push(i);
        return `(${SEGMENT})`;
      }
      return `(${escapeLiteral(seg)})`;
    });
    const re = new RegExp(`/${pieces.join("/")}(?=[/?#\\s"'<>),\\]}]|$)`, "g");
    return { re, segmentCount: segments.length, secretIndexes };
  });

const QUERY_RULE = new RegExp(
  `([?&](?:${SECRET_QUERY_NAMES.map(escapeLiteral).join("|")})=)[^&#\\s"'<>]*`,
  "g",
);

/** The registry, read by urlSecretsAreRedacted.test.ts to pin the population
 * and to drive the behaviour cases. One test seam, allowlisted in
 * scripts/ratchets/reachability.json. */
export const URL_SECRET_REGISTRY = {
  pathRoutes: SECRET_PATH_ROUTES,
  secretParam: SECRET_PARAM,
  queryNames: SECRET_QUERY_NAMES,
  marker: REDACTED_URL_SECRET,
} as const;

/**
 * Mask bearer secrets in any string that may contain a request URL or path.
 * Text without a matching route or query name is returned unchanged.
 */
export function redactUrlSecrets(input: string): string {
  if (!input || (input.indexOf("/") === -1 && input.indexOf("=") === -1)) return input;
  let out = input;
  for (const { re, segmentCount, secretIndexes } of PATH_RULES) {
    if (secretIndexes.length === 0) continue;
    out = out.replace(re, (...args: unknown[]) => {
      const segs = args.slice(1, 1 + segmentCount) as string[];
      return "/" + segs.map((g, i) => (secretIndexes.includes(i) ? REDACTED_URL_SECRET : g)).join("/");
    });
  }
  return out.replace(QUERY_RULE, `$1${REDACTED_URL_SECRET}`);
}
