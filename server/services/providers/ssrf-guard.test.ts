/**
 * SSRF guard on operator-contributed data-source URLs (Beatrice item 5).
 * Pins the private-IP / non-https rejection so the county-endpoint write path
 * can never point our server-side fetch at internal infrastructure.
 */
import { describe, it, expect } from "vitest";
import { checkOperatorUrl } from "./ssrf-guard";

describe("checkOperatorUrl — SSRF guard", () => {
  it("accepts a normal public https GIS endpoint", () => {
    expect(checkOperatorUrl("https://gis.example-county.gov/arcgis/rest/services").ok).toBe(true);
  });

  it("rejects non-https", () => {
    const r = checkOperatorUrl("http://gis.example-county.gov/arcgis");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/https/i);
  });

  it("rejects localhost + loopback", () => {
    expect(checkOperatorUrl("https://localhost/x").ok).toBe(false);
    expect(checkOperatorUrl("https://127.0.0.1/x").ok).toBe(false);
    expect(checkOperatorUrl("https://[::1]/x").ok).toBe(false);
  });

  it("rejects cloud-metadata link-local 169.254.169.254", () => {
    expect(checkOperatorUrl("https://169.254.169.254/latest/meta-data").ok).toBe(false);
  });

  it("rejects RFC1918 private ranges", () => {
    expect(checkOperatorUrl("https://10.0.0.5/x").ok).toBe(false);
    expect(checkOperatorUrl("https://192.168.1.10/x").ok).toBe(false);
    expect(checkOperatorUrl("https://172.16.5.5/x").ok).toBe(false);
    expect(checkOperatorUrl("https://172.31.255.255/x").ok).toBe(false);
  });

  it("allows a public IP literal", () => {
    expect(checkOperatorUrl("https://8.8.8.8/x").ok).toBe(true);
    // 172.32 is outside the 172.16-31 private block.
    expect(checkOperatorUrl("https://172.32.0.1/x").ok).toBe(true);
  });

  it("rejects .local / .internal hostnames", () => {
    expect(checkOperatorUrl("https://gis.county.local/x").ok).toBe(false);
    expect(checkOperatorUrl("https://service.internal/x").ok).toBe(false);
  });

  it("rejects a malformed URL", () => {
    expect(checkOperatorUrl("not a url").ok).toBe(false);
  });
});

// ── G-1 internal review 2026-12-08, F5 item 4 ────────────────────────────────
// IP literals are classified by the canonical isBlockedAddress, so every form
// of a private address is refused, and only real IPv6 literals are tested
// against IPv6 prefixes.

import { isBlockedAddress } from "../mail/safeFetch";

describe("checkOperatorUrl: every spelling of a private address is refused", () => {
  it.each([
    ["IPv4-mapped metadata, hex", "https://[::ffff:a9fe:a9fe]/latest/meta-data"],
    ["IPv4-mapped metadata, dotted", "https://[::ffff:169.254.169.254]/x"],
    ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/x"],
    ["IPv4-mapped RFC1918", "https://[::ffff:10.0.0.1]/x"],
    ["NAT64 metadata", "https://[64:ff9b::a9fe:a9fe]/x"],
    ["IPv6 unspecified", "https://[::]/x"],
    ["IPv6 link-local", "https://[fe80::1]/x"],
    ["IPv6 unique-local", "https://[fd00::1]/x"],
    ["IPv4 unspecified", "https://0.0.0.0/x"],
    ["decimal metadata", "https://2852039166/x"],
    ["hex loopback", "https://0x7f.0.0.1/x"],
    ["short loopback", "https://127.1/x"],
  ])("%s", (_label, url) => {
    expect(checkOperatorUrl(url).ok).toBe(false);
  });
});

describe("checkOperatorUrl: a hostname is not an IPv6 literal", () => {
  it.each(["https://fcc.gov/x", "https://fdot.gov/arcgis", "https://fe80.example.com/x", "https://fd.example.org/x"])(
    "%s is accepted",
    (url) => {
      expect(checkOperatorUrl(url).ok).toBe(true);
    },
  );
});

describe("checkOperatorUrl agrees with the canonical isBlockedAddress on every IP literal", () => {
  const LITERALS = [
    "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.63.255.255", "100.64.0.1", "169.254.169.254", "127.0.0.1",
    "10.1.2.3", "192.168.0.1", "172.16.0.1", "172.31.255.255", "192.0.0.1", "198.18.0.1", "224.0.0.1",
    "255.255.255.255", "0.0.0.0", "::1", "::", "::ffff:8.8.8.8", "::ffff:a9fe:a9fe", "64:ff9b::808:808",
    "64:ff9b::a00:1", "2606:4700:4700::1111", "2001:db8::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
  ];
  it("one verdict per literal, both blocked and allowed occur", () => {
    const rows = LITERALS.map((ip) => {
      const host = ip.includes(":") ? `[${ip}]` : ip;
      return { ip, guard: !checkOperatorUrl(`https://${host}/x`).ok, canonical: isBlockedAddress(ip) };
    });
    for (const r of rows) expect(r).toEqual({ ip: r.ip, guard: r.canonical, canonical: r.canonical });
    expect(rows.some((r) => r.canonical)).toBe(true);
    expect(rows.some((r) => !r.canonical)).toBe(true);
  });
});
