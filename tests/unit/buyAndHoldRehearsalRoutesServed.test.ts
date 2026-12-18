/**
 * #1491 audit D1 — the buy-and-hold rent-received-workflow leg reads the
 * onboarding manifest through GET /api/organization. The realdb rehearsal
 * mounts ONLY the routes its spec lists (`realdbRoutes`), and the spec did
 * not list the organization routes, so the leg got a 404 there. The cure
 * pin in stagingWalkSimulationHook.test.ts answered 200 for that path
 * unconditionally, so it could not see this.
 *
 * This pin is faithful to the harness: it builds the served-route set the
 * way tests/journey/drivers/realdb.ts does (each `register` export called
 * with an app, each `router` default export mounted at its path), but on a
 * RECORDING app, and then runs the real step against a context that
 * answers 404 for any route that set does not hold.
 */
import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { buyAndHoldWalk } from "../journey/specs/buy-and-hold";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const DRIVER_DIR = path.resolve(__dirname, "../journey/drivers");

/** "GET /api/x" for every route the realdb driver would mount for this spec, per mount. */
async function servedRoutes() {
  const perMount: Array<{ module: string; routes: string[] }> = [];
  for (const mount of buyAndHoldWalk.realdbRoutes ?? []) {
    const routes: string[] = [];
    const mod: any = await import(path.resolve(DRIVER_DIR, mount.module));
    if (mount.kind === "register") {
      const app: any = new Proxy(
        {},
        {
          get: (_t, prop: string) => (first: unknown) => {
            if ((METHODS as readonly string[]).includes(prop) && typeof first === "string") {
              routes.push(`${prop.toUpperCase()} ${first}`);
            }
            return app;
          },
        },
      );
      mod[mount.exportName ?? ""](app);
    } else {
      for (const layer of mod.default?.stack ?? []) {
        const route = layer.route;
        if (!route || typeof route.path !== "string") continue;
        for (const m of Object.keys(route.methods ?? {})) {
          routes.push(`${m.toUpperCase()} ${(mount.mount ?? "") + route.path}`);
        }
      }
    }
    perMount.push({ module: mount.module, routes });
  }
  return perMount;
}

describe("the buy-and-hold rehearsal serves every route the rent-received leg calls", () => {
  it("every mounted module contributes routes (a mount that registers nothing is not read)", async () => {
    const perMount = await servedRoutes();
    expect(perMount.length).toBe((buyAndHoldWalk.realdbRoutes ?? []).length);
    for (const m of perMount) expect(m.routes.length, `${m.module} registered no routes`).toBeGreaterThan(0);
  });

  it("the leg passes against a context that answers 404 for anything the harness does not mount", async () => {
    const served = new Set((await servedRoutes()).flatMap((m) => m.routes));
    const FIXTURE = { id: 126, isActive: true, trigger: { event: "rent.received" }, actions: [{ type: "send_notification", config: {} }] };
    const calls: string[] = [];
    const ctx: any = {
      driver: "realdb",
      orgId: 91,
      tag: "walk-bh-unit",
      store: vi.fn(),
      note: vi.fn(),
      sentCount: () => 0,
      check: (cond: unknown, msg: string) => {
        if (!cond) throw new Error(msg);
      },
      sql: vi.fn(async () => []),
      api: vi.fn(async (method: string, p: string) => {
        const key = `${method} ${p.split("?")[0]}`;
        calls.push(key);
        if (!served.has(key)) return { status: 404, body: {} };
        if (key === "POST /api/workflows") return { status: 201, body: FIXTURE };
        if (key === "GET /api/workflows") return { status: 200, body: [FIXTURE] };
        // The rehearsal org is inserted with onboardingData {businessType} only: no manifest.
        if (key === "GET /api/organization") return { status: 200, body: { id: 91, onboardingData: { businessType: "buy_and_hold" } } };
        throw new Error(`unexpected ${key}`);
      }),
    };
    const step = buyAndHoldWalk.steps.find((s) => s.id === "rent-received-workflow")!;
    expect(step.realdb, "the leg runs in the rehearsal").toBeUndefined();
    await expect(step.run(ctx)).resolves.toBeTruthy();
    // Vacuity: the leg really did go through the manifest read.
    expect(calls).toContain("GET /api/organization");
    expect(calls).toContain("GET /api/workflows");
  });
});
