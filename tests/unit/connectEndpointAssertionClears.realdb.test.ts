/**
 * The Connect endpoint assertion clears its own finding when the drift
 * recovers, on a real database (P-14 B-6 proof, founder ruling 2026-12-10).
 *
 * The B-6 proof is disable → alert fires → re-enable → the alert clears. Until
 * this change a clean pass resolved nothing: the finding stayed open until
 * the generic 7-day stale sweep, so the "cleared" step had nothing to show.
 * The clear is a WHERE clause (this detector, status open, key not still
 * drifting) that a mock cannot evaluate, so it runs against Postgres:
 *
 *   - a drift pass resolves only the findings whose drift has gone;
 *   - an ok pass resolves the rest;
 *   - an acknowledged finding stays the founder's to close;
 *   - another detector's finding with the same key is untouched;
 *   - a re-fire re-opens the resolved finding (recordFinding's upsert).
 */
import { describe, it, expect, vi, afterAll, beforeAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";
import type { ObservedEndpoint } from "../../server/services/connectEndpointAssertion";

useRealDb("connectEndpointAssertionClears.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// recordFinding pages critical findings through the spine; nothing may page from a test.
vi.mock("../../server/services/alertSpine", () => ({ pageCriticalThrottled: vi.fn().mockResolvedValue(false) }));

const SOURCE = "connect_endpoint_assertion";
const OTHER = `other-detector-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const APP = "https://app.example.test";

describe.runIf(realDbAvailable)("the Connect endpoint assertion clears its own recovered finding (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  async function wipe() {
    const { db } = await import("../../server/db");
    const { domainAuditFindings } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    await db.delete(domainAuditFindings).where(inArray(domainAuditFindings.detector, [SOURCE, OTHER]));
  }

  async function seed(detector: string, kind: string, status: "open" | "acknowledged") {
    const { db } = await import("../../server/db");
    const { domainAuditFindings } = await import("@shared/schema");
    await db.insert(domainAuditFindings).values({
      domain: "reliability",
      detector,
      severity: "critical",
      title: `seed ${kind}`,
      detail: "seed",
      citedReason: "seed",
      status,
      dedupeKey: `connect_endpoint:${kind}`,
    });
  }

  async function statusOf(detector: string, kind: string) {
    const { db } = await import("../../server/db");
    const { domainAuditFindings } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const [row] = await db
      .select({ status: domainAuditFindings.status, resolvedAt: domainAuditFindings.resolvedAt })
      .from(domainAuditFindings)
      .where(and(eq(domainAuditFindings.detector, detector), eq(domainAuditFindings.dedupeKey, `connect_endpoint:${kind}`)));
    return row;
  }

  async function pass(endpoints: ObservedEndpoint[]) {
    const svc = await import("../../server/services/connectEndpointAssertion");
    const { recordFinding } = await import("../../server/services/audit/domainAudit");
    return svc.runConnectEndpointAssertion({
      appUrl: () => APP,
      listEndpoints: async () => endpoints,
      raise: async (i) =>
        recordFinding({
          domain: i.domain,
          detector: i.source,
          severity: i.severity === "critical" ? "critical" : "warn",
          title: i.title,
          detail: i.detail,
          citedReason: i.citedReason,
          dedupeKey: i.dedupeKey,
          metadata: i.metadata,
        }),
      clearRecovered: svc.clearRecoveredConnectEndpointFindings,
    });
  }

  async function endpoint(over: Partial<ObservedEndpoint> = {}): Promise<ObservedEndpoint> {
    const { STRIPE_CONNECT_WEBHOOK_EVENTS } = await import("../../server/services/stripeConnect");
    return {
      id: "we_test",
      url: `${APP}/api/stripe/connect/webhook`,
      status: "enabled",
      enabled_events: [...STRIPE_CONNECT_WEBHOOK_EVENTS],
      application: "ca_test",
      ...over,
    };
  }

  beforeAll(async () => {
    await wipe();
    await seed(SOURCE, "disabled", "open");
    await seed(SOURCE, "no_endpoint", "acknowledged");
    await seed(OTHER, "disabled", "open");
  });
  afterAll(wipe);

  it("a drift pass resolves only the findings whose drift has gone", async () => {
    // Re-enabled, but now missing one event: `disabled` has recovered, `missing_events` is live.
    const full = await endpoint();
    const r = await pass([await endpoint({ enabled_events: full.enabled_events.slice(1) })]);
    expect(r).toMatchObject({ status: "drift", raised: 1, cleared: 1 });
    expect(await statusOf(SOURCE, "disabled")).toMatchObject({ status: "resolved", resolvedAt: expect.any(Date) });
    expect((await statusOf(SOURCE, "missing_events"))?.status).toBe("open");
  });

  it("an ok pass resolves the rest; acknowledged and other detectors are untouched", async () => {
    const r = await pass([await endpoint()]);
    expect(r).toEqual({ status: "ok", checked: 1, cleared: 1 });
    expect((await statusOf(SOURCE, "missing_events"))?.status).toBe("resolved");
    expect((await statusOf(SOURCE, "no_endpoint"))?.status).toBe("acknowledged");
    expect((await statusOf(OTHER, "disabled"))?.status).toBe("open");
  });

  it("disabling again re-opens the resolved finding, and re-enabling clears it again", async () => {
    expect(await pass([await endpoint({ status: "disabled" })])).toMatchObject({ status: "drift", raised: 1, cleared: 0 });
    expect(await statusOf(SOURCE, "disabled")).toMatchObject({ status: "open", resolvedAt: null });
    expect(await pass([await endpoint()])).toEqual({ status: "ok", checked: 1, cleared: 1 });
    expect((await statusOf(SOURCE, "disabled"))?.status).toBe("resolved");
  });
});
