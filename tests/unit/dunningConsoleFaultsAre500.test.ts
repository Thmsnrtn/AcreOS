/**
 * Census slice 11 — the founder dunning console answers a database fault as a
 * 500 whose text stays in the log.
 *
 * Measured on main 563759dc5 before the change: POST /api/dunning/:id/retry,
 * /cancel and /resolve answered every throw as 400 with `err.message`. The
 * service answers each refusal (no such case, no invoice, a declined retry)
 * as `{ success: false, message }` in a 200 body, so the only thing that ever
 * reached those catches was a database fault: a 400 carrying the driver's
 * text, which also told the console the operator's input was at fault.
 *
 * The router is mounted for real; only the service and the founder gate are
 * faked. 500 assertions run under NODE_ENV=production, where Errors.internal
 * answers its generic copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-d41c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|update\\s+"|\\$\\d`, "i");

const h = vi.hoisted(() => ({ fault: null as unknown, calls: [] as Array<[string, unknown[]]> }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  requireFounder: (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/services/dunning", () => {
  const op = (name: string) => async (...args: unknown[]) => {
    h.calls.push([name, args]);
    if (h.fault) throw h.fault;
    return { success: true, message: `${name} ok` };
  };
  return {
    dunningService: {
      retryPayment: op("retryPayment"),
      cancelCase: op("cancelCase"),
      resolveCase: op("resolveCase"),
      getSummary: op("getSummary"),
      getActiveCases: op("getActiveCases"),
      getHistory: op("getHistory"),
    },
  };
});

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.calls.length = 0;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  const { default: router } = await import("../../server/routes-dunning");
  a.use("/api/dunning", router);
  return a;
}

const driverFault = () =>
  Object.assign(new Error(`Failed query: update "dunning_events" set "status" = $1 where "id" = $2 ${SENTINEL}`), {
    cause: { code: "57P01" },
  });

describe.each([["retry"], ["cancel"], ["resolve"]])("POST /api/dunning/:id/%s", (action) => {
  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = driverFault();
    const res = await request(await app()).post(`/api/dunning/12/${action}`).send({ notes: "n" });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ statusCode: 500 });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("the service's own answer passes through as 200", async () => {
    const res = await request(await app()).post(`/api/dunning/12/${action}`).send({ notes: "n" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0][1][0]).toBe(12);
  });

  it("a non-numeric id is still the caller's 400, before the service is called", async () => {
    const res = await request(await app()).post(`/api/dunning/abc/${action}`).send({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid ID");
    expect(h.calls).toHaveLength(0);
  });
});
