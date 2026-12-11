/**
 * SSRF guard for operator-contributed data-source URLs (Beatrice item 5).
 *
 * county_gis_endpoints.baseUrl is operator-contributed (`contributedBy`). We
 * fetch it server-side, which is a classic SSRF surface: a malicious or
 * mistaken row pointing at an internal address (169.254.169.254 metadata,
 * 10.x/192.168.x internal services, localhost) would let the fetch path reach
 * internal infrastructure. We also require https — a county GIS portal that
 * only speaks http is a downgrade we don't accept for a re-served data source.
 *
 * This is a hostname/IP-literal check applied at WRITE time. It blocks the
 * obvious literal-IP and localhost cases. A hostname that later resolves to a
 * private IP via DNS rebinding is out of scope here (would need resolve-time
 * pinning at fetch time) — but blocking the literal cases closes the live hole
 * the lens flagged.
 */

import net from "node:net";
import { isBlockedAddress } from "../mail/safeFetch";

export interface SsrfCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * True for a host that must never be fetched. IP literals are classified by
 * the canonical isBlockedAddress (server/services/mail/safeFetch.ts) — the
 * same rule the resolve-and-pin clients apply to every resolved address — so
 * IPv4-mapped, IPv4-compatible and NAT64 IPv6 forms of a private address are
 * caught here too. The URL parser has already normalised decimal, hex and
 * short IPv4 forms (https://2852039166/ → 169.254.169.254).
 *
 * Until 2026-12-10 this was a hand-written literal check that missed
 * `[::ffff:a9fe:a9fe]` (the metadata address, IPv4-mapped) and, because it
 * tested the `fc` / `fd` / `fe80` IPv6 prefixes against EVERY hostname,
 * refused real public hosts such as fcc.gov or fdot.gov (G-1 internal review
 * 2026-12-08, F5 item 4).
 */
function isPrivateOrReservedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, ""); // strip IPv6 brackets

  // Loopback + obvious internal names.
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  // The URL parser refuses a malformed dotted-numeric host, so every numeric
  // host that reaches here is a valid literal.
  if (net.isIP(h)) return isBlockedAddress(h);
  return false; // a normal hostname — what it resolves to is not checked here (see the header)
}

/**
 * Validate an operator-contributed baseUrl for a data source. Rejects
 * non-https and private/loopback/link-local/metadata addresses.
 */
export function checkOperatorUrl(rawUrl: string): SsrfCheckResult {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "baseUrl is not a valid URL" };
  }

  if (url.protocol !== "https:") {
    return { ok: false, reason: "baseUrl must use https" };
  }
  if (!url.hostname) {
    return { ok: false, reason: "baseUrl has no host" };
  }
  if (isPrivateOrReservedHost(url.hostname)) {
    return {
      ok: false,
      reason: "baseUrl resolves to a private, loopback, or link-local address (SSRF blocked)",
    };
  }
  return { ok: true };
}
