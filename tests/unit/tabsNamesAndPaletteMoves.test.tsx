// @vitest-environment jsdom
/**
 * Three screens, rendered for real with only the network faked.
 *
 *  - Tasks: the Overdue, Today and This week tabs ask the server for exactly
 *    their own tasks, and the count on the page is the count of the list.
 *  - Timelines: "by ..." names the teammate, or is left out. It printed the
 *    account's internal id.
 *  - ⌘K: moving a deal to Accepted or Closed asks for the agreed price, as the
 *    deal page and the board do, and a refusal is read in the server's words.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast: (...a: unknown[]) => toast(...a) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/hooks/usePaxNeedsYou", () => ({ usePaxNeedsYouCount: () => ({ count: 0 }) }));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, isLoading: false, isAuthenticated: true, logout: vi.fn() }) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { PaxRailProvider } from "@/contexts/pax-rail-context";
import { queryClient } from "@/lib/queryClient";
import TasksPage from "../../client/src/pages/tasks";
import { ActivityTimeline } from "../../client/src/components/activity-timeline";
import { ActivityContent } from "../../client/src/components/activity-content";
import { CommandPalette } from "../../client/src/components/command-palette";

const REFUSAL = "Deal #41 can't be closed yet. Still to do: Confirm the wire by phone.";
const task = (id: number, title: string, more: Record<string, unknown> = {}) => ({ id, title, description: null, dueDate: "2026-11-12T00:00:00.000Z", priority: "medium", status: "pending", entityType: "none", entityId: null, assignedTo: null, isRecurring: false, recurrenceRule: null, ...more });
const team = [
  { id: 7, userId: "user_dana", displayName: "Dana Reyes", email: "dana@example.test", role: "member", isActive: true },
  { id: 8, userId: "user_kit", displayName: null, email: "kit@example.test", role: "member", isActive: true },
];
const event = (id: number, userId: string | null) => ({ id, organizationId: 1, entityType: "deal", entityId: 41, eventType: "note_added", description: `Note ${id}`, metadata: null, userId, eventDate: "2026-12-01T15:00:00.000Z", createdAt: "2026-12-01T15:00:00.000Z" });
const deal = { id: 41, organizationId: 1, type: "acquisition", status: "in_escrow", propertyId: 9, offerAmount: "14000.00", acceptedAmount: null, closingDate: null, property: { county: "Llano", state: "TX" } };

const reads: string[] = [];
const writes: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
let answer: { status: number; body: unknown };
const TASK_LISTS: Record<string, unknown[]> = {
  "/api/tasks": [task(1, "Late"), task(2, "Due now"), task(3, "Someday")],
  "/api/tasks?overdue=true": [task(1, "Late")],
  "/api/tasks?due_date=today": [task(2, "Due now")],
  "/api/tasks?due_date=week": [task(2, "Due now"), task(4, "Friday")],
  "/api/tasks/my": [task(5, "Mine"), task(6, "Mine too")],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  reads.length = 0;
  writes.length = 0;
  answer = { status: 200, body: { ...deal, status: "closed" } };
  toast.mockReset();
  queryClient.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") {
      if (/^\/api\/deals\//.test(url)) writes.push({ method, url, body: JSON.parse(String(init?.body ?? "{}")) });
      return json(answer.body, answer.status);
    }
    if (url.startsWith("/api/tasks")) {
      reads.push(url);
      return TASK_LISTS[url] ? json(TASK_LISTS[url]) : json({ message: "Not found" }, 404);
    }
    if (url === "/api/team") return json(team);
    if (url.startsWith("/api/activity-feed")) return json([
      { id: 1, action: "updated", entityType: "deal", entityId: 41, description: "Moved a deal", userId: "user_dana", createdAt: "2026-12-01T15:00:00.000Z" },
      { id: 2, action: "updated", entityType: "deal", entityId: 41, description: "Edited a deal", userId: "user_gone", createdAt: "2026-12-01T15:00:00.000Z" },
    ]);
    if (url.includes("/timeline")) return json([event(1, "user_dana"), event(2, "user_kit"), event(3, "user_gone"), event(4, null)]);
    if (url.startsWith("/api/deals")) return json({ data: [deal], total: 1, page: 1, pageSize: 100, totalPages: 1 });
    if (url.startsWith("/api/usage/status")) return json({ limits: [], tier: "pro" });
    return json({ message: "Not served here" }, 404);
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 2)); });
const mount = async (node: React.ReactNode, path = "/tasks") => {
  // wouter's own memory router: `searchPath` is what useSearch() reads.
  const [pathname, searchPath = ""] = path.split("?");
  const { hook, searchHook } = memoryLocation({ path: pathname, searchPath });
  await act(async () => root.render(
    <Router hook={hook} searchHook={searchHook}><QueryClientProvider client={queryClient}><PaxRailProvider><TooltipProvider>{node}</TooltipProvider></PaxRailProvider></QueryClientProvider></Router>,
  ));
  await settle();
};
const find = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const must = <T extends HTMLElement>(id: string): T => {
  const el = find<T>(id);
  if (!el) throw new Error(`${id} is not on the screen`);
  return el;
};
const click = async (id: string) => { await act(async () => must(id).click()); await settle(); };
const press = async (id: string) => { // Radix tabs answer mousedown, not click.
  await act(async () => { must(id).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
};
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};

describe("the Tasks tabs", () => {
  const shown = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="task-row-"]')].map((r) => Number(r.dataset.testid!.slice("task-row-".length)));

  it.each([
    ["overdue", "/api/tasks?overdue=true", [1], "1 task"],
    ["today", "/api/tasks?due_date=today", [2], "1 task"],
    ["week", "/api/tasks?due_date=week", [2, 4], "2 tasks"],
  ])("%s shows its own tasks and their count", async (tab, url, ids, count) => {
    await mount(<TasksPage />);
    expect(shown()).toEqual([1, 2, 3]);
    expect(must("text-task-count").textContent).toBe("3 tasks");
    await press(`tab-${tab}-tasks`);
    expect(reads.at(-1)).toBe(url);
    expect(shown()).toEqual(ids);
    expect(must("text-task-count").textContent).toBe(count);
  });

  it("My tasks still lists the person's own", async () => {
    await mount(<TasksPage />);
    await press("tab-my-tasks");
    expect(shown()).toEqual([5, 6]);
  });

  it("a link to the overdue list opens on it", async () => {
    await mount(<TasksPage />, "/tasks?overdue=true");
    expect(shown()).toEqual([1]);
    expect(reads).not.toContain("/api/tasks");
  });
});

describe("who did it", () => {
  it("a deal's timeline names the teammate, and leaves out one who is gone", async () => {
    await mount(<ActivityTimeline entityType="deal" entityId={41} endpointOverride="/api/deals/41/timeline" />);
    expect(container.textContent).toContain("Note 3");
    expect(must("timeline-event-by-1").textContent).toBe("Dana Reyes");
    expect(must("timeline-event-by-2").textContent).toBe("kit@example.test");
    expect(find("timeline-event-by-3")).toBeNull();
    expect(container.textContent).not.toMatch(/user_/);
  });

  it("the activity feed does too", async () => {
    await mount(<ActivityContent />);
    expect(container.textContent).toContain("Edited a deal");
    expect([...container.querySelectorAll("span")].map((e) => e.textContent).filter((t) => t?.startsWith("by "))).toEqual(["by Dana Reyes"]);
    expect(container.textContent).not.toMatch(/user_/);
  });
});

describe("moving a deal from ⌘K", () => {
  const choose = async (stage: string) => {
    await mount(<CommandPalette />, "/today");
    await act(async () => { window.dispatchEvent(new CustomEvent("acreos:open-command-palette")); });
    await settle();
    await type(document.querySelector<HTMLInputElement>("[cmdk-input]")!, "llano");
    await click("command-deal-41");
    await click(`command-deal-stage-${stage}`);
  };

  it("to Closed asks for the agreed price first, then sends both together", async () => {
    await choose("closed");
    expect(writes).toEqual([]);
    const price = must<HTMLInputElement>("input-stage-price-41");
    expect(price.value).toBe("14000");
    await type(price, "14,250.75");
    await click("button-confirm-stage-details");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "PUT", url: "/api/deals/41", body: { status: "closed", acceptedAmount: "14250.75" } });
    expect(writes[0].body.closingDate).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(find("dialog-stage-details")).toBeNull();
    expect(toast.mock.lastCall?.[0].description).toBe("Stage changed to Closed");
  });

  it("shows the server's own words when it refuses, and keeps what was typed", async () => {
    answer = { status: 400, body: { error: "BAD_REQUEST", message: REFUSAL, statusCode: 400 } };
    await choose("closed");
    await type(must<HTMLInputElement>("input-stage-price-41"), "14250");
    await click("button-confirm-stage-details");
    expect(writes).toHaveLength(1);
    // One toast is shown at a time (TOAST_LIMIT), so the last one is what is read.
    expect(toast.mock.lastCall?.[0].description).toBe(REFUSAL);
    expect(must<HTMLInputElement>("input-stage-price-41").value).toBe("14250");
  });

  it("in the founder console opens the deal, where the price is asked, and sends nothing", async () => {
    // Which console this is, is fixed when the code is built, so the palette is
    // loaded again as the founder build has it.
    vi.stubEnv("VITE_ACREOS_BUILD", "founder");
    vi.resetModules();
    try {
      const { CommandPalette: FounderPalette } = await import("../../client/src/components/command-palette");
      const { PaxRailProvider: Rail } = await import("@/contexts/pax-rail-context");
      const { TooltipProvider: Tips } = await import("@/components/ui/tooltip");
      const { hook, history } = memoryLocation({ path: "/founder", record: true });
      await act(async () => root.render(
        <Router hook={hook}><QueryClientProvider client={queryClient}><Rail><Tips><FounderPalette /></Tips></Rail></QueryClientProvider></Router>,
      ));
      await act(async () => { window.dispatchEvent(new CustomEvent("acreos:open-command-palette")); });
      await settle();
      await type(document.querySelector<HTMLInputElement>("[cmdk-input]")!, "llano");
      await click("command-deal-41");
      await click("command-deal-stage-closed");
      expect(history.at(-1)).toBe("/deals/41");
      expect(find("dialog-stage-details")).toBeNull();
      expect(writes).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("a stage with no price to settle moves at once", async () => {
    await choose("negotiating");
    expect(find("dialog-stage-details")).toBeNull();
    expect(writes.map((w) => w.body)).toEqual([{ status: "negotiating" }]);
  });
});

describe("asking Pax from ⌘K", () => {
  it("a refused question shows the reason, without its code", async () => {
    answer = { status: 400, body: { error: "BAD_REQUEST", message: "Ask something shorter.", statusCode: 400 } };
    await mount(<CommandPalette />, "/today");
    await act(async () => { window.dispatchEvent(new CustomEvent("acreos:open-command-palette")); });
    await settle();
    await type(document.querySelector<HTMLInputElement>("[cmdk-input]")!, "is this right?");
    await click("command-palette-ask-pax");
    await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toBe("Ask something shorter."));
  });
});
