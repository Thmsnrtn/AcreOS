/**
 * Standing probe that the Clerk DOMAIN configuration is what the app expects
 * (P-14 B-5).
 *
 * ── THE DEFECT CLASS ───────────────────────────────────────────────────────
 * Sign-in works only while these agree: the Clerk domain's registered
 * `proxy_url` (https://<public host>/__clerk), the domain actually being
 * served through that proxy, the DNS records Clerk requires for it
 * (`cname_targets`, e.g. clerk.<domain> -> frontend-api.clerk.services), and
 * the instance the secret key belongs to. Observed on the live instance
 * (2026-12-04 audit of this probe): for a PROXIED domain Clerk reports
 * `frontend_api_url` equal to `proxy_url` (the app's PUBLIC origin), not the
 * upstream Frontend API host the proxy relays to — the two must differ for
 * the proxy to work at all, so they are never compared. The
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
 *  - A field Clerk does not return, a DNS lookup that could not be
 *    completed, or a domain carrying no usable required CNAME target (so
 *    the resolution leg had nothing to observe), is skipped and COUNTED
 *    (and surfaced: the result carries the count and the job logs it),
 *    never read as a mismatch and never silently folded into an "ok". A failed read is
 *    "unreadable" — never "no domain" — and the job reports it as a not-ok
 *    run, so a blind probe cannot look like a healthy one.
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
  /** DNS records Clerk requires: { host, value, required }. */
  cname_targets?: ReadonlyArray<{ host?: unknown; value?: unknown; required?: unknown }> | null;
}

export type ClerkDomainDriftKind =
  | "no_proxy_domain"
  | "proxy_url_mismatch"
  | "domain_not_proxied"
  | "cname_mismatch";

export interface ClerkDomainDrift {
  kind: ClerkDomainDriftKind;
  detail: string;
}

/**
 * Pure comparison of the registered domains with `${public origin}/__clerk`.
 * Returns the drifts, how many comparisons had to be skipped because Clerk
 * returned no value, and the matching domain (for the DNS leg).
 */
function compareClerkDomains(
  domains: readonly ObservedClerkDomain[],
  expected: { proxyUrl: string },
): { drifts: ClerkDomainDrift[]; skipped: number; match?: ObservedClerkDomain } {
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
  // On a proxied domain Clerk reports the Frontend API AS the proxy URL. A
  // domain whose Frontend API is anything else is not being served through
  // the proxy (e.g. the proxy registration was cleared) — that is a genuine
  // drift. An absent value is skipped and counted, never a mismatch.
  const fapi = match.frontend_api_url;
  if (typeof fapi !== "string" || fapi.length === 0) return { drifts: [], skipped: 1, match };
  if (norm(fapi) !== norm(match.proxy_url as string)) {
    return {
      drifts: [{
        kind: "domain_not_proxied",
        detail: `The Clerk domain's proxy_url is ${match.proxy_url} but its Frontend API is ${fapi}; a proxied domain reports its Frontend API as its proxy URL, so it is not being served through the proxy.`,
      }],
      skipped: 0,
      match,
    };
  }
  return { drifts: [], skipped: 0, match };
}

const dnsNorm = (h: string) => h.trim().toLowerCase().replace(/\.+$/, "");

/**
 * The CNAME records Clerk requires for the domain, as {host, value} pairs,
 * plus how many returned targets could not be used at all (malformed host or
 * value). Optional (`required: false`) targets are excluded by design and
 * are not counted — they are not checks that were skipped.
 */
function requiredCnames(domain: ObservedClerkDomain): { targets: { host: string; value: string }[]; unusable: number } {
  const targets: { host: string; value: string }[] = [];
  let unusable = 0;
  for (const t of domain.cname_targets ?? []) {
    if (t && typeof t.host === "string" && typeof t.value === "string") {
      if (t.required !== false) targets.push({ host: dnsNorm(t.host), value: dnsNorm(t.value) });
    } else {
      unusable += 1;
    }
  }
  return { targets, unusable };
}

/** Resolver errors that mean "there is no such CNAME" rather than "could not look". */
const DNS_ABSENT = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

export type ClerkDomainProbeResult =
  | { status: "not_applicable"; reason: string }
  | { status: "unconfigured"; reason: string }
  | { status: "unreadable"; reason: string }
  | { status: "ok"; domains: number; skipped: number; cnamesChecked: number }
  | { status: "drift"; drifts: ClerkDomainDrift[]; raised: number; skipped: number };

export interface ClerkDomainProbeDeps {
  secretKey: () => string | undefined;
  /** Public origin the app is served on (CLERK_PROXY_PUBLIC_ORIGIN, else APP_URL). */
  publicOrigin: () => string | undefined;
  /** CNAME values for a host (dns.promises.resolveCname semantics: rejects with an errno code). */
  resolveCname: (host: string) => Promise<string[]>;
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
  resolveCname: async (host) => (await import("node:dns")).promises.resolveCname(host),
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

  const compared = compareClerkDomains(domains, { proxyUrl: `${pub}/__clerk` });
  const drifts = [...compared.drifts];
  let skipped = compared.skipped;
  let cnamesChecked = 0;

  // The resolution path: the DNS records Clerk says it needs for this domain.
  // A proxied record that should be a CNAME (the documented "Error 1000"
  // class) answers with addresses, not a CNAME, and is caught here although
  // every value read above is unchanged by it.
  if (compared.match) {
    const { targets, unusable } = requiredCnames(compared.match);
    skipped += unusable;
    // No usable required target means the resolution leg observed NOTHING
    // about the domain's DNS state. That is a skip — counted and surfaced
    // like every other skip — never a silent half of an "ok".
    if (targets.length === 0) skipped += 1;
    for (const want of targets) {
      try {
        const got = (await deps.resolveCname(want.host)).map(dnsNorm);
        cnamesChecked += 1;
        if (!got.includes(want.value)) {
          drifts.push({
            kind: "cname_mismatch",
            detail: `${want.host} resolves to ${got.join(", ") || "no CNAME"}, but Clerk requires a CNAME to ${want.value}. A proxied or repointed record stops Clerk's Frontend API loading.`,
          });
        }
      } catch (err) {
        const code = (err as { code?: unknown })?.code;
        if (typeof code === "string" && DNS_ABSENT.has(code)) {
          cnamesChecked += 1;
          drifts.push({
            kind: "cname_mismatch",
            detail: `${want.host} has no CNAME record (${code}), but Clerk requires a CNAME to ${want.value}.`,
          });
        } else {
          skipped += 1; // could not look — counted and surfaced, never read as drift
        }
      }
    }
  }
  if (drifts.length === 0) return { status: "ok", domains: domains.length, skipped, cnamesChecked };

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
  return { status: "drift", drifts, raised, skipped };
}
