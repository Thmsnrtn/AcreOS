/**
 * geoConnectGuard — the address check fetchGeo applies at CONNECT time.
 *
 * WHY. fetchGeo's URL check (checkOperatorUrl) reads the URL string. The socket
 * is opened later, by a separate DNS resolution, and possibly to a different
 * host when a redirect is followed. A check on the string therefore says
 * nothing about the address actually connected to. This module moves the
 * decision to the one place that does: the connector that opens every socket
 * the request uses — the first hop and each redirect hop alike.
 *
 * WHAT IT DOES. Every connection is refused unless its target is a public
 * address by `isBlockedAddress` (the same predicate the mail fetch client
 * uses):
 *   - an IP-literal host is checked directly (Node never resolves one, so no
 *     lookup hook would ever see it);
 *   - a hostname is resolved ONCE, every returned address must be public, and
 *     the socket connects to the address that was checked — no second lookup.
 *
 * Behaviour for public hosts is unchanged: same fetch, same redirects, same
 * Response. The request still goes through the process fetch guard
 * (server/outboundGuard.ts); this only supplies the dispatcher.
 */
import dns from "node:dns";
import net from "node:net";
import type { LookupFunction } from "node:net";
import { Agent, buildConnector } from "undici";
import { isBlockedAddress } from "../mail/safeFetch";

type LookupAll = (
  hostname: string,
  cb: (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void,
) => void;

const systemLookupAll: LookupAll = (hostname, cb) =>
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => cb(err, addrs ?? []));

/** The error code every refusal carries (callers and tests match on it). */
const GEO_BLOCKED_CODE = "EGEOBLOCKED";

class BlockedAddressError extends Error {
  readonly code = GEO_BLOCKED_CODE;
  constructor(what: string) {
    super(`fetchGeo: connection refused, target is not a public address (${what})`);
    this.name = "BlockedAddressError";
  }
}

/** A lookup that resolves once and answers only with addresses that passed the check. */
function guardedLookup(
  lookupAll: LookupAll = systemLookupAll,
  isBlocked: (ip: string) => boolean = isBlockedAddress,
): LookupFunction {
  return ((hostname: string, opts: unknown, cb?: unknown) => {
    const callback = (typeof opts === "function" ? opts : cb) as (...args: unknown[]) => void;
    const wantAll = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
    lookupAll(hostname, (err, addrs) => {
      if (err) return callback(err);
      if (addrs.length === 0 || addrs.some((a) => isBlocked(a.address))) {
        return callback(new BlockedAddressError("resolved"));
      }
      if (wantAll) return callback(null, addrs);
      return callback(null, addrs[0].address, addrs[0].family);
    });
  }) as unknown as LookupFunction;
}

/** True when a connector target is an IP literal that must not be connected to. */
function isBlockedLiteralHost(
  hostname: string,
  isBlocked: (ip: string) => boolean = isBlockedAddress,
): boolean {
  const h = hostname.replace(/^\[|\]$/g, "");
  return net.isIP(h) !== 0 && isBlocked(h);
}

/**
 * An undici Agent whose every socket passes the address check. The two
 * parameters exist for tests (a loopback canary needs one loopback address
 * treated as "public"); production uses the defaults via geoConnectGuard().
 */
function createGeoConnectGuard(
  lookupAll: LookupAll = systemLookupAll,
  isBlocked: (ip: string) => boolean = isBlockedAddress,
): Agent {
  const base = buildConnector({ lookup: guardedLookup(lookupAll, isBlocked) });
  return new Agent({
    connect: (opts, cb) => {
      if (isBlockedLiteralHost(opts.hostname, isBlocked)) {
        cb(new BlockedAddressError("literal"), null);
        return;
      }
      base(opts, cb);
    },
  });
}

let shared: Agent | null = null;

/**
 * TEST SEAM. The pieces geoConnectGuard() is built from, exposed so
 * geoConnectGuard.test.ts can drive them against real loopback sockets with an
 * injected predicate. Production reaches all of them through geoConnectGuard().
 */
export const geoConnectGuardTestSeam = { GEO_BLOCKED_CODE, guardedLookup, isBlockedLiteralHost, createGeoConnectGuard };

/** The process-wide dispatcher fetchGeo uses (one connection pool). */
export function geoConnectGuard(): Agent {
  shared ??= createGeoConnectGuard();
  return shared;
}
