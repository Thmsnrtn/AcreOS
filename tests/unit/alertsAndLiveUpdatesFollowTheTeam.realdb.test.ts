/**
 * Phone alerts and live updates follow the person and the company they were
 * set up for. The real routes, sender and connection server, on a real
 * database: a device is kept per company, moves with whoever last set it up,
 * is let go on sign-out, and everything a person has open or registered for a
 * company ends when they leave its team.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("alertsAndLiveUpdatesFollowTheTeam.realdb.test.ts");

const sent = vi.hoisted(() => [] as string[]);
vi.mock("web-push", () => ({
  setVapidDetails: () => undefined,
  sendNotification: async (to: { endpoint: string }) => void sent.push(to.endpoint),
}));
const redis = vi.hoisted(() => ({ published: [] as Array<[string, string]>, hear: null as null | ((channel: string, message: string) => void), channels: [] as string[] }));
vi.mock("ioredis", () => ({
  default: class {
    connect = async () => undefined;
    subscribe = async (...channels: string[]) => void redis.channels.push(...channels);
    on = (_event: string, hear: (channel: string, message: string) => void) => void (redis.hear = hear);
    publish = async (channel: string, message: string) => void redis.published.push([channel, message]);
  },
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { header: (n: string) => string | undefined; user?: object }, res: import("express").Response, next: () => void) => {
    const id = req.header("x-test-user");
    if (!id) return void res.status(401).json({ error: "unauthorized" });
    req.user = { id, email: `${id}@alerts.test` };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/founder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/founder")>()),
  isFounderUserId: (id: string) => id.endsWith("-ann"),
}));

describe.runIf(realDbAvailable)("alerts and live updates follow the person and the company", () => {
  const tag = `alt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ANN = `${tag}-ann`;
  const BEN = `${tag}-ben`;
  const PHONE = `https://push.example.test/${tag}/phone`;
  const OTHER = `https://push.example.test/${tag}/other`;
  const keys = { p256dh: "k", auth: "a" };

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let push: typeof import("../../server/services/pushNotificationService");
  let alder = 0; // Ann owns it, Ben is on its team
  let birch = 0; // Ben owns it, Ann is on its team
  let benAtAlder = 0;

  const call = (who: string, company: number) => ({
    get: (url: string) => request(app).get(url).set("x-test-user", who).set("Cookie", `acreos_active_org=${company}`),
    post: (url: string, body: object) => request(app).post(url).set("x-test-user", who).set("Cookie", `acreos_active_org=${company}`).send(body),
    delete: (url: string) => request(app).delete(url).set("x-test-user", who).set("Cookie", `acreos_active_org=${company}`),
  });
  const turnOn = async (who: string, company: number, endpoint: string) => {
    const res = await call(who, company).post("/api/push/subscribe", { endpoint, keys });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const shownOn = async (who: string, company: number): Promise<string[]> => {
    const res = await call(who, company).get("/api/push/devices");
    expect(res.status).toBe(200);
    return res.body.endpoints;
  };
  const alert = async (company: number) => {
    sent.length = 0;
    await push.sendPushToOrg(company, { title: "t", body: "b" });
    return [...sent].sort();
  };

  beforeAll(async () => {
    vi.stubEnv("VAPID_PUBLIC_KEY", "pub");
    vi.stubEnv("VAPID_PRIVATE_KEY", "priv");
    vi.stubEnv("REDIS_URL", "redis://alerts.test");
    const express = (await import("express")).default;
    const cookies = (await import("cookie-parser")).default;
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    push = await import("../../server/services/pushNotificationService");
    app = express();
    app.use(express.json(), cookies());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    for (const [owner, name] of [[ANN, "alder"], [BEN, "birch"]]) {
      const [org] = await db.insert(s.organizations).values({ name, slug: `${tag}-${name}`, ownerId: owner, subscriptionTier: "scale", onboardingCompleted: true }).returning();
      if (name === "alder") alder = org.id;
      else birch = org.id;
    }
    await db.insert(s.teamMembers).values([
      { organizationId: alder, userId: ANN, role: "owner" },
      { organizationId: birch, userId: BEN, role: "owner" },
      { organizationId: birch, userId: ANN, role: "member" },
    ]);
    [{ id: benAtAlder }] = await db.insert(s.teamMembers).values({ organizationId: alder, userId: BEN, role: "member" }).returning();
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    const { pool } = await import("../../server/db");
    await deleteOrgRows(db, [alder, birch]);
    await pool.end();
  });

  beforeEach(async () => {
    await db.delete(s.pushSubscriptions).where(orm.inArray(s.pushSubscriptions.organizationId, [alder, birch]));
    await db.update(s.teamMembers).set({ isActive: true }).where(orm.and(orm.eq(s.teamMembers.organizationId, alder), orm.eq(s.teamMembers.id, benAtAlder)));
  });

  describe("a device", () => {
    it("is on only for the company it was turned on in, and can be on for two", async () => {
      await turnOn(ANN, alder, PHONE);
      expect(await shownOn(ANN, alder)).toEqual([PHONE]);
      expect(await shownOn(ANN, birch)).toEqual([]);
      await turnOn(ANN, birch, PHONE);
      expect(await shownOn(ANN, birch)).toEqual([PHONE]);
      expect(await alert(alder)).toEqual([PHONE]);
      expect(await alert(birch)).toEqual([PHONE]);
    });

    it("turned off in one company stays on in the other", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(ANN, birch, PHONE);
      expect((await call(ANN, alder).post("/api/push/unsubscribe", { endpoint: PHONE })).status).toBe(200);
      expect(await alert(alder)).toEqual([]);
      expect(await alert(birch)).toEqual([PHONE]);
    });

    it("turned on again keeps one row, with the newest keys", async () => {
      await turnOn(ANN, alder, PHONE);
      const again = await call(ANN, alder).post("/api/push/subscribe", { endpoint: PHONE, keys: { p256dh: "k2", auth: "a2" } });
      expect(again.status).toBe(201);
      const rows = await db.select().from(s.pushSubscriptions).where(orm.eq(s.pushSubscriptions.organizationId, alder));
      expect(rows.map((r) => [r.p256dh, r.auth])).toEqual([["k2", "a2"]]);
    });

    it("follows the person who set it up last, in every company", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(ANN, birch, PHONE);
      await turnOn(BEN, alder, PHONE);
      expect(await shownOn(BEN, alder)).toEqual([PHONE]);
      expect(await shownOn(ANN, alder)).toEqual([]);
      expect(await shownOn(ANN, birch)).toEqual([]);
      expect(await alert(birch)).toEqual([]);
    });

    it("is turned off only by its own person", async () => {
      await turnOn(ANN, alder, PHONE);
      await call(BEN, alder).post("/api/push/unsubscribe", { endpoint: PHONE });
      expect(await shownOn(ANN, alder)).toEqual([PHONE]);
      await call(BEN, alder).post("/api/push/forget-device", { endpoint: PHONE });
      expect(await shownOn(ANN, alder)).toEqual([PHONE]);
    });

    it("is let go in every company on sign-out; the person's other devices stay", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(ANN, birch, PHONE);
      await turnOn(ANN, alder, OTHER);
      expect((await request(app).post("/api/push/forget-device").set("x-test-user", ANN).send({ endpoint: PHONE })).status).toBe(200);
      expect(await shownOn(ANN, alder)).toEqual([OTHER]);
      expect(await shownOn(ANN, birch)).toEqual([]);
    });
  });

  describe("sending", () => {
    it("skips anyone who is not on the team now, and reaches the owner with no team row", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(BEN, alder, OTHER);
      expect(await alert(alder)).toEqual([OTHER, PHONE].sort());
      await db.update(s.teamMembers).set({ isActive: false }).where(orm.eq(s.teamMembers.organizationId, alder));
      expect(await alert(alder)).toEqual([PHONE]);
      sent.length = 0;
      await push.sendPushToUser(alder, BEN, { title: "t", body: "b" });
      expect(sent).toEqual([]);
      await push.sendPushToUser(alder, ANN, { title: "t", body: "b" });
      expect(sent).toEqual([PHONE]);
      await db.update(s.teamMembers).set({ isActive: true }).where(orm.eq(s.teamMembers.organizationId, alder));
    });

    it("asks each person's own choice by who they are", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(BEN, alder, OTHER);
      sent.length = 0;
      const asked: string[][] = [];
      await push.sendPushToOrg(alder, { title: "t", body: "b" }, {
        mayPushToUser: async (ids) => { asked.push([...ids].sort()); return new Map([[BEN, false]]); },
      });
      expect(asked).toEqual([[ANN, BEN].sort()]);
      expect(sent).toEqual([PHONE]);
    });

    it("to a person reaches a device once, however many companies it is on for", async () => {
      await turnOn(ANN, alder, PHONE);
      await turnOn(ANN, birch, PHONE);
      sent.length = 0;
      await push.sendPushToPerson(ANN, { title: "t", body: "b" });
      expect(sent).toEqual([PHONE]);
    });
  });

  describe("leaving the team", () => {
    type Live = { id: string; userId: string; organizationId: number; closed: number | null; got: string[] };
    let live: Live[];
    let server: typeof import("../../server/websocket")["wsServer"];
    const open = (id: string, userId: string, organizationId: number) => {
      const c: Live = { id, userId, organizationId, closed: null, got: [] };
      (server as unknown as { clients: Map<string, unknown> }).clients.set(id, {
        id, userId, organizationId, isFounder: false, lastPing: Date.now(), subscribedChannels: new Set([`org:${organizationId}`, `user:${userId}`]),
        ws: { readyState: 1, send: (raw: string) => c.got.push(raw), close: (code: number) => { c.closed = code; } },
      });
      live.push(c);
      return c;
    };
    const closed = () => live.filter((c) => c.closed === 4003).map((c) => c.id).sort();

    beforeEach(async () => {
      ({ wsServer: server } = await import("../../server/websocket"));
      const { realtimeAlertsService } = await import("../../server/services/realtimeAlerts");
      realtimeAlertsService.setWebSocketServer(server);
      await vi.waitFor(() => expect(redis.hear).not.toBeNull());
      (server as unknown as { clients: Map<string, unknown> }).clients.clear();
      live = [];
      redis.published.length = 0;
      open("ben-alder", BEN, alder);
      open("ben-alder-2", BEN, alder);
      open("ben-birch", BEN, birch);
      open("ann-alder", ANN, alder);
    });

    it("removing someone ends their connections, streams and devices for that company, and tells the other servers", async () => {
      await turnOn(BEN, alder, PHONE);
      await turnOn(BEN, birch, PHONE);
      const ended: string[] = [];
      const stream = (name: string) => ({ end: () => void ended.push(name) });
      vi.stubGlobal("__paxObsClients", new Map([[alder, new Map([[stream("ben"), BEN], [stream("ann"), ANN]])], [birch, new Map([[stream("ben-birch"), BEN]])]]));
      try {
        const res = await call(ANN, alder).delete(`/api/team/${benAtAlder}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(closed()).toEqual(["ben-alder", "ben-alder-2"]);
      expect(ended).toEqual(["ben"]);
      expect(redis.published.map(([, m]) => JSON.parse(m))).toEqual([{ organizationId: alder, userId: BEN }]);
      const rows = await db.select().from(s.pushSubscriptions).where(orm.eq(s.pushSubscriptions.userId, BEN));
      expect(rows.map((r) => r.organizationId)).toEqual([birch]);
      server.broadcastToOrg(alder, "x", {});
      expect(live.filter((c) => c.got.length > 0).map((c) => c.id)).toEqual(["ann-alder"]);
    });

    it("another server told of it closes the same connections", () => {
      const [channel] = redis.channels.filter((c) => c.includes("member"));
      redis.hear!(channel, JSON.stringify({ organizationId: alder, userId: BEN }));
      expect(closed()).toEqual(["ben-alder", "ben-alder-2"]);
    });

    it("the regular check closes what is open for a former teammate, and nothing when the team can't be read", async () => {
      const check = () => (server as unknown as { dropFormerMembers: () => Promise<void> }).dropFormerMembers();
      await check();
      expect(closed()).toEqual([]);
      await db.update(s.teamMembers).set({ isActive: false }).where(orm.and(orm.eq(s.teamMembers.organizationId, alder), orm.eq(s.teamMembers.id, benAtAlder)));
      const read = vi.spyOn(db, "select").mockImplementation(() => { throw new Error("database down"); });
      await check();
      read.mockRestore();
      expect(closed()).toEqual([]);
      await check();
      expect(closed()).toEqual(["ben-alder", "ben-alder-2"]);
    });

    it("an open stream ends at its next beat once its reader has left, and not before", async () => {
      const express = (await import("express")).default;
      const api = express();
      (await import("../../server/routes-ai")).registerAIRoutes(api);
      const layers = (api as unknown as { router: { stack: Array<{ route?: { path: string; stack: Array<{ handle: (req: object, res: object) => void }> } }> } }).router.stack;
      const handlers = layers.find((l) => l.route?.path === "/api/pax/observations/stream")!.route!.stack;
      const res = { setHeader: () => undefined, flushHeaders: () => undefined, write: vi.fn(), end: vi.fn() };
      const left: Array<() => void> = [];
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        handlers.at(-1)!.handle({ organization: { id: alder }, organizationId: alder, user: { id: BEN }, on: (_e: string, f: () => void) => left.push(f) }, res);
        vi.advanceTimersByTime(25_000);
        await new Promise((r) => setTimeout(r, 1_000));
        expect(res.write).toHaveBeenCalledTimes(1);
        expect(res.end).not.toHaveBeenCalled();
        await db.update(s.teamMembers).set({ isActive: false }).where(orm.and(orm.eq(s.teamMembers.organizationId, alder), orm.eq(s.teamMembers.id, benAtAlder)));
        vi.advanceTimersByTime(25_000);
        await vi.waitFor(() => expect(res.end).toHaveBeenCalled(), { timeout: 10_000 });
      } finally {
        left.forEach((f) => f());
        vi.useRealTimers();
      }
    });

    it("the check runs at least once a minute", async () => {
      (server as unknown as { clients: Map<string, unknown> }).clients.clear();
      vi.useFakeTimers();
      const check = vi.spyOn(server as unknown as { dropFormerMembers: () => Promise<void> }, "dropFormerMembers").mockResolvedValue(undefined);
      const http = (await import("node:http")).createServer();
      try {
        server.initialize(http);
        vi.advanceTimersByTime(60_000);
        expect(check).toHaveBeenCalled();
      } finally {
        server.shutdown();
        check.mockRestore();
        vi.useRealTimers();
      }
    });
  });
});
