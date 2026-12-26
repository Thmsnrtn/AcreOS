/**
 * resetSetting reports whether it changed anything (2026-12-21, census
 * sendError raw-site slice). Before, a reset of a scope holding no override
 * returned silently and POST /api/founder/studio/dial/reset answered
 * `{ ok: true }` — a reset reported that never happened — and an unseeded key
 * was indistinguishable from a successful reset. The database is faked so
 * each row shape is driven exactly; the function runs for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  selectRows: [] as Array<Array<Record<string, unknown>>>,
  updates: [] as unknown[],
  deletes: 0,
  audits: [] as unknown[],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => h.selectRows.shift() ?? [] }) }) }),
    update: () => ({ set: (v: unknown) => ({ where: async () => { h.updates.push(v); } }) }),
    delete: () => ({ where: async () => { h.deletes++; } }),
    insert: () => ({ values: async (v: unknown) => { h.audits.push(v); } }),
  },
}));

import { resetSetting, UnknownSettingKey } from "../../server/services/settings";

const GLOBAL = { id: 1, key: "autonomy.example", scope: "global", scopeRef: null, value: 3, defaultValue: 1 };
const OVERRIDE = { id: 2, key: "autonomy.example", scope: "org", scopeRef: "7", value: 2, defaultValue: 1 };

beforeEach(() => {
  h.selectRows.length = 0;
  h.updates.length = 0;
  h.deletes = 0;
  h.audits.length = 0;
});

describe("resetSetting", () => {
  it("a global reset restores the default, audits it, and says it changed", async () => {
    h.selectRows.push([GLOBAL]);
    await expect(resetSetting("autonomy.example", "founder")).resolves.toBe(true);
    expect(h.updates).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
  });

  it("clearing a scoped override deletes it, audits it, and says it changed", async () => {
    h.selectRows.push([OVERRIDE]);
    await expect(resetSetting("autonomy.example", "founder", { scope: "org", scopeRef: "7" })).resolves.toBe(true);
    expect(h.deletes).toBe(1);
    expect(h.audits).toHaveLength(1);
  });

  it("a seeded key with no override at that scope changes nothing, writes nothing, and says so", async () => {
    h.selectRows.push([], [GLOBAL]);
    await expect(resetSetting("autonomy.example", "founder", { scope: "org", scopeRef: "7" })).resolves.toBe(false);
    expect(h.updates).toHaveLength(0);
    expect(h.deletes).toBe(0);
    expect(h.audits).toHaveLength(0);
  });

  it("an unseeded key is refused at the global scope and at a narrower one", async () => {
    h.selectRows.push([]);
    await expect(resetSetting("nope.key", "founder")).rejects.toBeInstanceOf(UnknownSettingKey);
    h.selectRows.push([], []);
    await expect(resetSetting("nope.key", "founder", { scope: "org", scopeRef: "7" })).rejects.toBeInstanceOf(UnknownSettingKey);
    expect(h.updates).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
  });
});
