/**
 * OFF-DEF-1 + OFF-DEF-2 — service-worker replay behaviour.
 *
 * These tests EXECUTE the real client/public/sw.js in a node vm with a fake
 * IndexedDB (counts open/close), a scripted fetch and a stubbed cookieStore.
 * Set SW_PATH to point the harness at a different copy of sw.js (used for the
 * red-green proof against the pre-fix file).
 *
 * Spec: hidden_files/off-def-cure-specs-2026-11.md §3.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const SW_PATH = process.env.SW_PATH || path.resolve(__dirname, "../../client/public/sw.js");
const SW_SRC = fs.readFileSync(SW_PATH, "utf8");

type Scripted = number | { status: number; body?: unknown } | "throw";

function makeSw(opts: {
  responses: Scripted[];
  cookie?: () => string | null;
  noCookieStore?: boolean;
  onFetch?: (n: number, h: Record<string, string>) => void;
  /** No window is open: a BackgroundSync replay after the app was closed. */
  noWindow?: boolean;
}) {
  const store = new Map<number, any>();
  // The 'cache' store, keyed by the row's own `key`.
  const cache = new Map<string, any>();
  let seq = 0;
  const posted: any[] = [];
  // OFFLINE_QUEUE_CHANGED only says "count again"; it is kept apart so the
  // assertions on `posted` still read as "what the user is told".
  let recounts = 0;
  const fetches: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const handlers: Record<string, (e: any) => void> = {};
  let opens = 0;
  let closes = 0;
  const clone = (v: any) => JSON.parse(JSON.stringify(v));

  const indexedDB = {
    open() {
      const req: any = {};
      opens++;
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({ createIndex() {} }),
        close() {
          closes++;
        },
        transaction(name: string) {
          const tx: any = {};
          const done = () => setTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
          if (name === "cache") {
            tx.objectStore = () => ({
              get(k: string) {
                const r: any = { result: cache.get(k) };
                setTimeout(() => { r.onsuccess?.(); done(); }, 0);
                return r;
              },
              put(e: any) {
                cache.set(e.key, clone(e));
              },
            });
            return tx;
          }
          tx.objectStore = () => ({
            add(e: any) {
              const k = ++seq;
              store.set(k, clone(e));
              done();
              return { result: k };
            },
            put(e: any, k: number) {
              store.set(k, clone(e));
              done();
            },
            delete(k: number) {
              store.delete(k);
              done();
            },
            getAll() {
              const r: any = { result: [...store.values()].map(clone) };
              setTimeout(() => r.onsuccess && r.onsuccess(), 0);
              return r;
            },
            openCursor() {
              const entries = [...store.entries()];
              let i = 0;
              const r: any = {};
              const step = () =>
                setTimeout(() => {
                  const cur = i < entries.length ? { key: entries[i][0], value: clone(entries[i][1]), continue: () => { i++; step(); } } : null;
                  r.onsuccess({ target: { result: cur } });
                }, 0);
              step();
              return r;
            },
          });
          return tx;
        },
      };
      setTimeout(() => {
        req.result = db;
        req.onsuccess && req.onsuccess();
      }, 0);
      return req;
    },
  };

  const responses = [...opts.responses];
  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    Headers,
    Response,
    Date,
    Math,
    Promise,
    setTimeout,
    JSON,
    Object,
    Set,
    Request,
    indexedDB,
    caches: {},
    self: {
      addEventListener: (t: string, h: (e: any) => void) => {
        handlers[t] = h;
      },
      skipWaiting() {},
      clients: { claim() {}, matchAll: async () => opts.noWindow ? [] : [{ postMessage: (m: any) => { if (m.type === "OFFLINE_QUEUE_CHANGED") recounts++; else posted.push(m); } }] },
      crypto: { randomUUID: () => "minted-key" },
    },
    fetch: async (to: string | Request, o: any) => {
      const url = typeof to === "string" ? to : to.url;
      const headers = Object.fromEntries(new Headers((typeof to === "string" ? o?.headers : to.headers) || {}).entries());
      fetches.push({ url, headers, body: typeof to === "string" ? o?.body : await to.clone().text() });
      opts.onFetch?.(fetches.length, headers);
      const r = responses.shift();
      if (r === "throw" || r === undefined) throw new TypeError("network down");
      const status = typeof r === "number" ? r : r.status;
      const body = typeof r === "number" ? {} : r.body ?? {};
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    },
  };
  if (!opts.noCookieStore) {
    let n = 0;
    sandbox.cookieStore = {
      get: async () => {
        n++;
        const v = opts.cookie ? opts.cookie() : `fresh${n}`;
        return v === null ? null : { value: v };
      },
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox);
  const replay = () => vm.runInContext("replayOfflineQueue()", sandbox) as Promise<void>;
  const seed = (e: any) => {
    const k = ++seq;
    store.set(k, clone(e));
    return k;
  };
  const row = (over: any = {}) => ({
    url: "https://x.test/api/field-scout/quick-add",
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": "stale" },
    body: "{}",
    idempotencyKey: "K1",
    retries: 0,
    data: { pathname: "/api/field-scout/quick-add" },
    ...over,
  });
  const types = () => posted.map((m) => m.type);
  return { store, cache, posted, recounts: () => recounts, fetches, handlers, replay, seed, row, types, stats: () => ({ opens, closes }) };
}

// 2026-12-31: the default path is Drive Mode's save. It was POST /api/leads,
// which the worker no longer keeps (see "only four saves are kept" below).
async function queueViaFetchHandler(sw: ReturnType<typeof makeSw>, headers: Record<string, string>, method = "POST", path = "/api/field-scout/quick-add") {
  let resp: Promise<any> | undefined;
  const request = new Request(`https://x.test${path}`, { method, headers, body: '{"a":1}' });
  // the handler's own fetch(request) must fail so the row is queued
  sw.handlers.fetch({ request, respondWith: (p: Promise<any>) => (resp = p) });
  return resp!;
}

describe("only four saves are kept", () => {
  const JSON_TYPE = { "content-type": "application/json" };

  it.each([
    ["POST", "/api/field-scout/quick-add"],
    ["POST", "/api/tax-researcher/listings/42/bid-log"],
    ["POST", "/api/leads/5/contact-event"],
    ["PATCH", "/api/conversations/9"],
  ])("%s %s is kept, and the banner is told to count again", async (method, path) => {
    const sw = makeSw({ responses: [] });
    const resp = await queueViaFetchHandler(sw, JSON_TYPE, method, path);
    expect(resp.status).toBe(202);
    expect([...sw.store.values()].map((r) => [r.method, r.data.pathname])).toEqual([[method, path]]);
    expect(sw.recounts()).toBe(1);
  });

  // Before: every one of these was answered "202 OK" without a connection,
  // shown as sent or saved, and carried out later.
  it.each([
    ["POST", "/api/leads/5/sms"],
    ["POST", "/api/leads/5/call"],
    ["POST", "/api/leads/5/emails/reply"],
    ["POST", "/api/leads/bulk-delete"],
    ["POST", "/api/leads/permanent-delete"],
    ["POST", "/api/leads/merge"],
    ["POST", "/api/leads"],
    ["PUT", "/api/leads/5"],
    ["PATCH", "/api/leads/5/consent"],
    ["POST", "/api/leads/5/contact-event/again"],
    ["POST", "/api/conversations/9/messages"],
    ["POST", "/api/conversations/9"],
    ["PUT", "/api/field-scout/quick-add"],
    ["POST", "/api/activity-feed"],
  ])("%s %s is left alone: it fails, and its screen says so", async (method, path) => {
    const sw = makeSw({ responses: [201] });
    expect(await queueViaFetchHandler(sw, JSON_TYPE, method, path)).toBeUndefined();
    await sw.replay();
    expect(sw.store.size).toBe(0);
    expect(sw.fetches).toEqual([]);
  });
});

// 2026-12-31: the list was asked only when a save was kept, so what an earlier
// version had already kept on a phone still went out.
describe("the list is asked again before anything is sent", () => {
  const old = (method: string, path: string, over = {}) => ({ method, url: `https://x.test${path}`, data: { pathname: path }, ...over });

  it("texts, calls, deletes and edits from an earlier version are dropped, and said once", async () => {
    const sw = makeSw({ responses: [201] });
    sw.seed(sw.row(old("POST", "/api/leads/5/sms")));
    sw.seed(sw.row(old("POST", "/api/leads/6/sms")));
    sw.seed(sw.row(old("POST", "/api/leads/5/call")));
    sw.seed(sw.row(old("POST", "/api/leads/bulk-delete")));
    sw.seed(sw.row(old("PUT", "/api/leads/5")));
    sw.seed(sw.row(old("POST", "/api/leads/5/contact-event")));
    await sw.replay();
    expect(sw.fetches.map((f) => f.url)).toEqual(["https://x.test/api/leads/5/contact-event"]);
    expect(sw.store.size).toBe(0);
    expect(sw.posted).toEqual([{ type: "OFFLINE_NOT_SENT", texts: 2, changes: 3 }, { type: "OFFLINE_SYNC_COMPLETE", count: 1 }]);
    expect(sw.cache.size).toBe(0);
  });

  it("with the app closed they are counted for the next visit, added to any count already there", async () => {
    const sw = makeSw({ responses: [], noWindow: true });
    sw.cache.set("unsent-texts", { key: "unsent-texts", value: 1 });
    sw.seed(sw.row(old("POST", "/api/leads/5/sms")));
    sw.seed(sw.row(old("POST", "/api/leads/6/sms")));
    sw.seed(sw.row(old("POST", "/api/leads/merge")));
    await sw.replay();
    expect(sw.fetches).toEqual([]);
    expect([...sw.cache.values()]).toEqual([{ key: "unsent-texts", value: 3 }, { key: "unsent-changes", value: 1 }]);
  });

  it("a kept form with a file in it is not sent either, whatever case its header is in", async () => {
    const sw = makeSw({ responses: [] });
    sw.seed(sw.row({ headers: { "Content-Type": "multipart/form-data; boundary=x" } }));
    await sw.replay();
    expect(sw.fetches).toEqual([]);
    expect(sw.posted).toEqual([{ type: "OFFLINE_NOT_SENT", texts: 0, changes: 1 }]);
  });
});

describe("one save is one record, dated when it was made", () => {
  const JSON_TYPE = { "content-type": "application/json" };

  it("the first try carries the key the later one is sent under", async () => {
    const sw = makeSw({ responses: ["throw", 201] }); // the answer is lost, then a retry
    expect((await queueViaFetchHandler(sw, { ...JSON_TYPE, "x-csrf-token": "t" })).status).toBe(202);
    await sw.replay();
    expect(sw.fetches.map((f) => f.headers["idempotency-key"])).toEqual(["minted-key", "minted-key"]);
    expect(sw.fetches[0].headers).toMatchObject({ "content-type": "application/json", "x-csrf-token": "t" });
    expect(sw.fetches.map((f) => f.body)).toEqual(['{"a":1}', '{"a":1}']);
  });

  it("a screen's own key is the one used", async () => {
    const sw = makeSw({ responses: ["throw", 201] });
    await queueViaFetchHandler(sw, { ...JSON_TYPE, "Idempotency-Key": "TAP-1" });
    await sw.replay();
    expect(sw.fetches.map((f) => f.headers["idempotency-key"])).toEqual(["TAP-1", "TAP-1"]);
  });

  it("the later one says how long it waited; the first says nothing", async () => {
    const sw = makeSw({ responses: ["throw", 201, 201] });
    await queueViaFetchHandler(sw, JSON_TYPE);
    for (const row of sw.store.values()) row.queuedAt = Date.now() - 5_400_000;
    sw.seed(sw.row({ queuedAt: Date.now() + 60_000 })); // the clock was set back meanwhile
    await sw.replay();
    expect(sw.fetches[0].headers["x-kept-for-seconds"]).toBeUndefined();
    expect(Number(sw.fetches[1].headers["x-kept-for-seconds"])).toBeGreaterThanOrEqual(5400);
    expect(Number(sw.fetches[1].headers["x-kept-for-seconds"])).toBeLessThan(5405);
    expect(sw.fetches[2].headers["x-kept-for-seconds"]).toBe("0");
  });
});

describe("the app hears about every change to the queue", () => {
  it("a finished replay asks for a new count, even when nothing could be sent", async () => {
    const sw = makeSw({ responses: [503] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.posted).toEqual([]);
    expect(sw.recounts()).toBe(1);
  });

  it("saves refused while no window is open are counted for the next visit", async () => {
    const sw = makeSw({ responses: [422, 404], noWindow: true });
    sw.seed(sw.row());
    sw.seed(sw.row({ idempotencyKey: "K2" }));
    await sw.replay();
    expect(sw.store.size).toBe(0);
    expect(sw.cache.get("refused")).toEqual({ key: "refused", value: 2 });
  });

  it("a refusal an open window was told about is not kept for later too", async () => {
    const sw = makeSw({ responses: [422] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.types()).toEqual(["OFFLINE_SYNC_FAILED"]);
    expect(sw.cache.size).toBe(0);
  });
});

describe("single-flight (OFF-DEF-1 §2A)", () => {
  it("coalesces a sync trigger and a message trigger into one drain", async () => {
    const sw = makeSw({ responses: [201, 201] });
    sw.seed(sw.row());
    sw.seed(sw.row({ idempotencyKey: "K2" }));
    const a = sw.replay();
    const b = sw.replay();
    await Promise.all([a, b]);
    expect(sw.fetches).toHaveLength(2); // each row sent once, not twice
    expect(sw.store.size).toBe(0);
    expect(sw.posted.filter((m) => m.type === "OFFLINE_SYNC_COMPLETE")).toEqual([{ type: "OFFLINE_SYNC_COMPLETE", count: 2 }]);
  });

  it("a trigger after the drain finished starts a fresh pass", async () => {
    const sw = makeSw({ responses: [201, 201] });
    sw.seed(sw.row());
    await sw.replay();
    sw.seed(sw.row({ idempotencyKey: "K2" }));
    await sw.replay();
    expect(sw.fetches).toHaveLength(2);
  });

  it("D5: rows queued mid-drain are drained in the same wake (bounded)", async () => {
    let sw: ReturnType<typeof makeSw>;
    sw = makeSw({
      responses: [201, 201],
      onFetch: (n) => {
        if (n === 1) sw.seed(sw.row({ idempotencyKey: "LATE" }));
      },
    });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches.map((f) => f.headers["idempotency-key"])).toEqual(["K1", "LATE"]);
    expect(sw.store.size).toBe(0);
  });

  it("D5: the re-read is bounded to 3 passes and never re-sends re-queued 5xx rows", async () => {
    let sw: ReturnType<typeof makeSw>;
    sw = makeSw({
      responses: [201, 201, 201, 201, 201],
      onFetch: (n) => {
        sw.seed(sw.row({ idempotencyKey: `L${n}` })); // every send queues another row
      },
    });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches).toHaveLength(3); // 3 passes, then stop
    expect(sw.store.size).toBe(1); // the last one waits for the next trigger

    const sw2 = makeSw({ responses: [500, 201] });
    sw2.seed(sw2.row());
    await sw2.replay();
    expect(sw2.fetches).toHaveLength(1); // the re-queued 500 row is not re-sent in-flight
    expect(sw2.store.size).toBe(1);
  });
});

describe("claim-then-send, key mint and canonical header (OFF-DEF-1 §2B/C)", () => {
  it("row is claim-deleted before the fetch", async () => {
    let sizeAtFetch = -1;
    let sw: ReturnType<typeof makeSw>;
    sw = makeSw({ responses: [201], onFetch: () => (sizeAtFetch = sw.store.size) });
    sw.seed(sw.row());
    await sw.replay();
    expect(sizeAtFetch).toBe(0);
  });

  it("legacy row without a key gets one minted and persisted before the fetch", async () => {
    let persisted: any;
    let sw: ReturnType<typeof makeSw>;
    sw = makeSw({ responses: ["throw"], onFetch: () => {} });
    const k = sw.seed(sw.row({ idempotencyKey: undefined }));
    await sw.replay();
    expect(sw.fetches[0].headers["idempotency-key"]).toBe("minted-key");
    // network error re-queued with the SAME minted key
    persisted = [...sw.store.values()][0];
    expect(persisted.idempotencyKey).toBe("minted-key");
    expect(k).toBeGreaterThan(0);
  });

  it("D2: queue time promotes a captured idempotency-key (any case) and strips csrf", async () => {
    const sw = makeSw({ responses: [] });
    const resp = await queueViaFetchHandler(sw, {
      "content-type": "application/json",
      "Idempotency-Key": "CAPTURED",
      "x-csrf-token": "tok",
    });
    expect(resp.status).toBe(202);
    const [entry] = [...sw.store.values()];
    expect(entry.idempotencyKey).toBe("CAPTURED");
    expect(Object.keys(entry.headers).map((h) => h.toLowerCase())).not.toContain("idempotency-key");
    expect(Object.keys(entry.headers).map((h) => h.toLowerCase())).not.toContain("x-csrf-token");
  });

  it("D2: queue time mints a key when none was captured", async () => {
    const sw = makeSw({ responses: [] });
    await queueViaFetchHandler(sw, { "content-type": "application/json" });
    expect([...sw.store.values()][0].idempotencyKey).toBe("minted-key");
  });

  it("D2: exactly one Idempotency-Key on the wire even if a legacy row stores one (any case)", async () => {
    const sw = makeSw({ responses: [201, 201] });
    sw.seed(sw.row({ headers: { "content-type": "a", "idempotency-key": "ORIG" } }));
    sw.seed(sw.row({ headers: { "content-type": "a", "IDEMPOTENCY-KEY": "ORIG2" }, idempotencyKey: "K2" }));
    await sw.replay();
    expect(sw.fetches[0].headers["idempotency-key"]).toBe("K1");
    expect(sw.fetches[1].headers["idempotency-key"]).toBe("K2");
  });
});

describe("CSRF fresh read + auth disposition (OFF-DEF-2)", () => {
  it("replays with the CURRENT cookie, never the stored token", async () => {
    const sw = makeSw({ responses: [201], cookie: () => "cur%20rent" });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches[0].headers["x-csrf-token"]).toBe("cur rent");
  });

  it("403 → one fresh-header retry (cookie re-read) → 201: success once, same key", async () => {
    const sw = makeSw({ responses: [403, 201] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches).toHaveLength(2);
    expect(sw.fetches[0].headers["x-csrf-token"]).toBe("fresh1");
    expect(sw.fetches[1].headers["x-csrf-token"]).toBe("fresh2");
    expect(sw.fetches[1].headers["idempotency-key"]).toBe("K1");
    expect(sw.store.size).toBe(0);
    expect(sw.posted).toEqual([{ type: "OFFLINE_SYNC_COMPLETE", count: 1 }]);
  });

  it("D1: 403 → 403 retains the row with auth bookkeeping and posts AUTH_BLOCKED (not FAILED)", async () => {
    const sw = makeSw({ responses: [403, 403] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches).toHaveLength(2);
    const [kept] = [...sw.store.values()];
    expect(sw.store.size).toBe(1);
    expect(kept.authRetries).toBe(1);
    expect(kept.retries).toBe(1);
    expect(typeof kept.firstAuthFailureAt).toBe("number");
    expect(typeof kept.lastAuthFailureAt).toBe("number");
    expect(kept.idempotencyKey).toBe("K1");
    expect(sw.types()).toEqual(["OFFLINE_SYNC_AUTH_BLOCKED"]);
    expect(sw.types()).not.toContain("OFFLINE_SYNC_FAILED");
  });

  it("D1: 401 → 401 behaves the same, and the drain continues to later rows", async () => {
    const sw = makeSw({ responses: [401, 401, 201] });
    sw.seed(sw.row());
    sw.seed(sw.row({ idempotencyKey: "K2" }));
    await sw.replay();
    expect(sw.types()).toEqual(["OFFLINE_SYNC_AUTH_BLOCKED", "OFFLINE_SYNC_COMPLETE"]);
    expect(sw.store.size).toBe(1);
  });

  it("D1: ceiling — 10 auth failures but <7 days: still retained", async () => {
    const sw = makeSw({ responses: [403, 403] });
    sw.seed(sw.row({ authRetries: 20, firstAuthFailureAt: Date.now() - 2 * 86400000 }));
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect(sw.types()).toEqual(["OFFLINE_SYNC_AUTH_BLOCKED"]);
  });

  it("D1: ceiling — 7 days but <10 auth failures: still retained", async () => {
    const sw = makeSw({ responses: [403, 403] });
    sw.seed(sw.row({ authRetries: 3, firstAuthFailureAt: Date.now() - 30 * 86400000 }));
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect(sw.types()).toEqual(["OFFLINE_SYNC_AUTH_BLOCKED"]);
  });

  it("D1: ceiling — 10th auth failure AND 7 days: dropped, with OFFLINE_SYNC_FAILED (never silent)", async () => {
    const sw = makeSw({ responses: [403, 403] });
    sw.seed(sw.row({ authRetries: 9, firstAuthFailureAt: Date.now() - 8 * 86400000 }));
    await sw.replay();
    expect(sw.store.size).toBe(0);
    expect(sw.types()).toEqual(["OFFLINE_SYNC_FAILED"]);
    expect(sw.posted[0].status).toBe(403);
  });
});

describe("remaining disposition table", () => {
  it("400 / 422 / 404: dropped with OFFLINE_SYNC_FAILED, no retry", async () => {
    for (const status of [400, 404, 422]) {
      const sw = makeSw({ responses: [status] });
      sw.seed(sw.row());
      await sw.replay();
      expect(sw.fetches).toHaveLength(1);
      expect(sw.store.size).toBe(0);
      expect(sw.posted).toEqual([expect.objectContaining({ type: "OFFLINE_SYNC_FAILED", status })]);
    }
  });

  it("5xx: re-queued with retries+1 and the same key, no message", async () => {
    const sw = makeSw({ responses: [503] });
    sw.seed(sw.row());
    await sw.replay();
    const [kept] = [...sw.store.values()];
    expect(kept.retries).toBe(1);
    expect(kept.idempotencyKey).toBe("K1");
    expect(sw.posted).toEqual([]);
  });

  it("network error: row re-queued, drain stops (later rows untouched)", async () => {
    const sw = makeSw({ responses: ["throw"] });
    sw.seed(sw.row());
    sw.seed(sw.row({ idempotencyKey: "K2" }));
    await sw.replay();
    expect(sw.fetches).toHaveLength(1);
    expect(sw.store.size).toBe(2);
  });

  it("D3: a 3xx is never silently dropped — row retained and a message posted", async () => {
    const sw = makeSw({ responses: [302] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect([...sw.store.values()][0].retries).toBe(1);
    expect(sw.posted).toHaveLength(1);
    expect(sw.posted[0]).toMatchObject({ type: "OFFLINE_SYNC_DEFERRED", status: 302 });
  });

  it("D3: 3xx on the post-403 retry is retained too", async () => {
    const sw = makeSw({ responses: [403, 302] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect(sw.types()).toEqual(["OFFLINE_SYNC_DEFERRED"]);
  });

  // 2026-12-31: this said `code`, which the server has never sent; it says `error`.
  it("409 IDEMPOTENCY_IN_PROGRESS: retained, no FAILED", async () => {
    const sw = makeSw({ responses: [{ status: 409, body: { error: "IDEMPOTENCY_IN_PROGRESS" } }] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect(sw.posted).toEqual([]);
  });

  it("a save made in another company is kept, said once, and sent with the company it was made in", async () => {
    const changed = { status: 409, body: { error: "COMPANY_CHANGED" } };
    const sw = makeSw({ responses: [changed, changed, 201] });
    sw.seed(sw.row({ headers: { "x-company-id": "7" } }));
    await sw.replay();
    expect(sw.store.size).toBe(1);
    expect(sw.types()).toEqual(["OFFLINE_SYNC_OTHER_COMPANY"]);
    await sw.replay();
    expect(sw.types()).toEqual(["OFFLINE_SYNC_OTHER_COMPANY"]);
    await sw.replay();
    expect(sw.store.size).toBe(0);
    expect(sw.fetches.map((f) => f.headers["x-company-id"])).toEqual(["7", "7", "7"]);
  });

  it("D4: other 409 is a permanent drop with FAILED", async () => {
    const sw = makeSw({ responses: [{ status: 409, body: { code: "CONFLICT" } }] });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.store.size).toBe(0);
    expect(sw.posted).toEqual([expect.objectContaining({ type: "OFFLINE_SYNC_FAILED", status: 409 })]);
  });

  it("D4: after the fresh-header retry, 409 body code decides (IN_PROGRESS retained, other dropped)", async () => {
    const a = makeSw({ responses: [403, { status: 409, body: { error: "IDEMPOTENCY_IN_PROGRESS" } }] });
    a.seed(a.row());
    await a.replay();
    expect(a.store.size).toBe(1);
    expect(a.posted).toEqual([]);

    const b = makeSw({ responses: [403, { status: 409, body: { code: "CONFLICT" } }] });
    b.seed(b.row());
    await b.replay();
    expect(b.store.size).toBe(0);
    expect(b.types()).toEqual(["OFFLINE_SYNC_FAILED"]);
  });

  it("no cookieStore: still sends (header omitted), row not dropped on 403", async () => {
    const sw = makeSw({ responses: [403, 403], noCookieStore: true });
    sw.seed(sw.row());
    await sw.replay();
    expect(sw.fetches[0].headers["x-csrf-token"]).toBeUndefined();
    expect(sw.store.size).toBe(1);
  });
});

describe("connection close (OFF-DEF-1 §2E)", () => {
  it("every opened IndexedDB connection is closed after a full replay", async () => {
    const sw = makeSw({ responses: [403, 403, 201] });
    sw.seed(sw.row());
    sw.seed(sw.row({ idempotencyKey: "K2", idempotencyKey_: 1 }));
    await sw.replay();
    const { opens, closes } = sw.stats();
    expect(opens).toBeGreaterThan(4);
    expect(closes).toBe(opens);
  });
});
