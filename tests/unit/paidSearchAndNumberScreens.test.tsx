// @vitest-environment jsdom
/**
 * Two screens where a tap costs money (2026-12-31).
 *
 * Comparables ran a ten-cent search for every character typed in a filter.
 * A phone number was given back to Twilio by one tap on a bin.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ toast, useToast: () => ({ toast }) }));
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { CompsAnalysis } from "../../client/src/components/comps-analysis";
import { PhoneNumbersSettings } from "../../client/src/components/phone-numbers-settings";
import { getQueryFn } from "../../client/src/lib/queryClient";

let container: HTMLDivElement;
let root: Root;
let asked: Array<{ method: string; url: string }>;
let answer: (method: string, url: string) => { status?: number; body: unknown };

beforeEach(() => {
  toast.mockClear();
  asked = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    asked.push({ method, url });
    const { status = 200, body } = answer(method, url);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const by = (id: string) => document.body.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const settle = async (until: () => boolean) => {
  const end = Date.now() + 5000;
  while (!until() && Date.now() < end) await wait(20);
  expect(until(), document.body.textContent ?? "").toBe(true);
};
const click = (id: string) => act(async () => { by(id)!.click(); });
const type = (id: string, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(by(id), value);
    by(id)!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const render = (el: React.ReactElement) =>
  act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: getQueryFn({ on401: "throw" }) } } })}>
      <TooltipProvider>{el}</TooltipProvider>
    </QueryClientProvider>,
  ));

describe("the Comparables filters", () => {
  const searches = () => asked.filter((a) => a.url.includes("/comps?")).map((a) => Object.fromEntries(new URL(a.url, "http://x").searchParams));

  it("search only when asked to, once, with everything that was typed", async () => {
    answer = () => ({ body: { success: true, comps: [] } });
    await render(<CompsAnalysis property={{ id: 3, latitude: "35", longitude: "-106", sizeAcres: "10" } as never} />);
    await settle(() => searches().length === 1);
    await click("button-toggle-filters");
    for (const v of ["1", "12", "12.5"]) await type("input-min-acreage", v);
    await type("input-max-acreage", "40");
    await type("input-radius", "10");
    // Ten miles is further than the service searches: the browser says so and nothing is sent.
    await click("button-search-comps");
    await wait(80);
    expect(searches()).toHaveLength(1);
    expect(by("input-min-acreage")!.value).toBe("12.5");

    await type("input-radius", "4");
    await wait(80);
    expect(searches()).toHaveLength(1);
    await click("button-search-comps");
    await settle(() => searches().length === 2);
    expect(searches()[1]).toEqual({ radius: "4", minAcreage: "12.5", maxAcreage: "40" });
    await wait(80);
    expect(searches()).toHaveLength(2);
  });
});

describe("releasing a phone number", () => {
  const number = { id: 4, phoneNumber: "+15125550100", friendlyName: null, capabilities: null, status: "active", isDefault: true };
  const deletes = () => asked.filter((a) => a.method === "DELETE");

  it("asks first, and says texts go out from it", async () => {
    answer = (method) => ({ body: method === "GET" ? [number] : { success: true, released: true } });
    await render(<PhoneNumbersSettings />);
    await settle(() => !!by("button-delete-phone-4"));
    await click("button-delete-phone-4");
    expect(by("confirm-dialog-title")!.textContent).toBe("Release (512) 555-0100?");
    expect(by("confirm-dialog-description")!.textContent).toMatch(/Your texts and calls go out from this number/);
    await wait(60);
    expect(deletes()).toEqual([]);
    await click("button-confirm-cancel");
    expect(deletes()).toEqual([]);
    await click("button-delete-phone-4");
    await click("button-confirm-action");
    await settle(() => toast.mock.calls.length === 1);
    expect(deletes()).toHaveLength(1);
    expect(toast.mock.calls[0][0]).toMatchObject({ title: "Phone number released" });
  });

  it("doesn't call it released when the connected account never had it", async () => {
    answer = (method) => ({ body: method === "GET" ? [number] : { success: true, released: false } });
    await render(<PhoneNumbersSettings />);
    await settle(() => !!by("button-delete-phone-4"));
    await click("button-delete-phone-4");
    await click("button-confirm-action");
    await settle(() => toast.mock.calls.length > 0);
    expect(toast.mock.calls[0][0]).toMatchObject({ title: "Number taken off your list", description: expect.stringMatching(/may still be paying for it/) });
  });

  it("says in Twilio's place why it was not released", async () => {
    const why = "Twilio refused, so the number wasn't released and Twilio still bills you for it.";
    answer = (method) => (method === "GET" ? { body: [number] } : { status: 400, body: { error: "BAD_REQUEST", message: why, statusCode: 400 } });
    await render(<PhoneNumbersSettings />);
    await settle(() => !!by("button-delete-phone-4"));
    await click("button-delete-phone-4");
    await click("button-confirm-action");
    await settle(() => toast.mock.calls.length === 1);
    expect(toast.mock.calls[0][0]).toMatchObject({ title: "Couldn't release number", description: why });
  });
});
