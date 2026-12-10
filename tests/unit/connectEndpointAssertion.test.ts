/**
 * Standing assertion that the live Stripe CONNECT webhook endpoint is what
 * the code expects (P-14 B-6).
 *
 * Pinned: the pure comparison (missing / account-only / disabled / missing
 * events / wildcard / extra events / trailing slash), the run outcomes
 * (unconfigured and unreadable are never read as drift or as healthy; drift
 * raises through the spine with a stable dedupe key; a raise that throws does
 * not hide the result), that the default Stripe read is a LIST and nothing
 * else, and the wiring (registry roster entry + the worker starts the job).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import {
  runConnectEndpointAssertion,
  type ConnectEndpointAssertionDeps,
  type ObservedEndpoint,
} from "../../server/services/connectEndpointAssertion";
import { STRIPE_CONNECT_WEBHOOK_EVENTS } from "../../server/services/stripeConnect";

const APP = "https://app.example.test";
const URL_OK = `${APP}/api/stripe/connect/webhook`;

function ep(over: Partial<ObservedEndpoint> = {}): ObservedEndpoint {
  return {
    id: "we_1",
    url: URL_OK,
    status: "enabled",
    enabled_events: [...STRIPE_CONNECT_WEBHOOK_EVENTS],
    application: "ca_x",
    ...over,
  };
}

/** The comparison, driven through the public entry point (the only export). */
function assertConnectEndpoint(list: ObservedEndpoint[], opts: { appUrl: string }) {
  return runConnectEndpointAssertion({
    appUrl: () => opts.appUrl,
    listEndpoints: async () => list,
    raise: async () => ({}),
    clearRecovered: async () => 0,
  }).then((r) => (r.status === "drift" ? r.drifts : []));
}

describe("endpoint comparison (through runConnectEndpointAssertion)", () => {
  it("a Connect, enabled endpoint at the URL with every expected event is healthy", async () => {
    expect(await assertConnectEndpoint([ep()], { appUrl: APP })).toEqual([]);
  });

  it("extra subscribed events and a trailing-slash APP_URL are fine", async () => {
    const e = ep({ enabled_events: [...STRIPE_CONNECT_WEBHOOK_EVENTS, "customer.created"] });
    expect(await assertConnectEndpoint([e], { appUrl: `${APP}/` })).toEqual([]);
    expect(await assertConnectEndpoint([e], { appUrl: `${APP}//` })).toEqual([]);
  });

  it("a wildcard subscription satisfies every event", async () => {
    expect(await assertConnectEndpoint([ep({ enabled_events: ["*"] })], { appUrl: APP })).toEqual([]);
  });

  it("no endpoint at the URL (none at all, or only elsewhere) is critical no_endpoint", async () => {
    for (const list of [[], [ep({ url: "https://other.example.test/api/stripe/connect/webhook" })]]) {
      const d = await assertConnectEndpoint(list, { appUrl: APP });
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ kind: "no_endpoint", severity: "critical" });
    }
  });

  it("an ACCOUNT endpoint at the URL is critical account_endpoint_only — in every shape Stripe or a caller can produce", async () => {
    // Stripe's real shape: the property is PRESENT and null (WebhookEndpoint.application: string | null),
    // enabled, and subscribed to every expected event — the case that once read as healthy.
    const shapes: Array<[string, unknown]> = [["null (Stripe's real account-endpoint shape)", null], ["absent", undefined], ["empty string", ""], ["non-string", 0]];
    for (const [label, application] of shapes) {
      const acct = ep({ id: "we_acct", application, status: "enabled" });
      if (application === undefined) delete (acct as { application?: unknown }).application;
      const d = await assertConnectEndpoint([acct], { appUrl: APP });
      expect(d, label).toHaveLength(1);
      expect(d[0], label).toMatchObject({ kind: "account_endpoint_only", severity: "critical", endpointId: "we_acct" });
    }
  });

  it("an account endpoint alongside a healthy Connect endpoint at the URL does not make the Connect one unhealthy", async () => {
    expect(await assertConnectEndpoint([ep({ id: "we_acct", application: null }), ep({ id: "we_conn" })], { appUrl: APP })).toEqual([]);
  });

  it("a disabled Connect endpoint is critical disabled", async () => {
    const d = await assertConnectEndpoint([ep({ status: "disabled" })], { appUrl: APP });
    expect(d[0]).toMatchObject({ kind: "disabled", severity: "critical" });
  });

  it("an unsubscribed event is a warning naming exactly the missing events — for EVERY expected event", async () => {
    for (const ev of STRIPE_CONNECT_WEBHOOK_EVENTS) {
      const e = ep({ enabled_events: STRIPE_CONNECT_WEBHOOK_EVENTS.filter((x) => x !== ev) });
      const d = await assertConnectEndpoint([e], { appUrl: APP });
      expect(d, ev).toHaveLength(1);
      expect(d[0]).toMatchObject({ kind: "missing_events", severity: "warning", missingEvents: [ev] });
    }
  });

  it("a second, complete Connect endpoint at the URL makes the first one's gap moot", async () => {
    const gappy = ep({ id: "we_gap", enabled_events: ["account.updated"] });
    expect(await assertConnectEndpoint([gappy, ep({ id: "we_full" })], { appUrl: APP })).toEqual([]);
  });

  it("the expected set is STRIPE_CONNECT_WEBHOOK_EVENTS itself, not a copy", async () => {
    const d = await assertConnectEndpoint([ep({ enabled_events: ["account.updated"] })], { appUrl: APP });
    expect(d[0].missingEvents).toEqual(STRIPE_CONNECT_WEBHOOK_EVENTS.filter((e) => e !== "account.updated"));
  });
});

function deps(over: Partial<ConnectEndpointAssertionDeps> = {}) {
  const raise = vi.fn().mockResolvedValue({});
  const clearRecovered = vi.fn().mockResolvedValue(0);
  const d: ConnectEndpointAssertionDeps = {
    appUrl: () => APP,
    listEndpoints: async () => [ep()],
    raise,
    clearRecovered,
    ...over,
  };
  return { d, raise, clearRecovered };
}

describe("runConnectEndpointAssertion", () => {
  it("healthy: ok, nothing raised", async () => {
    const { d, raise } = deps();
    expect(await runConnectEndpointAssertion(d)).toEqual({ status: "ok", checked: 1, cleared: 0 });
    expect(raise).not.toHaveBeenCalled();
  });

  it("unconfigured (no APP_URL, or Stripe not configured) is neither ok nor drift, and raises nothing", async () => {
    for (const over of [{ appUrl: () => undefined }, { listEndpoints: async () => undefined }]) {
      const { d, raise } = deps(over);
      const r = await runConnectEndpointAssertion(d);
      expect(r.status).toBe("unconfigured");
      expect(raise).not.toHaveBeenCalled();
    }
  });

  it("a Stripe read that throws is unreadable — never 'no endpoint', never a page", async () => {
    const { d, raise } = deps({ listEndpoints: async () => { throw new Error("stripe 503"); } });
    const r = await runConnectEndpointAssertion(d);
    expect(r.status).toBe("unreadable");
    expect(raise).not.toHaveBeenCalled();
  });

  it("drift raises through the spine: severity, source, stable dedupe key, metadata", async () => {
    const { d, raise } = deps({ listEndpoints: async () => [ep({ status: "disabled", id: "we_off" })] });
    const r = await runConnectEndpointAssertion(d);
    expect(r).toMatchObject({ status: "drift", raised: 1 });
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0][0]).toMatchObject({
      severity: "critical",
      source: "connect_endpoint_assertion",
      dedupeKey: "connect_endpoint:disabled",
      domain: "reliability",
      metadata: expect.objectContaining({ kind: "disabled", endpointId: "we_off" }),
    });
  });

  it("a raise that throws does not lose the drift result", async () => {
    const { d } = deps({
      listEndpoints: async () => [],
      raise: vi.fn().mockRejectedValue(new Error("db down")),
    });
    const r = await runConnectEndpointAssertion(d);
    expect(r).toMatchObject({ status: "drift", raised: 0 });
  });
});

// ── Recovery clears the finding (B-6 proof: "the alert cleared") ─────────────

describe("a readable pass resolves the findings whose drift has cleared", () => {
  it("ok: resolves every open finding of this detector, and reports the count", async () => {
    const clearRecovered = vi.fn().mockResolvedValue(2);
    const { d } = deps({ clearRecovered });
    expect(await runConnectEndpointAssertion(d)).toEqual({ status: "ok", checked: 1, cleared: 2 });
    expect(clearRecovered).toHaveBeenCalledTimes(1);
    expect(clearRecovered).toHaveBeenCalledWith({ source: "connect_endpoint_assertion", stillDrifting: [] });
  });

  it("drift: keeps exactly the keys it just raised, so a different, recovered drift still clears", async () => {
    const { d, raise, clearRecovered } = deps({ listEndpoints: async () => [ep({ status: "disabled" })] });
    const r = await runConnectEndpointAssertion(d);
    expect(r).toMatchObject({ status: "drift", raised: 1, cleared: 0 });
    const raisedKeys = raise.mock.calls.map((c) => c[0].dedupeKey);
    expect(raisedKeys).toEqual(["connect_endpoint:disabled"]);
    expect(clearRecovered).toHaveBeenCalledWith({ source: "connect_endpoint_assertion", stillDrifting: raisedKeys });
  });

  it("a blind pass (unconfigured, unreadable) clears nothing", async () => {
    for (const over of [
      { appUrl: () => undefined },
      { listEndpoints: async () => undefined },
      { listEndpoints: async () => { throw new Error("stripe 503"); } },
    ] as Partial<ConnectEndpointAssertionDeps>[]) {
      const { d, clearRecovered } = deps(over);
      await runConnectEndpointAssertion(d);
      expect(clearRecovered).not.toHaveBeenCalled();
    }
  });

  it("a clear that throws does not lose the result", async () => {
    const { d } = deps({ clearRecovered: vi.fn().mockRejectedValue(new Error("db down")) });
    expect(await runConnectEndpointAssertion(d)).toEqual({ status: "ok", checked: 1, cleared: 0 });
  });
});

// ── Source-level: read-only, and wired ───────────────────────────────────────

describe("connect endpoint assertion: read-only and wired", () => {
  const svc = stripComments(readFileSync("server/services/connectEndpointAssertion.ts", "utf8"));

  it("the default Stripe read is a list; no webhookEndpoints write is reachable", () => {
    expect(svc).toMatch(/webhookEndpoints\.list\(/);
    expect(svc).not.toMatch(/webhookEndpoints\.(create|update|del|delete)\b/);
    expect(svc).not.toMatch(/\.(accounts|charges|refunds|paymentIntents|transfers)\./);
  });

  it("the job is on the roster and the worker starts it", () => {
    const reg = stripComments(readFileSync("server/jobs/jobRegistry.ts", "utf8"));
    expect(reg).toMatch(/name:\s*"connect_endpoint_assertion"/);
    const life = stripComments(readFileSync("server/jobs/subscriptionLifecycleJobs.ts", "utf8"));
    expect(life).toMatch(/import \{ startConnectEndpointAssertionJob \} from/);
    expect(life).toMatch(/^\s*startConnectEndpointAssertionJob\(\);/m);
    const job = stripComments(readFileSync("server/jobs/connectEndpointAssertionJob.ts", "utf8"));
    expect(job).toMatch(/name:\s*"connect_endpoint_assertion"/);
    expect(job).toMatch(/runConnectEndpointAssertion/);
  });
});

describe("connect endpoint assertion job: a blind probe is not a healthy one", () => {
  async function runJob(result: unknown) {
    const { notifyResult } = await runJobWithLog(result);
    return notifyResult.mock.calls[0];
  }

  async function runJobWithLog(result: unknown) {
    vi.resetModules();
    const notifyResult = vi.fn();
    const jobLog = vi.fn();
    vi.doMock("../../server/services/jobSupervisor", () => ({ jobSupervisor: { notifyResult } }));
    vi.doMock("../../server/utils/jobRuntime", () => ({
      jobLog,
      withJobLock: async (_n: string, _t: number, fn: () => Promise<void>) => fn(),
    }));
    vi.doMock("../../server/jobs/scheduler", () => ({
      scheduleSelfRescheduling: (o: { run: () => Promise<void> }) => { void o.run(); return () => undefined; },
    }));
    vi.doMock("../../server/services/connectEndpointAssertion", () => ({ runConnectEndpointAssertion: async () => result }));
    const { startConnectEndpointAssertionJob } = await import("../../server/jobs/connectEndpointAssertionJob");
    startConnectEndpointAssertionJob();
    await vi.waitFor(() => expect(notifyResult).toHaveBeenCalled());
    return { notifyResult, jobLog };
  }

  it("unreadable and unconfigured are reported as NOT ok", async () => {
    for (const r of [{ status: "unreadable", reason: "503" }, { status: "unconfigured", reason: "no key" }]) {
      const call = await runJob(r);
      expect(call[2]).toBe(false);
      expect(String(call[4])).toContain(r.status);
    }
  });

  it("ok and drift are ok runs (drift is the alert's job, not the job's failure)", async () => {
    for (const r of [{ status: "ok", checked: 1 }, { status: "drift", drifts: [], raised: 1 }]) {
      expect((await runJob(r))[2]).toBe(true);
    }
  });

  it("every outcome is logged, a clean pass included: silence is not evidence the alert cleared", async () => {
    const { jobLog } = await runJobWithLog({ status: "ok", checked: 1, cleared: 1 });
    const lines = jobLog.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("Connect endpoint assertion: ok checked=1 cleared=1");
  });
});
