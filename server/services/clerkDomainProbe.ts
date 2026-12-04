/**
 * Standing probe that the Clerk DOMAIN configuration is what the app expects
 * (P-14 B-5).
 *
 * ── THE DEFECT CLASS ───────────────────────────────────────────────────────
 * Sign-in works only while three things agree: the Clerk domain's registered
 * `proxy_url` (https://<public host>/__clerk), the Frontend API origin this
 * app's /__clerk proxy relays to (`CLERK_FAPI_ORIGIN`, default
 * https://clerk.acreos.io), and the instance the secret key belongs to. The
 * 2026-10-30 and 2026-11-02 sign-in outages were this class: the proxy
 * forwarded to a different Clerk instance context than the key's. The
 * existing `sign_in` probe (`probeSignInProxy`) catches an outage once it is
 * happening; it cannot say WHICH part of the configuration drifted, and it
 * cannot see a drift that has not yet broken a request. This probe reads the
 * domain configuration itself (Clerk Backend API `GET /v1/domains`,
 * read-only) and compares it with what the code expects.
 *
 * ── HOW CAREFUL IT IS ──────────────────────────────────────────────────────
 *  - Live instances only. A development instance has no proxy URL by design
 *    (see CLERK_PROXY_PUBLIC_ORIGIN in the proxy); probing one would report a
 *    permanent false drift. Test/dev/unknown key modes are "not_applicable".
 *  - Warnings only: findings + system_alerts, never a page. The live
 *    `sign_in` probe owns paging for an actual outage; the expected proxy
 *    URL is derived from the PUBLIC origin the app is served on, which the
 *    server cannot know for certain (it is request-host-derived in the
 *    proxy), so a mismatch is a thing to look at, not to wake someone for.
 *  - A field Clerk does not return is skipped and counted, never read as a
 *    mismatch. A failed read is "unreadable" — never "no domain".
 *  - Read-only: it lists domains. It never changes a domain, a proxy URL or
 *    a key. The secret is sent only to api.clerk.com and never logged.
 */
import { logger } from "../utils/logger";

const CLERK_DOMAIN_ALERT_SOURCE = "clerk_domain_probe";
const CLERK_DOMAINS_URL = "https://api.clerk.com/v1/domains";

/** The slice of a Clerk Backend API domain object this probe reads. */
export interface ObservedClerkDomain {
  name?: string;
  is_satellite?: boolean;
  proxy_url?: string | null;
  frontend_api_url?: string | null;
}

export type ClerkDomainDriftKind = "no_proxy_domain" | "proxy_url_mismatch" | "fapi_origin_mismatch";

export interface ClerkDomainDrift {
  kind: ClerkDomainDriftKind;
  detail: string;
}

function origin(u: string): string | null {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

/**
 * Pure comparison. `expectedProxyUrl` is `${public origin}/__clerk`;
 * `expectedFapiOrigin` is what the proxy relays to. Returns the drifts and
 * how many comparisons had to be skipped because Clerk returned no value.
 */
function compareClerkDomains(
  domains: readonly ObservedClerkDomain[],
  expected: { proxyUrl: string; fapiOrigin: string },
): { drifts: ClerkDomainDrift[]; skipped: number } {
  const primaries = domains.filter((d) => d.is_satellite !== true);
  const withProxy = primaries.filter((d) => typeof d.proxy_url === "string" && d.proxy_url.length > 0);
  if (withProxy.length === 0) {
    return {
      drifts: [{
        kind: "no_proxy_domain",
        detail: `No Clerk domain on this instance has a proxy_url (expected ${expected.proxyUrl}). The app's /__clerk proxy has no registered proxy URL to present.`,
      }],
      skipped: 0,
    };
  }
  const norm = (u: string) => u.replace(/\/+$/, "");
  const match = withProxy.find((d) => norm(d.proxy_url as string) === norm(expected.proxyUrl));
  if (!match) {
    return {
      drifts: [{
        kind: "proxy_url_mismatch",
        detail: `No Clerk domain is registered with proxy_url ${expected.proxyUrl}; registered: ${withProxy.map((d) => d.proxy_url).join(", ")}. Clerk will reject the proxy's Clerk-Proxy-Url.`,
      }],
      skipped: 0,
    };
  }
  const fapi = typeof match.frontend_api_url === "string" ? origin(match.frontend_api_url) : null;
  if (!fapi) return { drifts: [], skipped: 1 };
  if (fapi !== expected.fapiOrigin) {
    return {
      drifts: [{
        kind: "fapi_origin_mismatch",
        detail: `The matching Clerk domain's Frontend API is ${fapi}, but this app's /__clerk proxy relays to ${expected.fapiOrigin} (CLERK_FAPI_ORIGIN). Proxy-protocol calls to the wrong instance context are rejected.`,
      }],
      skipped: 0,
    };
  }
  return { drifts: [], skipped: 0 };
}

export type ClerkDomainProbeResult =
  | { status: "not_applicable"; reason: string }
  | { status: "unconfigured"; reason: string }
  | { status: "unreadable"; reason: string }
  | { status: "ok"; domains: number; skipped: number }
  | { status: "drift"; drifts: ClerkDomainDrift[]; raised: number };

export interface ClerkDomainProbeDeps {
  secretKey: () => string | undefined;
  /** Public origin the app is served on (CLERK_PROXY_PUBLIC_ORIGIN, else APP_URL). */
  publicOrigin: () => string | undefined;
  fapiOrigin: () => Promise<string>;
  listDomains: (secretKey: string) => Promise<ObservedClerkDomain[]>;
  raise: (input: {
    severity: "warning";
    source: string;
    title: string;
    detail: string;
    dedupeKey: string;
    domain: "reliability";
    citedReason: string;
    metadata: Record<string, unknown>;
  }) => Promise<unknown>;
}

const defaultDeps: ClerkDomainProbeDeps = {
  secretKey: () => process.env.CLERK_SECRET_KEY,
  publicOrigin: () =>
    (process.env.CLERK_PROXY_PUBLIC_ORIGIN?.trim() || process.env.APP_URL?.trim() || undefined)?.replace(/\/+$/, ""),
  // Imported lazily: the proxy module reads its env at load.
  fapiOrigin: async () => (await import("../middleware/clerkProxy")).configuredClerkFapiOrigin(),
  listDomains: async (secretKey) => {
    const res = await fetch(CLERK_DOMAINS_URL, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Clerk GET /v1/domains -> ${res.status}`);
    const json = (await res.json()) as unknown;
    const list = Array.isArray(json) ? json : (json as { data?: unknown })?.data;
    if (!Array.isArray(list)) throw new Error("Clerk GET /v1/domains returned no domain list");
    return list as ObservedClerkDomain[];
  },
  raise: async (input) => {
    const { raiseAlert } = await import("./alertSpine");
    return raiseAlert(input);
  },
};

/** One probe pass. Never throws: every outcome is a typed result. */
export async function runClerkDomainProbe(deps: ClerkDomainProbeDeps = defaultDeps): Promise<ClerkDomainProbeResult> {
  const key = deps.secretKey();
  if (!key) return { status: "unconfigured", reason: "CLERK_SECRET_KEY is not set" };
  if (!key.startsWith("sk_live_")) {
    return { status: "not_applicable", reason: "not a live Clerk instance — development instances have no proxy URL by design" };
  }
  const pub = deps.publicOrigin();
  if (!pub) return { status: "unconfigured", reason: "neither CLERK_PROXY_PUBLIC_ORIGIN nor APP_URL is set" };

  let domains: ObservedClerkDomain[];
  try {
    domains = await deps.listDomains(key);
  } catch (err) {
    // The message carries a status or a shape complaint, never the key.
    logger.warn("[clerkDomainProbe] could not read Clerk domains", { metadata: { error: String(err).replace(key, "[redacted]") } });
    return { status: "unreadable", reason: String(err).replace(key, "[redacted]").slice(0, 200) };
  }

  const { drifts, skipped } = compareClerkDomains(domains, {
    proxyUrl: `${pub}/__clerk`,
    fapiOrigin: await deps.fapiOrigin(),
  });
  if (drifts.length === 0) return { status: "ok", domains: domains.length, skipped };

  let raised = 0;
  for (const d of drifts) {
    try {
      await deps.raise({
        severity: "warning",
        source: CLERK_DOMAIN_ALERT_SOURCE,
        title: `Clerk domain configuration drift: ${d.kind}`,
        detail: d.detail,
        dedupeKey: `clerk_domain:${d.kind}`,
        domain: "reliability",
        citedReason:
          "The Clerk domain's proxy_url and Frontend API must match what the /__clerk proxy presents and relays to, or sign-in breaks.",
        metadata: { kind: d.kind },
      });
      raised += 1;
    } catch (err) {
      logger.error("[clerkDomainProbe] raising the drift alert failed", err instanceof Error ? err : undefined, {
        metadata: { kind: d.kind },
      });
    }
  }
  return { status: "drift", drifts, raised };
}
