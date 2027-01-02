// @vitest-environment jsdom
/**
 * Leads and tasks are offered to the people on the team now. Someone who was
 * removed keeps their name on what they hold, marked; a refused assignment
 * says why; and removing someone says what they still hold.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/settings/appearance-panel", () => ({ AppearancePanel: () => null }));
vi.mock("@clerk/react", () => ({ useUser: () => ({ isLoaded: true, isSignedIn: true, user: null }), useClerk: () => ({ signOut: async () => undefined }), UserProfile: () => null }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-ann", email: "ann@x.test" }, isLoading: false, isAuthenticated: true, isFounder: false, logout: async () => undefined }) }));

import type { Lead } from "@shared/schema";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PaxRailProvider } from "@/contexts/pax-rail-context";
import { queryClient } from "@/lib/queryClient";
import { LeadDetailContent } from "@/components/lead-detail-content";
import Settings from "@/pages/settings";
import TasksPage from "@/pages/tasks";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => undefined;
Element.prototype.hasPointerCapture ??= () => false;

const person = (id: number, displayName: string, isActive: boolean) => ({ id, userId: `u-${displayName.toLowerCase()}`, displayName, email: null, role: id === 1 ? "owner" : "member", isActive });
const TEAM = [person(1, "Ann", true), person(2, "Ben", true), person(3, "Cora", false), person(4, "Dov", false)];
const task = { id: 9, title: "Call the county", description: null, dueDate: null, priority: "medium", status: "pending", entityType: "none", entityId: null, assignedTo: 3, isRecurring: false, recurrenceRule: null };

let held: { status: number; body: unknown };
let refusal: { status: number; body: unknown };
let root: Root;
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const tid = (id: string) => q(`[data-testid="${id}"]`);
const settle = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(there: () => unknown) {
  for (let i = 0; i < 300 && !there(); i++) await settle(10);
  expect(there(), document.body.textContent?.slice(0, 400)).toBeTruthy();
}
const show = (node: React.ReactNode) => act(async () => root.render(
  <QueryClientProvider client={queryClient}><PaxRailProvider><TooltipProvider>{node}</TooltipProvider></PaxRailProvider></QueryClientProvider>));
/** Opens a list and reads it: each choice, with "(off)" on one that can't be picked. */
async function choices(id: string) {
  await until(() => tid(id));
  await act(async () => { tid(id)!.focus(); tid(id)!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  await until(() => q('[role="option"]'));
  return [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent + (o.hasAttribute("data-disabled") ? " (off)" : ""));
}

beforeEach(() => {
  queryClient.clear();
  toast.mockReset();
  held = { status: 200, body: { openLeads: 2, openTasks: 1 } };
  refusal = { status: 400, body: { error: "BAD_REQUEST", message: "That person isn't on your team now. Choose someone who is.", statusCode: 400 } };
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (init?.method && init.method !== "GET") return json(refusal.body, refusal.status);
    if (url === "/api/team") return json(TEAM);
    if (url === "/api/me/permissions") return json({ role: "owner", userId: "u-ann", permissions: { canAssignLeads: true, canManageTeam: true } });
    if (url === "/api/team/2/open-work") return json(held.body, held.status);
    if (url === "/api/organization") return json({ id: 7, name: "Mesa", subscriptionTier: "scale", subscriptionStatus: "active", settings: {} });
    if (url.startsWith("/api/tasks")) return json([task]);
    if (url.startsWith("/api/usage/status")) return json({ limits: [], tier: "scale" });
    return json({ error: "NOT_FOUND", message: "not faked", statusCode: 404 }, 404);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const lead = (assignedTo: number | null) => ({ id: 5, organizationId: 7, firstName: "Lee", lastName: "Park", type: "seller", status: "new", assignedTo }) as unknown as Lead;

describe("a lead's assignee", () => {
  it("is chosen from the people on the team now", async () => {
    await show(<LeadDetailContent lead={lead(1)} />);
    expect(await choices("select-lead-assignee")).toEqual(["Unassigned", "Ann", "Ben"]);
  });

  it("who was removed stays named, marked, and can't be picked again", async () => {
    await show(<LeadDetailContent lead={lead(3)} />);
    await until(() => tid("select-lead-assignee")?.textContent === "Cora (removed)");
    expect(await choices("select-lead-assignee")).toEqual(["Unassigned", "Ann", "Ben", "Cora (removed) (off)"]);
  });

  it("a refused change says why, in the server's words", async () => {
    await show(<LeadDetailContent lead={lead(1)} />);
    await choices("select-lead-assignee");
    await settle(100);
    toast.mockClear(); // what the faked page could not load is not about the assignment
    const ben = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === "Ben")!;
    await act(async () => { ben.focus(); ben.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await until(() => toast.mock.calls.length);
    await settle();
    const said = toast.mock.calls.map(([t]) => `${t.title} ${t.description}`);
    expect(said.some((t) => t.includes("Lee Park is still assigned to Ann. That person isn't on your team now. Choose someone who is."))).toBe(true);
    // One notice shows at a time, the last one sent. Saving a lead sends one,
    // for every screen that does it, and this card then sends its own.
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const words of said.slice(-2)) expect(words).toContain("That person isn't on your team now. Choose someone who is.");
  });
});

it("a task's assignee is chosen the same way", async () => {
  await show(<TasksPage />);
  await until(() => tid("button-edit-task-9"));
  await act(async () => tid("button-edit-task-9")!.click());
  expect(await choices("select-task-assignee")).toEqual(["Unassigned", "Ann", "Ben", "Cora (removed) (off)"]);
});

describe("removing someone", () => {
  const openWindow = async () => {
    window.history.replaceState(null, "", "/settings#team");
    await show(<Settings />);
    await until(() => tid("button-remove-member-2"));
    await act(async () => tid("button-remove-member-2")!.click());
    await until(() => tid("text-member-open-work") && !tid("text-member-open-work")!.textContent!.startsWith("Counting"));
    return tid("text-member-open-work")!.textContent;
  };

  it("says how many open leads and tasks they still hold", async () => {
    expect(await openWindow()).toBe("They still hold 2 open leads and 1 open task. These stay with them until you move them.");
  });
  it("says when there are none", async () => {
    held.body = { openLeads: 0, openTasks: 0 };
    expect(await openWindow()).toBe("No open leads or tasks are assigned to them.");
  });
  it("says when they couldn't be counted, and can still go ahead", async () => {
    held = { status: 403, body: { error: "FORBIDDEN", message: "x" } };
    expect(await openWindow()).toBe("We couldn't count the leads and tasks they still hold.");
    expect((tid("button-confirm-action") as HTMLButtonElement).disabled).toBe(false);
  });
});
