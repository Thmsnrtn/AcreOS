// @vitest-environment jsdom
/**
 * A founder page that folded a retired route into a `?tab=` must follow the
 * URL for as long as it is mounted, not only on first mount.
 *
 * The 2026-12-06 consolidation (PR #1163) turned /founder/traces into
 * /founder/pax-traces?tab=all and /founder/prompt-history into
 * /founder/prompt-evolutions?tab=history, and pointed the sidebar and
 * FOUNDER_NAV_DEEP_DIVES at those query strings. Both pages first read the tab
 * into an uncontrolled `<Tabs defaultValue>`, so a founder already on the page
 * who clicked the "Agent traces" or "Prompt history" nav entry changed the URL
 * and saw nothing happen (independent audit of #1163, defect 1).
 *
 * POPULATION: every founder page whose tab is addressed by `?tab=` from a nav
 * entry or an in-app link. /founder/dispatches was already URL-driven and is
 * listed so the three stay one rule.
 *
 * Rendered for real: the actual page, a real QueryClient whose every fetch
 * parks forever (the tab bar renders without data), and wouter's memory
 * location, navigated while the page stays mounted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// The shell (Pax rail, nav chrome) is not under test; the tab bar is.
vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import PaxTracesPage from "../../client/src/pages/founder/pax-traces";
import PromptEvolutionsPage from "../../client/src/pages/founder-prompt-evolutions";
import DispatchesPage from "../../client/src/pages/founder/dispatches";

interface Case {
  name: string;
  Page: React.ComponentType;
  path: string;
  defaultTab: string;
  deepTab: string;
}

const CASES: Case[] = [
  { name: "pax-traces", Page: PaxTracesPage, path: "/founder/pax-traces", defaultTab: "pax", deepTab: "all" },
  {
    name: "prompt-evolutions",
    Page: PromptEvolutionsPage,
    path: "/founder/prompt-evolutions",
    defaultTab: "proposed",
    deepTab: "history",
  },
  { name: "dispatches", Page: DispatchesPage, path: "/founder/dispatches", defaultTab: "queue", deepTab: "roster" },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Radix tabs and some page chrome probe these; jsdom lacks them.
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function activeTabs(): string[] {
  return [...container.querySelectorAll('[role="tab"][data-state="active"]')].map(
    (el) => el.getAttribute("data-testid") ?? el.textContent ?? "",
  );
}

function mount(c: Case, initial: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: () => new Promise(() => {}) } },
  });
  const loc = memoryLocation({ path: initial, record: true });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <Router hook={loc.hook} searchHook={loc.searchHook}>
          <c.Page />
        </Router>
      </QueryClientProvider>,
    );
  });
  return loc;
}

describe.each(CASES)("$name: the active tab follows ?tab= while mounted", (c) => {
  it("a deep link opens the named tab", () => {
    mount(c, `${c.path}?tab=${c.deepTab}`);
    const active = activeTabs();
    expect(active, "no active tab rendered — the page did not mount its tab bar").toHaveLength(1);
    expect(active[0]).toContain(c.deepTab);
  });

  it("navigating to ?tab= on the already-mounted page switches the tab", () => {
    const loc = mount(c, c.path);
    expect(activeTabs()[0]).toContain(c.defaultTab);
    act(() => loc.navigate(`${c.path}?tab=${c.deepTab}`));
    expect(
      activeTabs()[0],
      `${c.path}: a nav entry to ?tab=${c.deepTab} changed the URL but not the tab`,
    ).toContain(c.deepTab);
    act(() => loc.navigate(c.path));
    expect(activeTabs()[0]).toContain(c.defaultTab);
  });
});
