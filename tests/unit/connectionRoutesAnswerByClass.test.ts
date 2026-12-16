/**
 * Census slice 23 — the founder platform-connection routes answer a fixable
 * refusal as a 400 with fixed copy, a fault as a 500, and save a form's
 * fields all or nothing.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /api/founder/connections/:provider/fields and /disconnect answered
 *     EVERY throw as a 400 carrying its text — a database or encryption fault
 *     included.
 *   - /fields called setConnectionField once per field, so a form with a
 *     valid key and an unknown second field REPLACED the key and then
 *     answered 400: "nothing saved" over a credential that had changed.
 *
 * The router is real; auth and the connections service are faked. The
 * service's own all-or-nothing behaviour is pinned in
 * server/services/connections/platformConnections.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { ConnectionRefusal, CONNECTION_REFUSAL_COPY } from "../../server/services/connections/connectionRefusal";

const SENTINEL = "SENTINEL-c23f";
const LEAK = new RegExp(`${SENTINEL}|Failed query|setConnectionField:|disconnectProvider:|unknown field "`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  setCalls: [] as unknown[][],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "founder-1" };
    n();
  },
  requireFounder: (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/services/connections/platformConnections", () => ({
  setConnectionFields: async (...args: unknown[]) => {
    h.setCalls.push(args);
    if (h.fault) throw h.fault;
    return { token: "…1234" };
  },
  disconnectProvider: async () => {
    if (h.fault) throw h.fault;
    return 2;
  },
  getConnectionStatuses: async () => [],
  verifyProvider: async () => ({ ok: true }),
}));

import { registerConnectionsRoutes } from "../../server/routes-connections";

function app() {
  const a = express();
  a.use(express.json());
  registerConnectionsRoutes(a);
  return a;
}
const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.setCalls = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("POST /api/founder/connections/:provider/fields", () => {
  const send = (values: Record<string, string>) =>
    request(app()).post("/api/founder/connections/github/fields").send({ values });

  it("saves every field in ONE service call", async () => {
    const res = await send({ token: "ghp_abcd00001234", repository: "tom/acreos" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, saved: { token: "…1234" } });
    expect(h.setCalls).toHaveLength(1);
    expect(h.setCalls[0]).toEqual(["github", { token: "ghp_abcd00001234", repository: "tom/acreos" }, "founder-1"]);
  });

  it.each(["unknown_provider", "unknown_field", "empty_value"] as const)(
    "a %s refusal is a 400 with fixed copy, its code and field",
    async (code) => {
      h.fault = new ConnectionRefusal(code, `setConnectionField: unknown field "github.nope" ${SENTINEL}`, code === "unknown_provider" ? undefined : "nope");
      const res = await send({ token: "x" });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(CONNECTION_REFUSAL_COPY[code]);
      expect(res.body.details).toEqual(code === "unknown_provider" ? { code } : { code, field: "nope" });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    },
  );

  it("a database or encryption fault is a 500 with none of its text", async () => {
    h.fault = new Error(`Failed query: insert into "platform_connections" ${SENTINEL}`);
    const res = await send({ token: "x" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/founder/connections/:provider/disconnect", () => {
  it("an unknown provider is a 400 with fixed copy", async () => {
    h.fault = new ConnectionRefusal("unknown_provider", `disconnectProvider: unknown provider "zz" ${SENTINEL}`);
    const res = await request(app()).post("/api/founder/connections/zz/disconnect");
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(CONNECTION_REFUSAL_COPY.unknown_provider);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a fault is a 500 with none of its text", async () => {
    h.fault = new Error(`Failed query: update ${SENTINEL}`);
    const res = await request(app()).post("/api/founder/connections/github/disconnect");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("success is unchanged", async () => {
    const res = await request(app()).post("/api/founder/connections/github/disconnect");
    expect(res.body).toEqual({ ok: true, revoked: 2 });
  });
});

describe("the route no longer writes field by field", () => {
  it("has no per-field setConnectionField loop and no thrown-message echo", async () => {
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync("server/routes-connections.ts", "utf8"));
    expect(src).not.toMatch(/setConnectionField\(/);
    expect(src).toMatch(/setConnectionFields\(/);
    expect(src).not.toMatch(/err instanceof Error \? err\.message/);
  });
});
