/**
 * fetchGeo's connect-time address guard (G-1, follow-on to the ssrf-guard
 * canonicalisation). The URL check reads a string; this guard decides on the
 * address each socket actually opens to. Falsified here against REAL sockets:
 *
 *  - a hostname that resolves to a blocked address is refused, and the server
 *    behind it is never reached;
 *  - a public first hop that REDIRECTS to a blocked literal is refused at the
 *    hop, and the server behind it is never reached;
 *  - the socket connects to the address that was checked (no second lookup);
 *  - fetchGeo itself passes the guard on its only fetch call, so a hostname
 *    resolving privately is refused end-to-end through the real helper.
 *
 * Loopback canary: Linux routes all of 127/8 to loopback, so the tests treat
 * 127.0.0.1 as "public" and 127.0.0.2 as "blocked" through the guard's
 * injectable predicate. Production uses isBlockedAddress (defaults).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import dns from "node:dns";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { stripComments } from "../helpers/stripComments";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  geoConnectGuard,
  geoConnectGuardTestSeam,
} from "../../server/services/providers/geoConnectGuard";

const { GEO_BLOCKED_CODE, guardedLookup, isBlockedLiteralHost, createGeoConnectGuard } = geoConnectGuardTestSeam;
const isGuardRefusal = (e: unknown) => (e as { code?: string } | null)?.code === GEO_BLOCKED_CODE;
import { fetchGeo, __resetFetchGeoLimiters } from "../../server/services/providers/fetchGeo";

const PUBLIC = "127.0.0.1";
const PRIVATE = "127.0.0.2";
const testBlocked = (ip: string) => ip === PRIVATE;

type Answer = Array<{ address: string; family: number }>;
const lookupFrom = (table: Record<string, Answer>) => (host: string, cb: (e: NodeJS.ErrnoException | null, a: Answer) => void) => {
  const a = table[host];
  if (!a) return cb(Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" }), []);
  cb(null, a);
};

function causeChain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let e: unknown = err;
  while (e && out.length < 6) { out.push(e); e = (e as { cause?: unknown }).cause; }
  return out;
}
const refusedByGuard = (err: unknown) => causeChain(err).some(isGuardRefusal);

let publicSrv: http.Server; let privateSrv: http.Server;
let publicPort = 0; let privatePort = 0;
let privateHits = 0; let publicHits = 0;

beforeAll(async () => {
  privateSrv = http.createServer((_q, s) => { privateHits++; s.end("private"); });
  await new Promise<void>((r) => privateSrv.listen(0, PRIVATE, r));
  privatePort = (privateSrv.address() as AddressInfo).port;
  publicSrv = http.createServer((q, s) => {
    publicHits++;
    if (q.url === "/redirect-private") { s.writeHead(302, { location: `http://${PRIVATE}:${privatePort}/` }); s.end(); return; }
    if (q.url === "/redirect-public") { s.writeHead(302, { location: `http://${PUBLIC}:${publicPort}/` }); s.end(); return; }
    s.end("public");
  });
  await new Promise<void>((r) => publicSrv.listen(0, PUBLIC, r));
  publicPort = (publicSrv.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((r) => publicSrv.close(r));
  await new Promise((r) => privateSrv.close(r));
});

describe("the lookup decides on every resolved address", () => {
  const run = (answer: Answer, opts: object = {}) =>
    new Promise<{ err: unknown; args: unknown[] }>((resolve) => {
      guardedLookup(lookupFrom({ "h.test": answer }), testBlocked)("h.test", opts, (err: unknown, ...args: unknown[]) => resolve({ err, args }));
    });

  it("answers a public address with exactly the address it checked", async () => {
    const r = await run([{ address: PUBLIC, family: 4 }]);
    expect(r.err).toBeNull();
    expect(r.args).toEqual([PUBLIC, 4]);
  });
  it("answers { all: true } with the checked list", async () => {
    const r = await run([{ address: PUBLIC, family: 4 }], { all: true });
    expect(r.args).toEqual([[{ address: PUBLIC, family: 4 }]]);
  });
  it("refuses when ANY resolved address is blocked (mixed answer)", async () => {
    const r = await run([{ address: PUBLIC, family: 4 }, { address: PRIVATE, family: 4 }]);
    expect(r.err).toSatisfy(isGuardRefusal);
  });
  it("refuses an empty answer", async () => {
    expect((await run([])).err).toSatisfy(isGuardRefusal);
  });
  it("uses isBlockedAddress by default: private, metadata, mapped and loopback answers are refused", async () => {
    for (const address of ["10.0.0.5", "169.254.169.254", "::ffff:192.168.1.1", "::1", "100.64.0.1"]) {
      const err = await new Promise((resolve) =>
        guardedLookup(lookupFrom({ "h.test": [{ address, family: address.includes(":") ? 6 : 4 }] }))("h.test", {}, (e: unknown) => resolve(e)));
      expect(err, address).toSatisfy(isGuardRefusal);
    }
  });
});

describe("IP-literal targets (Node never resolves these, so the lookup alone would miss them)", () => {
  it.each(["127.0.0.1", "[::1]", "::ffff:10.0.0.1", "169.254.169.254", "10.1.2.3", "[fd00::1]"])("refuses %s by default", (h) => {
    expect(isBlockedLiteralHost(h)).toBe(true);
  });
  it.each(["8.8.8.8", "[2606:4700::1111]", "example.gov", "fcc.gov"])("does not refuse %s", (h) => {
    expect(isBlockedLiteralHost(h)).toBe(false);
  });
});

describe("real sockets through the guard", () => {
  const guard = createGeoConnectGuard(
    lookupFrom({ "public.test": [{ address: PUBLIC, family: 4 }], "rebind.test": [{ address: PRIVATE, family: 4 }] }),
    testBlocked,
  );
  const get = (u: string) => fetch(u, { dispatcher: guard } as RequestInit);

  it("control: a public host is fetched normally, through the checked address", async () => {
    const r = await get(`http://public.test:${publicPort}/`);
    expect(await r.text()).toBe("public");
  });

  it("control: a public→public redirect is still followed", async () => {
    const r = await get(`http://public.test:${publicPort}/redirect-public`);
    expect(await r.text()).toBe("public");
  });

  it("control: without the guard the private server IS reachable (the canary can go red)", async () => {
    const before = privateHits;
    const r = await fetch(`http://${PRIVATE}:${privatePort}/`);
    expect(await r.text()).toBe("private");
    expect(privateHits).toBe(before + 1);
  });

  it("a hostname resolving to a blocked address is refused before any byte reaches it", async () => {
    const before = privateHits;
    const err = await get(`http://rebind.test:${privatePort}/`).catch((e) => e);
    expect(refusedByGuard(err)).toBe(true);
    expect(privateHits).toBe(before);
  });

  it("a blocked IP literal is refused", async () => {
    const before = privateHits;
    const err = await get(`http://${PRIVATE}:${privatePort}/`).catch((e) => e);
    expect(refusedByGuard(err)).toBe(true);
    expect(privateHits).toBe(before);
  });

  it("a public first hop that redirects to a blocked address is refused at the redirect hop", async () => {
    const pBefore = publicHits; const before = privateHits;
    const err = await get(`http://public.test:${publicPort}/redirect-private`).catch((e) => e);
    expect(publicHits).toBe(pBefore + 1); // the first hop was really made
    expect(refusedByGuard(err)).toBe(true);
    expect(privateHits).toBe(before);
  });
});

describe("fetchGeo uses the guard", () => {
  it("end-to-end: an https hostname that passes the URL check but resolves privately is refused by the connect guard", async () => {
    __resetFetchGeoLimiters();
    const spy = vi.spyOn(dns, "lookup").mockImplementation(((host: string, opts: unknown, cb?: unknown) => {
      const callback = (typeof opts === "function" ? opts : cb) as (...a: unknown[]) => void;
      if (host === "rebind.example.gov") return callback(null, [{ address: "127.0.0.1", family: 4 }]);
      return callback(Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" }));
    }) as unknown as typeof dns.lookup);
    try {
      const err = await fetchGeo("https://rebind.example.gov/x", { retries: 0, ratePerSec: 1000, timeoutMs: 5000 }).catch((e) => e);
      expect(refusedByGuard(err), String(err)).toBe(true);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("passes the shared guard as the dispatcher on every attempt", async () => {
    __resetFetchGeoLimiters();
    const spy = vi.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("x", { status: 503, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response("ok"));
    try {
      await fetchGeo("https://example.gov/x", { retries: 1, ratePerSec: 1000 });
      expect(spy).toHaveBeenCalledTimes(2);
      for (const call of spy.mock.calls) expect((call[1] as { dispatcher?: unknown }).dispatcher).toBe(geoConnectGuard());
    } finally {
      spy.mockRestore();
    }
  });

  it("population: fetchGeo.ts has exactly one fetch call, and it carries the init that holds the guard", () => {
    const src = stripComments(readFileSync(path.resolve(__dirname, "../../server/services/providers/fetchGeo.ts"), "utf8"));
    const calls = [...src.matchAll(/(?<![\w.$])fetch\s*\(([^)]*)\)/g)].map((m) => m[1].trim());
    expect(calls).toEqual(["url, init"]);
    expect(src).toMatch(/init\.dispatcher\s*=\s*geoConnectGuard\(\)/);
  });
});
