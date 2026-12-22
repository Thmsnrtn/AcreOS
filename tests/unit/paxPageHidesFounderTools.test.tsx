// @vitest-environment jsdom
/**
 * The Pax page as a customer sees it (staging walk, 2026-12-21). The walker
 * used the founder's account and met "Founder agent console". This renders the
 * real page and the real menu twice, once per account, so the customer case is
 * proven against a page that does show the founder door to the founder.
 * Controls, What Pax did and Appeals are customer features and stay.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ isFounder: false }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u1" }, isFounder: auth.isFounder, isLoading: false, isAuthenticated: true }),
}));

import CommandCenterPage from "@/pages/command-center";
import { PaxOverflowMenu } from "@/components/pax/pax-overflow-menu";
import { queryClient } from "@/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
})) as unknown as typeof window.matchMedia;

let root: Root;
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

async function openPaxAs(founder: boolean) {
  auth.isFounder = founder;
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><PaxOverflowMenu /><CommandCenterPage /></QueryClientProvider>);
  });
  await settle();
  await act(async () => {
    q("pax-overflow-trigger")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
}
const founderLinks = () => [...document.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "").filter((h) => h.startsWith("/founder"));

beforeEach(() => {
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("founder tools on the Pax page", () => {
  it("a customer gets Controls, What Pax did and Appeals, and no founder tool", async () => {
    await openPaxAs(false);
    for (const id of ["pax-footer-controls", "pax-footer-receipts", "pax-footer-appeals", "pax-menu-controls", "pax-menu-activity", "pax-menu-appeals"]) {
      expect(q(id), id).not.toBeNull();
    }
    expect(q("link-founder-agent-console")).toBeNull();
    expect(q("pax-menu-agents")).toBeNull();
    expect(founderLinks()).toEqual([]);
    expect(document.body.textContent).not.toMatch(/founder/i);
  });

  it("the founder does get them, so the customer case is not passing on an empty page", async () => {
    await openPaxAs(true);
    expect(q("link-founder-agent-console")).not.toBeNull();
    expect(q("pax-menu-agents")).not.toBeNull();
    expect(founderLinks()).toEqual(["/founder/agent-queue"]);
  });
});
