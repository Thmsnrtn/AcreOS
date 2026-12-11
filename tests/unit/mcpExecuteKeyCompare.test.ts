/**
 * The legacy `/api/mcp/execute` key check compares in constant time, and only
 * the plaintext key is a credential.
 *
 * Before 2026-12-10, `resolveOrgFromApiKey` (server/mcp-server.ts) compared
 * the presented bearer with `===` against `credentials.apiKey ??
 * credentials.encrypted` — a short-circuiting compare, and one that accepted a
 * stored CIPHERTEXT as if it were the key. The path is behind
 * `isAuthenticated` and nothing provisions `provider='mcp_api_key'` today, so
 * it is effectively dead (G-1 internal review 2026-12-08, Info); this pins the
 * compare so it is right if the path is ever revived.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";

const H = vi.hoisted(() => ({
  rows: [] as Array<{ organizationId: number; credentials: unknown }>,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => H.rows }) }),
  },
}));

import { mcpHandler } from "../../server/mcp-server";

function call(bearer: string) {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
  };
  const req: any = { headers: { authorization: `Bearer ${bearer}` }, body: { tool: "no_such_tool", params: {} } };
  return mcpHandler(req, res).then(() => res);
}

const KEY = "mcp_live_0123456789abcdef";

describe("legacy MCP execute: API-key compare", () => {
  beforeEach(() => {
    H.rows = [{ organizationId: 77, credentials: { apiKey: KEY, encrypted: "CIPHERTEXT-BLOB" } }];
    vi.restoreAllMocks();
  });

  it("accepts the plaintext key (passes authentication)", async () => {
    const res = await call(KEY);
    expect(res.statusCode).not.toBe(401);
  });

  it("rejects a wrong key of the same length, and a different-length key", async () => {
    expect((await call(KEY.replace(/f$/, "e"))).statusCode).toBe(401);
    expect((await call(`${KEY}x`)).statusCode).toBe(401);
  });

  it("never accepts the stored ciphertext as a key", async () => {
    expect((await call("CIPHERTEXT-BLOB")).statusCode).toBe(401);
    H.rows = [{ organizationId: 77, credentials: { encrypted: "CIPHERTEXT-BLOB" } }];
    expect((await call("CIPHERTEXT-BLOB")).statusCode).toBe(401);
  });

  it("decides a same-length key through crypto.timingSafeEqual on the raw key bytes", async () => {
    // No hashing step: a digest compare reads to static analysis as password
    // hashing, and the raw compare is as constant-time over the bytes.
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    await call(KEY);
    expect(spy).toHaveBeenCalled();
    for (const [a, b] of spy.mock.calls) {
      expect((a as Buffer).length).toBe(Buffer.byteLength(KEY));
      expect((b as Buffer).length).toBe(Buffer.byteLength(KEY));
    }
    spy.mockClear();
    expect((await call(KEY.replace(/f$/, "e"))).statusCode).toBe(401);
    expect(spy).toHaveBeenCalled();
  });
});
