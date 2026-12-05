/**
 * Standing probe that the Clerk DOMAIN configuration matches what the app's
 * /__clerk proxy expects (P-14 B-5).
 *
 * FIXTURE PROVENANCE: the `good` domain below has the shape a read-only
 * GET /v1/domains returned for the production instance (2026-12-04 audit of
 * this probe): on a proxied domain `frontend_api_url` EQUALS `proxy_url`
 * (the app's public origin — never the upstream Frontend API host), and
 * `cname_targets` carries clerk.<domain> -> frontend-api.clerk.services.
 * An earlier draft modelled `frontend_api_url` as the upstream host and
 * would have warned permanently on the real configuration.
 *
 * Pinned: the real shape is GREEN; each genuine drift is RED (no proxy
 * domain, other proxy_url, domain not served through the proxy, a CNAME that
 * is proxied/absent/repointed); lookups that cannot complete are skipped,
 * COUNTED and surfaced, never drift — including a domain that carries no
 * usable required CNAME target, where the resolution leg observed nothing;
 * the outcomes that must NEVER read as
 * drift or as healthy (unconfigured, non-live, unreadable); drift is a
 * WARNING only; the secret never reaches a message; the job reports a blind
 * probe as a not-ok run; and the wiring.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import {
  runClerkDomainProbe,
  type ClerkDomainProbeDeps,
  type ObservedClerkDomain,
} from "../../server/services/clerkDomainProbe";

const PUB = "https://acreos.example.test";
const KEY = "sk_live_supersecretvalue";

const CNAME_HOST = "clerk.example.test";
const CNAME_VALUE = "frontend-api.clerk.services";

const good: ObservedClerkDomain = {
  name: "acreos.example.test",
  is_satellite: false,
  proxy_url: `${PUB}/__clerk`,
  frontend_api_url: `${PUB}/__clerk`, // real shape: the Frontend API IS the proxy URL
  cname_targets: [{ host: CNAME_HOST, value: CNAME_VALUE, required: true }],
};

function deps(over: Partial<ClerkDomainProbeDeps> = {}) {
  const raise = vi.fn().mockResolvedValue({});
  const d: ClerkDomainProbeDeps = {
    secretKey: () => KEY,
    publicOrigin: () => PUB,
    resolveCname: async () => [CNAME_VALUE],
    listDomains: async () => [good],
    raise,
    ...over,
  };
  return { d, raise };
}

describe("runClerkDomainProbe: comparison", () => {
  it("the REAL proxied-domain shape is green, and its required CNAME is actually checked", async () => {
    const resolveCname = vi.fn().mockResolvedValue([`${CNAME_VALUE}.`]); // trailing dot tolerated
    const { d, raise } = deps({ resolveCname });
    expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 0, cnamesChecked: 1 });
    expect(resolveCname).toHaveBeenCalledWith(CNAME_HOST);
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

  it("a domain whose Frontend API is not its proxy URL is domain_not_proxied (the proxy registration cleared)", async () => {
    const { d } = deps({ listDomains: async () => [{ ...good, frontend_api_url: "https://clerk.example.test" }] });
    const r = await runClerkDomainProbe(d);
    expect((r as { drifts: { kind: string }[] }).drifts[0].kind).toBe("domain_not_proxied");
  });

  it("a Frontend API Clerk did not return is SKIPPED, COUNTED and surfaced — never a mismatch", async () => {
    const { d, raise } = deps({ listDomains: async () => [{ ...good, frontend_api_url: undefined }] });
    expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 1, cnamesChecked: 1 });
    expect(raise).not.toHaveBeenCalled();
  });
});

describe("runClerkDomainProbe: the resolution path (cname_targets)", () => {
  const err = (code: string) => Object.assign(new Error(code), { code });

  it("a record that answers with addresses instead of a CNAME (the proxied-record 'Error 1000' class) is cname_mismatch", async () => {
    for (const rejection of ["ENODATA", "ENOTFOUND"]) {
      const { d, raise } = deps({ resolveCname: async () => { throw err(rejection); } });
      const r = await runClerkDomainProbe(d);
      expect(r).toMatchObject({ status: "drift", raised: 1 });
      expect((r as { drifts: { kind: string; detail: string }[] }).drifts[0]).toMatchObject({ kind: "cname_mismatch" });
      expect(raise.mock.calls[0][0]).toMatchObject({ severity: "warning", dedupeKey: "clerk_domain:cname_mismatch" });
    }
  });

  it("a CNAME repointed at another target is cname_mismatch and names both values", async () => {
    const { d } = deps({ resolveCname: async () => ["elsewhere.example.net"] });
    const r = await runClerkDomainProbe(d);
    const detail = (r as { drifts: { kind: string; detail: string }[] }).drifts[0].detail;
    expect(detail).toContain("elsewhere.example.net");
    expect(detail).toContain(CNAME_VALUE);
  });

  it("a lookup that could not complete (timeout, SERVFAIL) is skipped and counted — not drift, not 'ok' silently", async () => {
    for (const code of ["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED"]) {
      const { d, raise } = deps({ resolveCname: async () => { throw err(code); } });
      expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 1, cnamesChecked: 0 });
      expect(raise).not.toHaveBeenCalled();
    }
  });

  it("only REQUIRED, well-formed targets are looked up", async () => {
    const resolveCname = vi.fn().mockResolvedValue([CNAME_VALUE]);
    const { d } = deps({
      resolveCname,
      listDomains: async () => [{
        ...good,
        cname_targets: [
          { host: CNAME_HOST, value: CNAME_VALUE, required: true },
          { host: "optional.example.test", value: "x.example.net", required: false },
          { host: 5, value: "bad" },
        ],
      }],
    });
    const r = await runClerkDomainProbe(d);
    expect(resolveCname).toHaveBeenCalledTimes(1);
    // The malformed target is a check that could not run: skipped and
    // counted (the optional one is excluded by design and is not counted).
    expect(r).toMatchObject({ status: "ok", cnamesChecked: 1, skipped: 1 });
  });

  it("a domain with NO usable required CNAME target is a counted skip — the resolution leg observed nothing, so 'ok' must not be silent", async () => {
    for (const targets of [undefined, [], [{ host: CNAME_HOST, value: CNAME_VALUE, required: false }]]) {
      const resolveCname = vi.fn();
      const { d, raise } = deps({ resolveCname, listDomains: async () => [{ ...good, cname_targets: targets }] });
      expect(await runClerkDomainProbe(d)).toEqual({ status: "ok", domains: 1, skipped: 1, cnamesChecked: 0 });
      expect(resolveCname).not.toHaveBeenCalled();
      expect(raise).not.toHaveBeenCalled();
    }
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

describe("clerk domain probe: read-only, never pages, wired", () => {
  const svc = stripComments(readFileSync("server/services/clerkDomainProbe.ts", "utf8"));

  it("only GETs the domains list; no mutating Clerk call and no critical severity exist", () => {
    expect(svc).toContain('"https://api.clerk.com/v1/domains"');
    expect(svc).not.toMatch(/method:\s*["'](POST|PUT|PATCH|DELETE)["']/i);
    expect(svc).not.toMatch(/severity:\s*["']critical["']/);
  });

  it("the probe no longer compares against the proxy's upstream origin", () => {
    expect(svc).not.toMatch(/CLERK_FAPI_ORIGIN|configuredClerkFapiOrigin|fapiOrigin/);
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

describe("clerk domain probe job: a blind probe is not a healthy one", () => {
  async function runJob(result: unknown) {
    vi.resetModules();
    const notifyResult = vi.fn();
    vi.doMock("../../server/services/jobSupervisor", () => ({ jobSupervisor: { notifyResult } }));
    vi.doMock("../../server/utils/jobRuntime", () => ({
      jobLog: vi.fn(),
      withJobLock: async (_n: string, _t: number, fn: () => Promise<void>) => fn(),
    }));
    vi.doMock("../../server/jobs/scheduler", () => ({
      scheduleSelfRescheduling: (o: { run: () => Promise<void> }) => { void o.run(); return () => undefined; },
    }));
    vi.doMock("../../server/services/clerkDomainProbe", () => ({ runClerkDomainProbe: async () => result }));
    const { startClerkDomainProbeJob } = await import("../../server/jobs/clerkDomainProbeJob");
    startClerkDomainProbeJob();
    await vi.waitFor(() => expect(notifyResult).toHaveBeenCalled());
    return notifyResult.mock.calls[0];
  }

  it("unreadable and unconfigured are reported as NOT ok", async () => {
    for (const r of [{ status: "unreadable", reason: "503" }, { status: "unconfigured", reason: "no key" }]) {
      const call = await runJob(r);
      expect(call[2]).toBe(false);
      expect(String(call[4])).toContain(r.status);
    }
  });

  it("ok, drift and not_applicable are ok runs (drift is the alert's job, not the job's failure)", async () => {
    for (const r of [
      { status: "ok", domains: 1, skipped: 0, cnamesChecked: 1 },
      { status: "drift", drifts: [], raised: 1, skipped: 0 },
      { status: "not_applicable", reason: "dev" },
    ]) {
      expect((await runJob(r))[2]).toBe(true);
    }
  });
});
