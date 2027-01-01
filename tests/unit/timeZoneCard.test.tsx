// @vitest-environment jsdom
/**
 * Settings → Organization → Time zone, and the zone a new account starts on.
 *
 * organizations.timezone starts as Eastern Time and nothing wrote it, so every
 * account ran on Eastern days: what is due today, what is late, which year a
 * payment counts in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const h = vi.hoisted(() => ({
  org: {} as Record<string, unknown>,
  setup: {} as Record<string, unknown>,
  role: "owner",
  fail: null as string | null,
  refuseZone: false,
  statusDown: false,
  device: "America/Denver" as string | null,
  patches: [] as Record<string, unknown>[],
  reads: [] as string[],
  /** For each skip, how many changes to the account came before it. */
  skips: [] as number[],
}));

vi.mock("@/lib/device-time-zone", () => ({ deviceTimeZone: () => h.device }));
// Radix's Select can't open in jsdom.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) => (
    <select data-testid="select" value={value} onChange={(e) => onValueChange(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}));

const { TimeZoneCard } = await import("../../client/src/components/settings/TimeZoneCard");
const { default: OnboardingV2 } = await import("../../client/src/pages/onboarding-v2");
const { queryClient } = await import("../../client/src/lib/queryClient");
const { AI_DISCLOSURE_VERSION } = await import("../../client/src/components/onboarding/AiDisclosureDialog");
const { namedTimeZone, timeZoneLabel, US_TIME_ZONES } = await import("../../shared/dates/timeZones");

const verticals: unknown = JSON.parse(readFileSync(resolve(__dirname, "../../client/public/onboarding-verticals.json"), "utf8"));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(h, { org: { id: 7, name: "Cedar Land", timezone: "America/New_York", settings: {} }, setup: {}, role: "owner", fail: null, refuseZone: false, device: "America/Denver", patches: [], reads: [], skips: [], statusDown: false });
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET") h.reads.push(url);
    if (h.fail && url.includes(h.fail)) return json({ error: "x", message: "down", statusCode: 500 }, 500);
    if (url.includes("/api/me/ai-disclosure/status")) return json({ disclosed: true, version: AI_DISCLOSURE_VERSION, at: "2026-11-01T00:00:00Z" });
    if (url.includes("/api/me/permissions")) return json({ role: h.role, permissions: {} });
    if (url.includes("/api/onboarding/status") && h.statusDown) return json({ error: "INTERNAL", message: "Something went wrong", statusCode: 500 }, 500);
    if (url.includes("/api/onboarding/status")) return json({ completed: false, currentStep: 0, data: h.setup });
    if (url.includes("/api/onboarding/skip")) h.skips.push(h.patches.length);
    if (url.includes("/onboarding-verticals.json")) return json(verticals);
    if (url.includes("/api/organization")) {
      if (method === "PATCH") {
        const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
        h.patches.push(body);
        if (h.refuseZone && "timezone" in body) return json({ error: "validation_failed", message: "Choose a time zone from the list.", statusCode: 422 }, 422);
        h.org = { ...h.org, ...body };
      }
      return json(h.org);
    }
    return json({});
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const byId = <T extends HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 300 && !until(); i++) await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  expect(until()).toBe(true);
};
const render = async (page: React.ReactNode, until: () => boolean) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><Router hook={memoryLocation({ path: "/onboarding-v2" }).hook}>{page}</Router></QueryClientProvider>));
  await settle(until);
};
const picker = () => byId<HTMLSelectElement>("select")!;
const pick = (zone: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(picker(), zone);
  picker().dispatchEvent(new Event("change", { bubbles: true }));
});
const save = () => byId<HTMLButtonElement>("button-save-time-zone")!;

describe("the time zone card", () => {
  it("shows the zone in use, points out this device's, and saves the one picked", async () => {
    await render(<TimeZoneCard />, () => picker() !== null);
    expect(picker().value).toBe("America/New_York");
    expect(byId("text-device-time-zone")!.textContent).toBe("This device is set to Mountain Time.");
    expect(save().disabled).toBe(true);
    pick("America/Denver");
    expect(byId("text-device-time-zone")).toBeNull();
    h.reads = [];
    act(() => save().click());
    await settle(() => h.patches.length === 1 && save().textContent === "Save" && save().disabled);
    expect(h.patches).toEqual([{ timezone: "America/Denver" }]);
    expect(picker().value).toBe("America/Denver");
    // What is due today can change on any screen, so everything is read again.
    expect(h.reads.some((url) => url.includes("/api/me/permissions"))).toBe(true);
  });

  it("an account with no zone on file is counted in UTC, and is shown so", async () => {
    h.org.timezone = null;
    await render(<TimeZoneCard />, () => picker() !== null);
    expect(picker().value).toBe("UTC");
  });

  it("offers the saved zone and this device's when neither is on the list", async () => {
    h.org.timezone = "America/Detroit";
    h.device = "Europe/London";
    await render(<TimeZoneCard />, () => picker() !== null);
    expect(picker().value).toBe("America/Detroit");
    const words = [...picker().options].map((o) => o.textContent);
    expect(words.slice(-2)).toEqual(["Detroit (Eastern Time)", "London (United Kingdom Time)"]);
    expect(new Set(words).size).toBe(US_TIME_ZONES.length + 2);
  });

  it("a member reads it and cannot change it", async () => {
    h.role = "member";
    await render(<TimeZoneCard />, () => byId("text-time-zone") !== null);
    expect(byId("text-time-zone")!.textContent).toBe("Eastern Time");
    expect(picker()).toBeNull();
  });

  it.each(["/api/organization", "/api/me/permissions"])("says it couldn't load when %s fails", async (url) => {
    h.fail = url;
    await render(<TimeZoneCard />, () => byId("error-time-zone-title") !== null);
    expect(picker()).toBeNull();
  });

  it("is mounted once, inside the Organization tab", () => {
    const file = resolve(__dirname, "../../client/src/pages/settings.tsx");
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const mounts: string[] = [];
    const walk = (n: ts.Node, tab: string) => {
      const open = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
      const name = open?.tagName.getText(sf);
      if (name === "TabsContent") tab = /value="(\w+)"/.exec(open!.getText(sf))?.[1] ?? tab;
      if (name === "TimeZoneCard") mounts.push(tab);
      ts.forEachChild(n, (c) => walk(c, tab));
    };
    walk(sf, "");
    expect(mounts).toEqual(["organization"]);
  });
});

describe("the zone a new account starts on", () => {
  const zones = () => h.patches.filter((p) => "timezone" in p);
  const finishFirstStep = async () => {
    await render(<OnboardingV2 />, () => byId<HTMLInputElement>("input-org-name")?.value === "Cedar Land");
    act(() => byId("button-continue-workspace")!.click());
    await settle(() => byId("card-load-sample-data") !== null);
  };

  it("is this device's", async () => {
    await finishFirstStep();
    expect(zones()).toEqual([{ timezone: "America/Denver" }]);
  });

  it("is left alone when set-up is run again", async () => {
    h.setup = { businessType: "land_flipper" };
    await finishFirstStep();
    expect(zones()).toEqual([]);
  });

  it("is left alone when the device gives none", async () => {
    h.device = null;
    await finishFirstStep();
    expect(zones()).toEqual([]);
  });

  it("does not stop sign-up when it can't be saved", async () => {
    h.refuseZone = true;
    await finishFirstStep();
    expect(zones()).toHaveLength(1);
  });

  // 2026-12-31: "Skip for now" left the account on Eastern Time.
  const skip = async () => {
    await render(<OnboardingV2 />, () => byId<HTMLInputElement>("input-org-name")?.value === "Cedar Land");
    act(() => byId("button-skip-onboarding")!.click());
    await settle(() => h.skips.length === 1);
  };

  it("is this device's when set-up is skipped, saved before the app opens", async () => {
    await skip();
    expect(zones()).toEqual([{ timezone: "America/Denver" }]);
    expect(h.skips).toEqual([1]);
  });

  it.each([{ skipped: true }, { businessType: "land_flipper" }])("is left alone when set-up is skipped a second time (%j)", async (before) => {
    h.setup = before;
    await skip();
    expect(zones()).toEqual([]);
  });

  it("is left alone when the app can't tell whether set-up was done before", async () => {
    h.statusDown = true;
    await skip();
    expect(zones()).toEqual([]);
  });

  it("does not stop a skip when it can't be saved", async () => {
    h.refuseZone = true;
    await skip();
    expect(zones()).toHaveLength(1);
  });
});

describe("zone names", () => {
  it("every listed zone is a real one with its own name", () => {
    expect(US_TIME_ZONES.map((z) => namedTimeZone(z.value))).toEqual(US_TIME_ZONES.map((z) => z.value));
    expect(new Set(US_TIME_ZONES.map((z) => z.label)).size).toBe(US_TIME_ZONES.length);
  });
  it("an old name becomes the current one; an offset or nonsense is refused", () => {
    expect(namedTimeZone("US/Pacific")).toBe("America/Los_Angeles");
    for (const v of ["+05:00", "UTC", "", "Mars/Base", null, 5, `America/${"x".repeat(80)}`]) expect(namedTimeZone(v)).toBeNull();
    expect(timeZoneLabel("Mars/Base")).toBe("Base");
  });
});
