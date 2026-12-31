// @vitest-environment jsdom
/**
 * The offline banner counts the saves the service worker is keeping.
 *
 * It used to count the 'mutations' store, which nothing wrote to, so
 * "2 changes are waiting to sync" and "Sync now" could never appear while
 * saves really were waiting. These tests put rows where the worker puts them.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager, MutationObserver } from "@tanstack/react-query";

const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ toast: (t: unknown) => toast(t), useToast: () => ({ toast }) }));

import { OfflineIndicator } from "../../client/src/components/offline-indicator";
import { queryClient } from "../../client/src/lib/queryClient";
import { usePWA } from "../../client/src/hooks/use-pwa";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** Rows by store, shaped as the worker leaves them. */
let stores: Record<string, Map<unknown, any>>;
let sent: string[];
let workerListeners: Set<(e: any) => void>;
let online = true;
let root: Root | null = null;
let host: HTMLDivElement;

function fakeIndexedDb() {
  const later = (fn: () => void) => setTimeout(fn, 0);
  const objectStore = (name: string) => {
    const rows = stores[name];
    const answer = (result: unknown) => {
      const r: any = { result };
      later(() => r.onsuccess?.());
      return r;
    };
    return { count: () => answer(rows.size), get: (k: unknown) => answer(rows.get(k)), clear: () => { rows.clear(); } };
  };
  return {
    open() {
      const req: any = {};
      later(() => {
        req.result = {
          close() {},
          transaction(name: string) {
            const tx: any = { objectStore };
            setTimeout(() => tx.oncomplete?.(), 2);
            void name;
            return tx;
          },
        };
        req.onsuccess();
      });
      return req;
    },
  };
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 25)); });
const text = () => host.textContent ?? "";
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
const workerSays = async (type: string) => {
  await act(async () => { workerListeners.forEach((l) => l({ data: { type } })); });
  await settle();
};
async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<OfflineIndicator />); });
  await settle();
}

beforeEach(() => {
  stores = { "pending-requests": new Map(), mutations: new Map(), cache: new Map() };
  sent = [];
  workerListeners = new Set();
  online = true;
  toast.mockReset();
  vi.stubGlobal("indexedDB", fakeIndexedDb());
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      controller: { postMessage: (m: any) => sent.push(m.type) },
      ready: new Promise(() => undefined),
      addEventListener: (_: string, l: any) => workerListeners.add(l),
      removeEventListener: (_: string, l: any) => workerListeners.delete(l),
    },
  });
});
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  host?.remove();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

describe("the banner", () => {
  it("shows how many saves are kept, and Sync now asks the worker to send them", async () => {
    stores["pending-requests"].set(1, {});
    stores["pending-requests"].set(2, {});
    await mount();
    expect(q("queued-indicator")).not.toBeNull();
    expect(text()).toContain("2 changes are waiting to sync.");

    sent.length = 0;
    await act(async () => { q("button-force-sync")!.click(); });
    expect(sent).toEqual(["REPLAY_OFFLINE_QUEUE"]);
    expect(q("button-force-sync")!.disabled).toBe(true);

    stores["pending-requests"].delete(1);
    await workerSays("OFFLINE_QUEUE_CHANGED");
    expect(text()).toContain("1 change is waiting to sync.");
    expect(q("button-force-sync")!.disabled).toBe(false);

    stores["pending-requests"].clear();
    await workerSays("OFFLINE_QUEUE_CHANGED");
    expect(q("queued-indicator")).toBeNull();
  });

  it("offline, names what is kept and says the rest won't save; a new kept save is counted at once", async () => {
    online = false;
    await mount();
    expect(text()).toContain("Drive stops, courthouse results and logged calls and texts are kept");
    expect(text()).toContain("Other changes won't save.");
    stores["pending-requests"].set(1, {});
    await workerSays("OFFLINE_QUEUE_CHANGED");
    expect(text()).toContain("1 change is kept on this device.");
  });

  it("back online with nothing kept, claims no syncing", async () => {
    await mount();
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(text()).toBe("Back online.");
    expect(sent).toContain("REPLAY_OFFLINE_QUEUE");
  });

  it("downloads nothing: the lists it used to fetch every five minutes were never read", async () => {
    await mount();
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("saves refused while the app was closed", () => {
  it("are reported once, and the store is emptied", async () => {
    stores.cache.set("refused", { key: "refused", value: 2 });
    stores.cache.set("leads", { key: "leads", value: [{ id: 1 }] });
    await mount();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0].title).toBe("2 saved changes weren't accepted");
    expect(stores.cache.size).toBe(0);
  });

  it("texts and changes an earlier version kept are said not to have been sent", async () => {
    stores.cache.set("unsent-texts", { key: "unsent-texts", value: 2 });
    stores.cache.set("unsent-changes", { key: "unsent-changes", value: 1 });
    stores.cache.set("refused", { key: "refused", value: 1 });
    await mount();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0].title).toBe("2 texts and 2 changes made without signal were not sent");
    expect(toast.mock.calls[0][0].description).toContain("Send a text again if you still want it to go.");
    expect(stores.cache.size).toBe(0);
  });

  it("the same is said at once when the app is open", async () => {
    function Listener() { usePWA(); return null; }
    host = document.createElement("div");
    root = createRoot(host);
    Object.assign(navigator.serviceWorker, { register: async () => ({ scope: "/" }) });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    await act(async () => { root!.render(<Listener />); });
    await act(async () => { workerListeners.forEach((l) => l({ data: { type: "OFFLINE_NOT_SENT", texts: 1, changes: 0 } })); });
    expect(toast.mock.calls.map(([t]) => t.title)).toEqual(["1 text made without signal was not sent"]);
    expect(toast.mock.calls[0][0].description).not.toContain("Check your records");
  });

  it("say nothing when there were none", async () => {
    await mount();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("a save made while the phone knows it is offline", () => {
  it("fails now instead of being held and sent by itself later", async () => {
    onlineManager.setOnline(false);
    const send = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    const observer = new MutationObserver(queryClient, { mutationFn: send });
    await expect(Promise.race([
      observer.mutate(),
      new Promise((r) => setTimeout(() => r("held back"), 200)),
    ])).rejects.toThrow("Failed to fetch");
    expect(send).toHaveBeenCalledTimes(1);
    onlineManager.setOnline(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(send).toHaveBeenCalledTimes(1);
  });
});
