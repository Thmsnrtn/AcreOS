// @vitest-environment jsdom
/**
 * A page names the company it was loaded for with every change it sends, and
 * says so once when the server refuses one because another company is open now.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }), toast: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

/** What each request named, in order, and the company the server has open. */
let sent: Array<{ method: string; url: string; company: string | null }>;
let open: number;
/** The company named by answers the browser gives again from its own store, when it has any. */
let kept: number | null;
let root: Root;
const nativeFetch = window.fetch;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });

/** A page load: the app's own modules, fresh, over a server that answers as ours does. */
async function loadPage() {
  vi.resetModules();
  window.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const company = new Headers(init?.headers).get("x-company-id");
    sent.push({ method, url, company });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: kept !== null && method === "GET" ? { "x-company-id": String(kept), "cache-control": "private, max-age=300" } : { "x-company-id": String(open) },
    });
    if (url.endsWith("/switch-organization")) {
      open = JSON.parse(String(init?.body)).organizationId;
      return new Response(JSON.stringify({ ok: true }));
    }
    if (method !== "GET" && company !== null && company !== String(open)) return json({ error: "COMPANY_CHANGED", message: "This page was showing another company." }, 409);
    if (url === "/api/taken") return json({ error: "CONFLICT", message: "Taken" }, 409);
    if (url === "/api/auth/organizations") return json({ organizations: [{ id: 1, name: "Alder", role: "owner", isOwner: true }, { id: 2, name: "Birch", role: "va", isOwner: false }], activeOrganizationId: open });
    return json({ company: open });
  }) as typeof fetch;
  (await import("@/lib/csrf-fetch")).installCsrfFetchInterceptor();
  const { queryClient, apiRequest } = await import("@/lib/queryClient");
  const { CompanyChangedNotice } = await import("@/components/company-changed-notice");
  const { OrgSwitcher } = await import("@/components/org-switcher");
  await act(async () => root.render(<QueryClientProvider client={queryClient}><CompanyChangedNotice /><OrgSwitcher /></QueryClientProvider>));
  await settle();
  return { queryClient, apiRequest };
}
const post = (url: string) => act(async () => { await window.fetch(url, { method: "POST", body: "{}" }); });
const named = (url: string) => sent.filter((r) => r.url === url).map((r) => r.company);

beforeEach(() => {
  sent = [];
  open = 1;
  kept = null;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  window.fetch = nativeFetch;
});

describe("a page and its company", () => {
  it("does not take its company from an answer the browser kept from before a switch", async () => {
    kept = 9;
    await loadPage();
    await post("/api/leads");
    expect(named("/api/leads"), "not known yet, so it is served as it always was").toEqual([null]);
    kept = null;
    await act(async () => { await window.fetch("/api/organization"); });
    await post("/api/leads");
    expect(named("/api/leads")).toEqual([null, "1"]);
  });

  it("names the company it was loaded for with every change, however it is sent, and with nothing else", async () => {
    const { apiRequest } = await loadPage();
    await post("/api/leads");
    await act(async () => { await apiRequest("PATCH", "/api/deals/4", {}); });
    await act(async () => { await window.fetch("https://elsewhere.test/x", { method: "POST" }); });
    expect(named("/api/leads")).toEqual(["1"]);
    expect(named("/api/deals/4")).toEqual(["1"]);
    expect(named("https://elsewhere.test/x")).toEqual([null]);
    expect(sent.filter((r) => r.method === "GET").every((r) => r.company === null)).toBe(true);
  });

  it("keeps to it when another tab opens another company, and says why the change was not saved", async () => {
    await loadPage();
    open = 2;
    await act(async () => { await window.fetch("/api/leads"); });
    expect(q("confirm-dialog-title")).toBeNull();
    await post("/api/leads");
    expect(named("/api/leads")).toEqual([null, "1"]);
    expect(q("confirm-dialog-title")!.textContent).toBe("This page was showing another company");
    expect(q("confirm-dialog-description")!.textContent).toContain("Your change was not saved.");
    expect(q("button-confirm-action")!.textContent).toBe("Reload");
    await act(async () => { q("button-confirm-cancel")!.click(); });
    await settle();
    expect(q("confirm-dialog-title")).toBeNull();
  });

  it("another kind of conflict is left to its own screen, which can still read the answer", async () => {
    await loadPage();
    let body: { message?: string } = {};
    await act(async () => { body = await (await window.fetch("/api/taken", { method: "POST" })).json(); });
    expect(body.message).toBe("Taken");
    expect(q("confirm-dialog-title")).toBeNull();
  });
});

describe("switching company in this tab", () => {
  it("drops what the page held, asks again, and saves in the new company", async () => {
    const { queryClient } = await loadPage();
    queryClient.setQueryData(["/api/leads"], ["from Alder"]);
    queryClient.setQueryData(["/api/auth/user"], { id: "u-1" });
    await act(async () => { q("org-switcher-trigger")!.click(); });
    await act(async () => { q("org-switcher-item-2")!.click(); });
    await settle();
    expect(queryClient.getQueryData(["/api/leads"])).toBeUndefined();
    expect(queryClient.getQueryData(["/api/auth/user"]), "switching company is not signing out").toEqual({ id: "u-1" });
    expect(q("org-switcher-trigger")!.textContent).toBe("Birch");
    await post("/api/leads");
    expect(named("/api/leads")).toEqual(["2"]);
    expect(q("confirm-dialog-title")).toBeNull();
  });
});
