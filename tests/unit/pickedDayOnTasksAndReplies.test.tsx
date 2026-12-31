// @vitest-environment jsdom
/**
 * Two things a customer does every day, through the rendered pages, in a US
 * time zone.
 *
 *  - Tasks: a due date was printed in local time, so a task due Nov 12 read
 *    Nov 11, and opening and saving it moved it back a day each time.
 *  - Inbox: a reply never said which lead it was for, so the lead's answer went
 *    nowhere, and a refused send said only "try again".
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_TZ = vi.hoisted(() => {
  const original = process.env.TZ;
  process.env.TZ = "America/Chicago";
  return original;
});
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const toast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast: (...a: unknown[]) => toast(...a) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/hooks/usePaxNeedsYou", () => ({ usePaxNeedsYouCount: () => ({ count: 0 }) }));
vi.mock("@/components/provider-readiness-banner", () => ({ ProviderReadinessBanner: () => null, ProviderStatusIndicator: () => null }));
vi.mock("@/components/team-chat-panel", () => ({ TeamChatPanel: () => null }));
vi.mock("@/components/native-mail-panel", () => ({ NativeMailPanel: () => null }));

vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, isLoading: false, isAuthenticated: true, logout: vi.fn() }) }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { PaxRailProvider } from "@/contexts/pax-rail-context";
import { queryClient } from "@/lib/queryClient";
import TasksPage from "../../client/src/pages/tasks";
import InboxPage from "../../client/src/pages/inbox";

const writes: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: { success: true } };
const task = { id: 3, title: "Call the county", description: null, dueDate: "2026-11-12T00:00:00.000Z", priority: "medium", status: "pending", entityType: "none", entityId: null, assignedTo: null, isRecurring: false, recurrenceRule: null };
const email = { id: 5, leadId: 9001, senderName: "Sam Seller", senderEmail: "seller@example.test", subject: "Closing", bodyText: "What time?", receivedAt: "2026-11-02T15:00:00.000Z", isRead: true, isStarred: false, isArchived: false, messageId: "in-1", channel: "email" };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  writes.length = 0;
  answer = { status: 200, body: { success: true } };
  toast.mockReset();
  queryClient.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/api/ai/draft-reply")) return json({ draft: "", attribution: "Drafted by Pax", model: "m" });
    if (method !== "GET") {
      writes.push({ method, url, body: JSON.parse(String(init?.body ?? "{}")) });
      return json(answer.body, answer.status);
    }
    if (url.includes("/api/usage/status")) return json({ limits: [], tier: "pro" });
    if (url.includes("/api/tasks")) return json([task]);
    if (url.includes("/api/inbox/unified")) return json({ emails: [email], smsConversations: [] });
    if (url.includes("/api/inbox/unread-count")) return json({ count: 0 });
    if (url.includes("/api/leads/9001")) return json({ id: 9001, firstName: "Sam", lastName: "Seller", email: "seller@example.test" });
    return json([]);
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
const mount = async (node: React.ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><PaxRailProvider><TooltipProvider>{node}</TooltipProvider></PaxRailProvider></QueryClientProvider>));
  await settle();
};
const must = <T extends HTMLElement>(id: string): T => {
  const el = document.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`${id} is not on the screen`);
  return el;
};
const click = async (id: string) => { await act(async () => must(id).click()); await settle(); };

describe("a task's due date", () => {
  it("reads as the day picked, is offered as that day, and saving it again does not move it", async () => {
    expect(new Date(task.dueDate).getDate()).toBe(11); // VACUITY: west of UTC, the defect's precondition
    await mount(<TasksPage />);
    expect(must("task-row-3").textContent).toContain("Nov 12, 2026");
    await click("button-edit-task-3");
    expect(must<HTMLInputElement>("input-task-due-date").value).toBe("2026-11-12");
    await click("button-submit-task");
    expect(writes).toHaveLength(1);
    expect(new Date(String(writes[0].body.dueDate)).toISOString()).toBe("2026-11-12T00:00:00.000Z");
  });
});

describe("editing a task", () => {
  const status = () => must("select-task-status");
  const choose = async (label: string) => {
    await click("select-task-status");
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual(["Pending", "In progress", "Completed", "Cancelled"]);
    const option = options.find((o) => o.textContent === label)!;
    await act(async () => { option.click(); });
    await settle();
  };
  const was = { ...task };
  afterEach(() => { Object.assign(task, was); });

  it("a task with no due date can be saved, with no date", async () => {
    Object.assign(task, { dueDate: null });
    await mount(<TasksPage />);
    await click("button-edit-task-3");
    expect(must<HTMLInputElement>("input-task-due-date").value).toBe("");
    await click("button-submit-task");
    expect(writes).toMatchObject([{ method: "PUT", url: "/api/tasks/3", body: { title: "Call the county" } }]);
    expect(writes[0].body.dueDate || null).toBeNull();
  });

  it("typing does not rebuild the form under the person typing", async () => {
    await mount(<TasksPage />);
    await click("button-edit-task-3");
    const title = must<HTMLInputElement>("input-task-title");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title, "Call the clerk");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect(must("input-task-title")).toBe(title);
  });

  it("a completed task can be reopened, and one started can say so", async () => {
    Object.assign(task, { status: "completed" });
    await mount(<TasksPage />);
    await click("button-edit-task-3");
    expect(status().textContent).toBe("Completed");
    expect(document.querySelector(`label[for="${status().id}"]`)?.textContent).toBe("Status");
    await choose("In progress");
    await click("button-submit-task");
    expect(writes).toMatchObject([{ method: "PUT", url: "/api/tasks/3", body: { status: "in_progress" } }]);
  });
});

describe("a reply from the Inbox", () => {
  const reply = async () => {
    await mount(<InboxPage />);
    await click("button-open-email-5");
    await click("button-reply");
    await act(async () => {
      const box = must<HTMLTextAreaElement>("input-reply-text");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Noon.");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("button-send-reply");
  };

  it("says which lead it is for", async () => {
    await reply();
    expect(writes).toMatchObject([{ method: "POST", url: "/api/send-email", body: { to: "seller@example.test", leadId: 9001, text: "Noon." } }]);
  });

  it("shows the server's reason when the send is refused, and keeps the draft", async () => {
    answer = { status: 422, body: { error: "UNPROCESSABLE", message: "Connect your email in Settings to send this.", statusCode: 422 } };
    await reply();
    // The page's own toast follows the app-wide one, and one toast shows at a time.
    expect(toast.mock.lastCall?.[0].description).toContain("Connect your email in Settings to send this.");
    expect(must<HTMLTextAreaElement>("input-reply-text").value).toBe("Noon.");
  });
});
