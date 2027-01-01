// @vitest-environment jsdom
/**
 * Editing a lead's number says what happens to their consent before saving
 * (2026-12-31). The server takes the consent off with the old number
 * (consentStaysWithItsNumber.realdb.test.ts); the form used to say nothing.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { navigate } from "wouter/use-browser-location";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true, isFounder: false }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/pax-context-button", () => ({ PaxContextButton: () => null }));
vi.mock("@/components/leads/LeadQualityDistribution", () => ({ LeadQualityDistribution: () => null }));
vi.mock("@/components/ui/tooltip", () => {
  const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return { TooltipProvider: Plain, Tooltip: Plain, TooltipTrigger: Plain, TooltipContent: () => null };
});
// jsdom can't open a Radix menu; its items are drawn in place.
vi.mock("@/components/ui/dropdown-menu", () => {
  const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Item = ({ children, onClick, "data-testid": id }: { children?: React.ReactNode; onClick?: () => void; "data-testid"?: string }) => (
    <button type="button" onClick={onClick} data-testid={id}>{children}</button>
  );
  return {
    DropdownMenu: Plain, DropdownMenuTrigger: Plain, DropdownMenuContent: Plain, DropdownMenuLabel: Plain, DropdownMenuGroup: Plain,
    DropdownMenuPortal: Plain, DropdownMenuSub: Plain, DropdownMenuSubTrigger: Plain, DropdownMenuSubContent: Plain, DropdownMenuRadioGroup: Plain,
    DropdownMenuSeparator: () => null, DropdownMenuShortcut: Plain, DropdownMenuItem: Item, DropdownMenuCheckboxItem: Item, DropdownMenuRadioItem: Item,
  };
});

import LeadsPage from "@/pages/leads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const width = window.innerWidth;
const setWidth = (value: number) => Object.defineProperty(window, "innerWidth", { value, configurable: true, writable: true });
const flush = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const tid = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const lead = (id: number, tcpaConsent: boolean) => ({ id, firstName: "Ana", lastName: "Ruiz", email: "ana@example.test", phone: "(512) 555-0100", status: "new", tcpaConsent, doNotContact: false });

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  setWidth(1280);
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    if (url.startsWith("/api/me/permissions")) return json({ role: "owner", permissions: {} });
    if (/^\/api\/leads(\/paginated)?(\?|$)/.test(url)) return json({ data: [lead(1, true), lead(2, false)], total: 2, hasMore: false, nextCursor: null });
    return json([]);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setWidth(width);
  navigate("/");
});

const edit = async (id: number) => {
  navigate("/leads");
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (await fetch(String(queryKey[0]))).json() } } })}>
        <LeadsPage />
      </QueryClientProvider>,
    );
  });
  const item = () => tid(`button-edit-lead-${id}`) ?? tid(`button-edit-lead-mobile-${id}`);
  for (let i = 0; i < 200 && !item(); i++) await flush(25);
  const button = item();
  expect(button, "an Edit item for the lead").not.toBeNull();
  await act(async () => button!.click());
  for (let i = 0; i < 200 && !tid("input-phone"); i++) await flush(25);
};
const phoneTo = async (value: string) => {
  const box = tid<HTMLInputElement>("input-phone")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const notice = () => tid("text-new-number-needs-consent")?.textContent ?? null;

it("a new number says the consent was for the old one, and the same number doesn't", async () => {
  await edit(1);
  expect(notice()).toBeNull();
  await phoneTo("512-555-0100");
  expect(notice()).toBeNull();
  await phoneTo("5125550199");
  expect(notice()).toContain("given for the old number");
});

it("a lead who never consented is told nothing", async () => {
  await edit(2);
  await phoneTo("5125550199");
  expect(notice()).toBeNull();
});
