/**
 * Test or live decides whether the whole org's mail prints and bills. PATCH
 * /api/organization already refuses `mailMode` without settings access; the
 * second door, PATCH /api/direct-mail/mode, had no gate, so a member or VA
 * could switch the org to live. Drives the real registered handler.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const S = vi.hoisted(() => ({ writes: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/directMail", () => ({
  directMailService: { hasLiveMode: () => true, hasTestMode: () => true },
  DIRECT_MAIL_COSTS: {},
  MailAlreadySentError: class extends Error {},
}));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/db", () => ({
  db: { update: () => ({ set: () => ({ where: async () => { S.writes++; } }) }) },
  withTransaction: async () => undefined,
}));

async function patchMode(canAccessSettings: boolean | undefined) {
  const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
  const routes: Array<{ m: string; path: string; h: (q: unknown, r: unknown) => Promise<unknown> }> = [];
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...a: unknown[]) => routes.push({ m, path, h: a[a.length - 1] as never });
  }
  registerCampaignRoutes(app as never);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  await routes.find((r) => r.m === "patch" && r.path === "/api/direct-mail/mode")!.h(
    { organization: { id: 5, settings: {} }, body: { mode: "live" }, permissionContext: canAccessSettings === undefined ? undefined : { permissions: { canAccessSettings } } },
    res,
  );
  return res;
}

beforeEach(() => { S.writes = 0; });

describe("PATCH /api/direct-mail/mode", () => {
  it.each([false, undefined])("without settings access (%s) it is refused and nothing is written", async (v) => {
    expect((await patchMode(v)).statusCode).toBe(403);
    expect(S.writes).toBe(0);
  });
  it("with settings access the mode is saved", async () => {
    expect((await patchMode(true)).statusCode).toBe(200);
    expect(S.writes).toBe(1);
  });
});
