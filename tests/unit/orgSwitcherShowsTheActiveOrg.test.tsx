// @vitest-environment jsdom
/**
 * The header names, and the list ticks, the organization the pages show
 * (staging walk, 2026-12-21). When the server does not say which one is active
 * the switcher asks, and never names the first org in the list as a guess.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrgSwitcher } from "@/components/org-switcher";
import { queryClient } from "@/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const ORGS = [
  { id: 1, name: "Alder Land", slug: "alder", role: "owner", isOwner: true },
  { id: 2, name: "Birch Acres", slug: "birch", role: "va", isOwner: false },
];
let active: number | null;
let holdRefetch: Promise<void> | null;
let root: Root;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const ticked = (id: number) => q(`org-switcher-item-${id}`)!.querySelector(".text-primary") !== null;

async function mount() {
  await act(async () => { root.render(<QueryClientProvider client={queryClient}><OrgSwitcher /></QueryClientProvider>); });
  await settle();
}

beforeEach(() => {
  queryClient.clear();
  holdRefetch = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      active = JSON.parse(String(init.body)).organizationId;
      return new Response(JSON.stringify({ ok: true, activeOrganizationId: active }), { status: 200 });
    }
    if (holdRefetch) await holdRefetch;
    return new Response(JSON.stringify({ organizations: ORGS, activeOrganizationId: active }), { status: 200 });
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the organization switcher", () => {
  it("names and ticks the new org as soon as the switch succeeds, and after the refetch", async () => {
    active = 1;
    await mount();
    expect(q("org-switcher-trigger")!.textContent).toBe("Alder Land");
    await act(async () => { q("org-switcher-trigger")!.click(); });
    expect(ticked(1)).toBe(true);

    let release!: () => void;
    holdRefetch = new Promise((r) => (release = r));
    await act(async () => { q("org-switcher-item-2")!.click(); });
    await settle();
    expect(q("org-switcher-trigger")!.textContent, "the old name while the refetch runs").toBe("Birch Acres");
    release();
    await settle();
    expect(q("org-switcher-trigger")!.textContent).toBe("Birch Acres");
    await act(async () => { q("org-switcher-trigger")!.click(); });
    expect(ticked(2)).toBe(true);
    expect(ticked(1)).toBe(false);
  });

  it("does not guess when the active org is unknown", async () => {
    active = null;
    await mount();
    expect(q("org-switcher-trigger")!.textContent).toBe("Select organization");
  });
});
