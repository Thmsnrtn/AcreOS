/**
 * DEFECT-0050 round 4 — behavioural pins, not source scans.
 *
 * `errorResponsesUseTheContract.test.ts` proves no raw error status survives in
 * server/**. This file proves the converted refusals actually put the contract
 * ON THE WIRE: real middleware, invoked with a recording response, asserting
 * the serialized body carries `error` + `message` + `statusCode` — and, where a
 * client read an extra field at the top level before, that it is still there.
 *
 * Each case was a raw body before round 4:
 *   requireTenant         { error, message }                    (no statusCode)
 *   subscriptionPauseGate { error, message, subscriptionPauseEndsAt, statusCode }
 *   requirePaxDisclosure  { error, message }                    (no statusCode)
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));

function recordingRes() {
  const rec: { status: number; body: Record<string, unknown> | undefined } = { status: 0, body: undefined };
  const res = {
    req: undefined,
    getHeader: () => undefined,
    setHeader: () => undefined,
    status(s: number) {
      rec.status = s;
      return res;
    },
    json(b: Record<string, unknown>) {
      // Round-trip through JSON: what the client receives, not the object.
      rec.body = JSON.parse(JSON.stringify(b));
      return res;
    },
  };
  return { res, rec };
}

function expectContract(body: Record<string, unknown> | undefined, status: number) {
  expect(body).toBeDefined();
  expect(typeof body!.error).toBe("string");
  expect((body!.error as string).length).toBeGreaterThan(0);
  expect(typeof body!.message).toBe("string");
  expect((body!.message as string).length).toBeGreaterThan(0);
  expect(body!.statusCode).toBe(status);
}

describe("converted refusals carry the contract on the wire", () => {
  it("requireTenant: a domain with no tenant answers 404 with the full contract", async () => {
    const { requireTenant } = await import("../../server/middleware/customDomainRouter");
    const { res, rec } = recordingRes();
    const next = vi.fn();
    requireTenant({} as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(rec.status).toBe(404);
    expectContract(rec.body, 404);
    expect(rec.body!.message).toBe("No tenant configuration found for this domain.");
  });

  it("subscriptionPauseGate: 402 with the contract AND the paused-until field still at the top level", async () => {
    const { subscriptionPauseGate } = await import("../../server/middleware/subscriptionPauseGate");
    const { res, rec } = recordingRes();
    const next = vi.fn();
    const endsAt = "2099-01-01T00:00:00.000Z";
    subscriptionPauseGate(
      {
        method: "POST",
        path: "/api/leads",
        url: "/api/leads",
        organization: {
          id: 1,
          subscriptionStatus: "active",
          subscriptionPaused: true,
          subscriptionPauseEndsAt: endsAt,
        },
      } as never,
      res as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(rec.status).toBe(402);
    expectContract(rec.body, 402);
    expect(rec.body!.error).toBe("subscription_paused");
    expect(rec.body!.subscriptionPauseEndsAt).toBe(endsAt);
  });

  it("requirePaxDisclosure: no session answers 401 with the full contract", async () => {
    const { requirePaxDisclosure } = await import("../../server/middleware/requirePaxDisclosure");
    const { res, rec } = recordingRes();
    const next = vi.fn();
    await requirePaxDisclosure({ headers: {} } as never, res as never, next);
    expect(next).not.toHaveBeenCalled();
    expect(rec.status).toBe(401);
    expectContract(rec.body, 401);
    expect(rec.body!.message).toBe("Session required for AI chat");
  });
});
