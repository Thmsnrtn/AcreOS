// @vitest-environment jsdom
/**
 * The phone-alert switch in Settings says whether this device is on for the
 * company on screen, as the server has it; and signing out lets the device go
 * without ever holding the sign-out up.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@clerk/react", () => ({ useClerk: () => ({ signOut: async () => undefined }) }));

import { queryClient } from "@/lib/queryClient";
import { NotificationPreferences } from "@/components/notification-preferences";
import { useAuth } from "@/hooks/use-auth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const HERE = "https://push.example.test/this-device";
let device: { endpoint: string; unsubscribe: () => Promise<boolean>; toJSON: () => object } | null;
let on: string[]; // the devices the server has for the company on screen
let fail: Set<string>;
let calls: Array<{ url: string; body: unknown }>;
let root: Root;
const box = () => document.querySelector<HTMLButtonElement>('[data-testid="notification-push-device"]')!;
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2)); });
const show = async (node: React.ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>));
  await settle();
};

beforeEach(() => {
  queryClient.clear();
  toast.mockReset();
  on = [];
  fail = new Set();
  calls = [];
  device = { endpoint: HERE, unsubscribe: vi.fn(async () => true), toJSON: () => ({ endpoint: HERE, keys: { p256dh: "k", auth: "a" } }) };
  const registration = { pushManager: { getSubscription: async () => device, subscribe: async () => device } };
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: async () => "granted" });
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { ready: Promise.resolve(registration), getRegistration: async () => registration, addEventListener() {}, removeEventListener() {} } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (fail.has(url)) return new Response(JSON.stringify({ error: "X", message: "x" }), { status: 400 });
    if (init?.method && init.method !== "GET") {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url === "/api/push/subscribe") on = [...on, body.endpoint];
      if (url === "/api/push/unsubscribe") on = on.filter((e) => e !== body.endpoint);
      return new Response("{}", { status: 200 });
    }
    if (url === "/api/push/devices") return new Response(JSON.stringify({ endpoints: on }));
    if (url === "/api/push/vapid-public-key") return new Response(JSON.stringify({ publicKey: "AAAA" }));
    if (url.startsWith("/api/notifications/preferences/schema")) return new Response("[]");
    if (url.startsWith("/api/notifications/preferences")) return new Response(JSON.stringify({ globalMute: false, overrides: {} }));
    return new Response(JSON.stringify({ enabled: false }));
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllGlobals();
});

describe("the switch for this device", () => {
  it("is on only when the server has this device for the company on screen, and follows a switch", async () => {
    on = ["https://push.example.test/another", HERE];
    await show(<NotificationPreferences />);
    expect(box().getAttribute("aria-checked")).toBe("true");
    on = ["https://push.example.test/another"];
    await act(async () => { await queryClient.resetQueries({ queryKey: ["/api/push/devices"] }); });
    await settle();
    expect(box().getAttribute("aria-checked")).toBe("false");
  });

  it("turning it on and off changes this company only; the browser stays registered for the others", async () => {
    await show(<NotificationPreferences />);
    await act(async () => box().click());
    await settle();
    expect(box().getAttribute("aria-checked")).toBe("true");
    await act(async () => box().click());
    await settle();
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(calls.filter((c) => c.url.startsWith("/api/push/")).map((c) => c.url)).toEqual(["/api/push/subscribe", "/api/push/unsubscribe"]);
    expect(device!.unsubscribe).not.toHaveBeenCalled();
  });

  it("stays on, and says so, when turning it off was refused", async () => {
    on = [HERE];
    fail.add("/api/push/unsubscribe");
    await show(<NotificationPreferences />);
    await act(async () => box().click());
    await settle();
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(toast.mock.calls.at(-1)![0]).toMatchObject({ title: "Couldn't turn alerts off" });
  });

  it("does not guess when the server can't be asked", async () => {
    fail.add("/api/push/devices");
    await show(<NotificationPreferences />);
    expect(document.body.textContent).toContain("We couldn't check whether this device is on for this company.");
    expect(box().disabled).toBe(true);
  });
});

describe("signing out", () => {
  const order = () => calls.map((c) => c.url);
  async function signOut() {
    let logout!: () => Promise<void>;
    const Out = () => { logout = useAuth().logout; return null; };
    await show(<Out />);
    await act(async () => { await logout().catch(() => undefined); });
  }

  it("lets this device go before the session ends, on the server and in the browser", async () => {
    await signOut();
    expect(calls[0]).toEqual({ url: "/api/push/forget-device", body: { endpoint: HERE } });
    expect(order()).toContain("/api/auth/logout");
    expect(device!.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("goes ahead when there is no device, when the browser throws, and when nothing answers", async () => {
    for (const now of [
      () => { device = null; },
      () => { device = { endpoint: HERE, toJSON: () => ({}), unsubscribe: async () => { throw new Error("no"); } }; },
      () => { Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: () => Promise.reject(new Error("no")) } }); },
      () => { Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: () => new Promise(() => undefined) } }); },
    ]) {
      calls = [];
      now();
      const started = Date.now();
      await signOut();
      expect(order()).toContain("/api/auth/logout");
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });
});
