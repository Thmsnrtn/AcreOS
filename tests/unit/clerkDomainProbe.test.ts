/**
 * Standing probe that the Clerk DOMAIN configuration matches what the app's
 * /__clerk proxy expects (P-14 B-5).
 *
 * Pinned: the comparison (proxy_url present / matching / trailing slash,
 * satellites ignored, Frontend API origin), the outcomes that must NEVER read
 * as drift or as healthy (unconfigured, non-live instance, unreadable), that
 * drift is a WARNING only (never a page), that the secret never reaches a
 * message, the proxy's own origin accessor, and the wiring.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  runClerkDomainProbe,
  type ClerkDomainProbeDeps,
  type ObservedClerkDomain,
} from "../../server/services/clerkDomainProbe";

const PUB = "https://acreos.example.test";
const FAPI = "https://clerk.example.test";
const KEY = "sk_live_supersecretvalue";

const good: ObservedClerkDomain = {
  name: "acreos.example.test",
  is_satellite: false,
  proxy_url: `${PUB}/__clerk`,
  frontend_api_url: FAPI,
};

function deps(over: Partial<ClerkDomainProbeDeps> = {}) {
  const raise = vi.fn().mockResolvedValue({});
  const d: ClerkDomainProbeDeps = {
    secretKey: () => KEY,
    publicOrigin: () => PUB,
    fapiOrigin: async () => FAPI,
    listDomains: async () => [good],
    raise,
    ...over,
  };
  return { d, raise };
}

describe("runClerkDomainProbe: comparison", () => {
  it("a domain with the expected proxy_url and Frontend API is ok", async () => {
    const { d, raise } = deps();
    expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 0 });
    expect(raise).not.toHaveBeenCalled();
  });

  it("trailing slashes on the registered proxy_url do not matter", async () => {
    const { d } = deps({ listDomains: async () => [{ ...good, proxy_url: `${PUB}/__clerk/` }] });
    expect((await runClerkDomainProbe(d)).status).toBe("ok");
  });

  it("no domain with a proxy_url is no_proxy_domain", async () => {
    for (const list of [[], [{ ...good, proxy_url: null }], [{ ...good, proxy_url: "" }]]) {
      const { d } = deps({ listDomains: async () => list });
      const r = await runClerkDomainProbe(d);
      expect(r).toMatchObject({ status: "drift" });
      expect((r as { drifts: { kind: string }[] }).drifts[0].kind).toBe("no_proxy_domain");
    }
  });

  it("a different registered proxy_url is proxy_url_mismatch and names what is registered", async () => {
    const { d } = deps({ listDomains: async () => [{ ...good, proxy_url: "https://elsewhere.example.test/__clerk" }] });
    const r = await runClerkDomainProbe(d);
    const drift = (r as { drifts: { kind: string; detail: string }[] }).drifts[0];
    expect(drift.kind).toBe("proxy_url_mismatch");
    expect(drift.detail).toContain("https://elsewhere.example.test/__clerk");
  });

  it("a satellite domain does not satisfy the expectation", async () => {
    const { d } = deps({ listDomains: async () => [{ ...good, is_satellite: true }] });
    expect((await runClerkDomainProbe(d)) as { drifts: { kind: string }[] }).toMatchObject({ status: "drift" });
  });

  it("a Frontend API on another origin than the proxy relays to is fapi_origin_mismatch", async () => {
    const { d } = deps({ listDomains: async () => [{ ...good, frontend_api_url: "https://clerk.other.test/path" }] });
    const r = await runClerkDomainProbe(d);
    expect((r as { drifts: { kind: string }[] }).drifts[0].kind).toBe("fapi_origin_mismatch");
  });

  it("a Frontend API Clerk did not return is SKIPPED and counted — never read as a mismatch", async () => {
    const { d, raise } = deps({ listDomains: async () => [{ ...good, frontend_api_url: undefined }] });
    expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 1 });
    expect(raise).not.toHaveBeenCalled();
  });
});

describe("runClerkDomainProbe: outcomes that are neither healthy nor drift", () => {
  it("no secret key, or no public origin, is unconfigured", async () => {
    for (const over of [{ secretKey: () => undefined }, { publicOrigin: () => undefined }]) {
      const { d, raise } = deps(over);
      expect((await runClerkDomainProbe(d)).status).toBe("unconfigured");
      expect(raise).not.toHaveBeenCalled();
    }
  });

  it("a development / test / unknown instance is not_applicable and Clerk is never called", async () => {
    for (const key of ["sk_test_abc", "sk_dev_abc", "nonsense"]) {
      const listDomains = vi.fn();
      const { d, raise } = deps({ secretKey: () => key, listDomains });
      expect((await runClerkDomainProbe(d)).status).toBe("not_applicable");
      expect(listDomains).not.toHaveBeenCalled();
      expect(raise).not.toHaveBeenCalled();
    }
  });

  it("a failed read is unreadable — not 'no domain' — and the secret never reaches the reason", async () => {
    const { d, raise } = deps({ listDomains: async () => { throw new Error(`boom ${KEY}`); } });
    const r = await runClerkDomainProbe(d);
    expect(r.status).toBe("unreadable");
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(raise).not.toHaveBeenCalled();
  });
});

describe("runClerkDomainProbe: alerting", () => {
  it("drift raises a WARNING (never critical) with a stable key and source", async () => {
    const { d, raise } = deps({ listDomains: async () => [] });
    const r = await runClerkDomainProbe(d);
    expect(r).toMatchObject({ status: "drift", raised: 1 });
    expect(raise.mock.calls[0][0]).toMatchObject({
      severity: "warning",
      source: "clerk_domain_probe",
      dedupeKey: "clerk_domain:no_proxy_domain",
      domain: "reliability",
    });
  });

  it("a raise that throws does not lose the drift result", async () => {
    const { d } = deps({ listDomains: async () => [], raise: vi.fn().mockRejectedValue(new Error("db down")) });
    expect(await runClerkDomainProbe(d)).toMatchObject({ status: "drift", raised: 0 });
  });
});

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "")).join("\n");
}

describe("clerk domain probe: read-only, never pages, wired", () => {
  const svc = stripComments(readFileSync("server/services/clerkDomainProbe.ts", "utf8"));

  it("only GETs the domains list; no mutating Clerk call and no critical severity exist", () => {
    expect(svc).toMatch(/api\.clerk\.com\/v1\/domains/);
    expect(svc).not.toMatch(/method:\s*["'](POST|PUT|PATCH|DELETE)["']/i);
    expect(svc).not.toMatch(/severity:\s*["']critical["']/);
  });

  it("the proxy's own origin is what the probe compares against", async () => {
    vi.resetModules();
    vi.stubEnv("CLERK_FAPI_ORIGIN", "https://clerk.custom.test/");
    const { configuredClerkFapiOrigin } = await import("../../server/middleware/clerkProxy");
    expect(configuredClerkFapiOrigin()).toBe("https://clerk.custom.test");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("the job is on the roster and the worker starts it", () => {
    expect(stripComments(readFileSync("server/jobs/jobRegistry.ts", "utf8"))).toMatch(/name:\s*"clerk_domain_probe"/);
    const life = stripComments(readFileSync("server/jobs/subscriptionLifecycleJobs.ts", "utf8"));
    expect(life).toMatch(/import \{ startClerkDomainProbeJob \} from/);
    expect(life).toMatch(/^\s*startClerkDomainProbeJob\(\);/m);
    const job = stripComments(readFileSync("server/jobs/clerkDomainProbeJob.ts", "utf8"));
    expect(job).toMatch(/name:\s*"clerk_domain_probe"/);
    expect(job).toMatch(/runClerkDomainProbe/);
  });
});
