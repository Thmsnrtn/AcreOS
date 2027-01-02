/**
 * A request that outlives the 30-second limit still runs once (2027-01-02).
 *
 * requestTimeout answers 504 and the work carries on behind it. The repeat
 * guard took that 504 for the end of the request and forgot the key, so a text
 * still going out went out again on the next press. Here the real limit and the
 * real guard run together, with the 30 seconds shortened.
 */
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idempotencyMiddleware } from "../../server/middleware/idempotency";
import { requestTimeout } from "../../server/middleware/security";

const LIMIT_MS = 60;
const realSetTimeout = globalThis.setTimeout;
const later = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

beforeEach(() => {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) =>
    realSetTimeout(fn, ms === 30_000 ? LIMIT_MS : ms, ...rest)) as typeof setTimeout);
});
afterEach(() => vi.restoreAllMocks());

/** A send that finishes only when told to, with the status it is told. */
function slowSend() {
  const h = { runs: 0, tripped: 0, finish: (_status: number) => undefined as void };
  const app = express();
  app.use(requestTimeout);
  app.post("/send", idempotencyMiddleware, async (_req, res) => {
    h.runs++;
    const run = h.runs;
    if (run > 1) return void res.status(201).json({ run });
    const status = await new Promise<number>((resolve) => { h.finish = resolve; });
    try {
      res.status(status).json({ run });
    } catch {
      h.tripped++; // a route's own catch would now undo or refund a send that worked
    }
  });
  const press = (key: string) => request(app).post("/send").set("Idempotency-Key", key);
  return { h, press };
}

let n = 0;
const newKey = () => `slow-${Date.now()}-${n++}`;

describe("a request that outlives the time limit", () => {
  it("is not run again while it is still going, and its own answer reaches the next press", async () => {
    const { h, press } = slowSend();
    const key = newKey();
    expect((await press(key)).status).toBe(504);
    for (let i = 0; i < 3; i++) {
      const again = await press(key);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ error: "IDEMPOTENCY_IN_PROGRESS", message: "The first try is still going through. Wait a moment, then try again: it won't run twice." });
    }
    h.finish(201);
    await later(20);
    const after = await press(key);
    expect([after.status, after.body]).toEqual([201, { run: 1 }]);
    expect(h).toMatchObject({ runs: 1, tripped: 0 });
  });

  it("can be tried again once it has failed", async () => {
    const { h, press } = slowSend();
    const key = newKey();
    expect((await press(key)).status).toBe(504);
    expect((await press(key)).status).toBe(409);
    h.finish(502);
    await later(20);
    const after = await press(key);
    expect([after.status, after.body]).toEqual([201, { run: 2 }]);
    expect(h.tripped).toBe(0);
  });

  it("holds up nobody else: another key runs at once", async () => {
    const { h, press } = slowSend();
    expect((await press(newKey())).status).toBe(504);
    expect((await press(newKey())).status).toBe(201);
    expect(h.runs).toBe(2);
    h.finish(201);
  });

  it("one that answers in time is unchanged", async () => {
    const { h, press } = slowSend();
    const key = newKey();
    const first = press(key).then((r) => r);
    while (h.runs === 0) await later(2);
    h.finish(201);
    expect((await first).body).toEqual({ run: 1 });
    expect((await press(key)).body).toEqual({ run: 1 });
    expect(h.runs).toBe(1);
  });
});
