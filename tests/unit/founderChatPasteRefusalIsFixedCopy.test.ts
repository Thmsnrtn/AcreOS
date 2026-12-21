/**
 * A refused sealed paste answers with authored copy, never the provider's text
 * (2026-12-21, desk call on the widened census's last founder-chat raw key).
 *
 * `POST /api/founder/chat/secret-paste/:requestId` hands the pasted value to
 * the Fly secrets provider. When the provider refused, the route answered
 * `400 "setSecret failed"` with `details.message = err.message`, the provider's
 * own text (which can carry the app name, the key name or upstream detail),
 * straight to a browser. The text is logged already; the response now carries
 * `SECRET_PASTE_PROVIDER_REFUSAL` as a 502, because the failure is upstream and
 * the request stays open for another paste.
 *
 * The router here is the REAL one. Only its edges are mocked: the database
 * (one open paste request), the provider (it refuses with a canary), the
 * logger.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const CANARY = "fly-app-canary-7731 rejected SECRET_KEY_CANARY: upstream 422 body";

const h = vi.hoisted(() => ({
  providerFails: true,
  updates: 0,
  row: null as null | Record<string, unknown>,
}));

vi.mock("../../server/db", () => {
  const selectChain: any = {
    from: () => selectChain,
    where: () => selectChain,
    limit: async () => (h.row ? [h.row] : []),
  };
  const updateChain: any = {
    set: () => updateChain,
    where: async () => {
      h.updates += 1;
      return [];
    },
  };
  return {
    db: {
      select: () => selectChain,
      update: () => updateChain,
    },
  };
});
vi.mock("../../server/services/founder-chat/providers/fly", () => ({
  setSecret: async () => {
    if (h.providerFails) throw new Error(CANARY);
    return { fingerprint: "fp_1234" };
  },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import router, { SECRET_PASTE_PROVIDER_REFUSAL } from "../../server/routes-founder-chat";
import { logger } from "../../server/utils/logger";

const FOUNDER = "user_founder_1";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.user = { id: FOUNDER };
    next();
  });
  a.use("/api/founder/chat", router);
  return a;
}

beforeEach(() => {
  h.providerFails = true;
  h.updates = 0;
  h.row = {
    id: "req_1",
    founderUserId: FOUNDER,
    keyName: "SOME_KEY",
    consumedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
  };
  vi.mocked(logger.warn).mockClear();
});

describe("sealed paste refused by the provider", () => {
  it("answers 502 with the authored copy and none of the provider's text", async () => {
    const res = await request(app())
      .post("/api/founder/chat/secret-paste/req_1")
      .send({ value: "s3cr3t-value" });

    expect(res.status).toBe(502);
    expect(res.body.message).toBe(SECRET_PASTE_PROVIDER_REFUSAL);
    const wire = JSON.stringify(res.body);
    expect(wire).not.toContain("canary");
    expect(wire).not.toContain("CANARY");
    expect(wire).not.toContain("upstream 422");
    // and never the value that was pasted
    expect(wire).not.toContain("s3cr3t-value");
  }, 30000);

  it("keeps the provider's text in the log, and leaves the request unconsumed", async () => {
    await request(app())
      .post("/api/founder/chat/secret-paste/req_1")
      .send({ value: "s3cr3t-value" });

    const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls);
    expect(logged).toContain(CANARY);
    expect(logged).not.toContain("s3cr3t-value");
    expect(h.updates).toBe(0);
  }, 30000);

  it("control: an accepted paste still answers 200 and consumes the request", async () => {
    h.providerFails = false;
    const res = await request(app())
      .post("/api/founder/chat/secret-paste/req_1")
      .send({ value: "s3cr3t-value" });

    expect(res.status).toBe(200);
    expect(h.updates).toBe(1);
  }, 30000);

  it("the authored copy says nothing was changed and the request is still open", () => {
    expect(SECRET_PASTE_PROVIDER_REFUSAL).toMatch(/nothing was changed/i);
    expect(SECRET_PASTE_PROVIDER_REFUSAL).toMatch(/still open/i);
  });
});
