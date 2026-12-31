// @vitest-environment jsdom
/**
 * Signing out: reachable on a phone, and never a silent loss.
 *
 * The desktop sidebar, which holds Sign Out, is hidden on a phone, and nothing
 * else offered it, so a phone could not be signed out at all. And signing out
 * clears the device, including the saves made without signal that are still
 * waiting to be sent; it did that without a word.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ logout: vi.fn(async (_opts?: { inviteToken?: string }) => undefined), kept: async (): Promise<number> => 0 }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u-1" }, isLoading: false, isAuthenticated: true, isFounder: false, authFailCount: 0, logout: h.logout }),
}));
vi.mock("@/hooks/useOfflineSync", () => ({ countKeptSaves: () => h.kept() }));
vi.mock("@/hooks/use-hidden-routes", () => ({ useHiddenRoutes: () => [] }));
vi.mock("@/hooks/use-organization", () => ({ useOrganization: () => ({ data: { id: 1, subscriptionTier: "starter" }, isLoading: false }) }));
vi.mock("@/contexts/theme-context", () => ({
  useTheme: () => ({ themeConfig: { theme: "fieldstone", mode: "light" }, setThemeConfig: () => {}, resolvedMode: "light", theme: "light", setTheme: () => {}, toggleTheme: () => {} }),
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar, SidebarProvider } from "../../client/src/components/layout-sidebar";
import { MobileCommandDrawer } from "../../client/src/components/mobile/MobileCommandDrawer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const press = (id: string) => act(async () => { byId(id)!.click(); await new Promise((r) => setTimeout(r, 20)); });
async function render(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => null } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>{node}</TooltipProvider></QueryClientProvider>));
}
/** The phone menu as the bottom bar hosts it: choosing something closes it. */
function PhoneMenu() {
  const [open, setOpen] = React.useState(true);
  return <MobileCommandDrawer open={open} onOpenChange={setOpen} />;
}

beforeEach(() => {
  h.logout.mockClear();
  h.kept = async () => 0;
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe.each([
  ["the phone's More menu", "mobile-drawer-sign-out", () => <PhoneMenu />],
  ["the sidebar", "button-logout", () => <SidebarProvider><Sidebar /></SidebarProvider>],
])("signing out from %s", (_where, button, screen) => {
  it("signs out at once when nothing is waiting", async () => {
    await render(screen());
    await press(button);
    expect(h.logout).toHaveBeenCalledTimes(1);
    expect(byId("confirm-dialog-title")).toBeNull();
  });

  it("asks first when saves are waiting, and staying signed in keeps them", async () => {
    h.kept = async () => 3;
    await render(screen());
    await press(button);
    expect(h.logout).not.toHaveBeenCalled();
    expect(byId("confirm-dialog-title")!.textContent).toBe("3 saves haven't been sent yet");
    expect(byId("confirm-dialog-description")!.textContent).toContain("Signing out deletes them.");
    await press("button-confirm-cancel");
    expect(byId("confirm-dialog-title")).toBeNull();
    expect(h.logout).not.toHaveBeenCalled();
  });

  it("signs out when told to anyway", async () => {
    h.kept = async () => 1;
    await render(screen());
    await press(button);
    expect(byId("confirm-dialog-title")!.textContent).toBe("1 save hasn't been sent yet");
    await press("button-confirm-action");
    expect(h.logout).toHaveBeenCalledTimes(1);
  });
});

describe("the phone's More menu", () => {
  it("finds Sign out by typing it, and hides it for anything else", async () => {
    await render(<PhoneMenu />);
    const type = (value: string) => act(async () => {
      const input = byId("mobile-command-search") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("Sign");
    expect(byId("mobile-drawer-sign-out")).not.toBeNull();
    expect(document.body.textContent).not.toContain("No actions found");
    await type("listings");
    expect(byId("mobile-drawer-sign-out")).toBeNull();
    await type("zzz");
    expect(document.body.textContent).toContain("No actions found");
  });
});

describe("storage that fails or never answers", () => {
  it.each([
    ["refuses", async () => { throw new Error("no storage in private browsing"); }],
    ["never answers", () => new Promise<number>(() => undefined)],
  ])("still lets them sign out when it %s", async (_how, kept) => {
    h.kept = kept;
    await render(<PhoneMenu />);
    await press("mobile-drawer-sign-out");
    await act(async () => { await vi.waitFor(() => expect(h.logout).toHaveBeenCalledTimes(1), { timeout: 4000 }); });
  });
});

/**
 * Every use of a `logout` in the client, found by parsing, so a comment doesn't
 * count: "asked" when it is handed straight to useSignOut, "direct" otherwise.
 */
function usesOfLogout(): Record<string, string[]> {
  const client = path.resolve(__dirname, "../../client/src");
  const files = (readdirSync(client, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
  expect(files.length).toBeGreaterThan(500);
  const uses: Record<string, string[]> = {};
  for (const f of files) {
    const src = readFileSync(path.join(client, f), "utf8");
    if (!src.includes("useAuth")) continue;
    const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const found = new Set<string>();
    const visit = (n: ts.Node) => {
      if (ts.isIdentifier(n) && n.text === "logout" && !ts.isBindingElement(n.parent)) {
        const p = n.parent;
        found.add(ts.isCallExpression(p) && p.expression.getText(sf) === "useSignOut" && p.arguments[0] === n ? "asked" : "direct");
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    if (found.size > 0) uses[f.split(path.sep).join("/")] = [...found];
  }
  return uses;
}

it("every sign-out button goes through the question", () => {
  expect(usesOfLogout()).toEqual({
    "components/founder/FounderAuthError.tsx": ["direct"], // the way out when a founder's sign-in is broken; a founder's page keeps no saves
    "components/layout-sidebar.tsx": ["asked"],
    "components/mobile/MobileCommandDrawer.tsx": ["asked"],
    "components/sign-out.tsx": ["direct"], // the question itself
    "hooks/use-auth.ts": ["direct"], // where signing out is written
    "pages/auth-page.tsx": ["asked"],
  });
});
