// @vitest-environment jsdom
/**
 * Help → Support shows the customer's tickets.
 *
 * Pax files a ticket and says "you can follow it under Help → Support"; the
 * page read `/api/support/cases` only, a different table, so it said there was
 * nothing. This renders the real SupportContent over a stand-in fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/hooks/use-toast", () => ({ toast, useToast: () => ({ toast }) }));

import { SupportContent } from "../../client/src/components/support-content";
import { queryClient } from "../../client/src/lib/queryClient";

const ticket = { id: 12, subject: "I need a person", description: "My map is blank.", category: "general", priority: "normal", status: "open", inSupportQueue: true, createdAt: "2026-12-20T15:00:00.000Z", updatedAt: null, resolvedAt: null };
const message = (id: number, role: "user" | "agent", content: string, agentName: string | null = null, asks: number[] = []) => ({
  id, role, content, agentName, createdAt: "2026-12-20T16:00:00.000Z", actionsPerformed: asks.map((pendingActionId) => ({ result: { pendingApproval: true, pendingActionId } })),
});

let container: HTMLDivElement;
let root: Root;
const realFetch = globalThis.fetch;
const posts: Array<{ url: string; body: unknown }> = [];
let routes: Record<string, () => { status?: number; body: unknown }>;

const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}
async function click(id: string) {
  act(() => q(id)!.click());
  await settle();
}
function type(el: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render() {
  await act(async () => { root.render(<QueryClientProvider client={queryClient}><SupportContent /></QueryClientProvider>); });
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = () => undefined;
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  toast.mockClear();
  posts.length = 0;
  routes = {
    "/api/support/cases": () => ({ body: [] }),
    "/api/feature-requests": () => ({ body: [] }),
    "/api/support/tickets": () => ({ body: [ticket] }),
    "/api/support/tickets/12": () => ({ body: { ticket, messages: [message(1, "user", ticket.description), message(2, "agent", "The **layer** was off.", "Pax"), message(3, "agent", "I turned it on.", "RangeMeridian team")] } }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
    }
    const hit = routes[url]?.() ?? { status: 404, body: { message: `no route ${url}` } };
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

describe("the customer's tickets in Help → Support", () => {
  it("lists a ticket Pax filed, with its number and where it stands, beside an empty cases list", async () => {
    await render();
    expect(q("button-ticket-12")?.textContent).toContain("I need a person");
    expect(q("button-ticket-12")?.textContent).toContain("Ticket #12");
    expect(q("status-ticket-12")?.textContent).toBe("In the support queue");
    expect(q("empty-support-cases")).not.toBeNull();
  });

  it("opens the whole conversation and says who replied", async () => {
    await render();
    await click("button-ticket-12");
    const items = Array.from(container.querySelectorAll('ul[aria-label="Conversation on ticket #12"] > li')).map((li) => li.textContent);
    expect(items).toHaveLength(3); // the opening message is not repeated
    expect(items[0]).toMatch(/^You.*My map is blank\./);
    expect(items[1]).toMatch(/^Pax.*The layer was off\./);
    expect(items[2]).toMatch(/^RangeMeridian team.*I turned it on\./);
  });

  it("shows what was reported when the thread has no opening message", async () => {
    routes["/api/support/tickets/12"] = () => ({ body: { ticket, messages: [] } });
    await render();
    await click("button-ticket-12");
    expect(container.querySelector('ul[aria-label="Conversation on ticket #12"]')?.textContent).toContain("My map is blank.");
  });

  it("points to Today when Pax is waiting for an approval", async () => {
    routes["/api/support/tickets/12"] = () => ({ body: { ticket, messages: [message(4, "agent", "I need your OK.", "Pax", [77])] } });
    await render();
    await click("button-ticket-12");
    expect(q("ticket-message-4")?.querySelector('a[href="/today"]')).not.toBeNull();
  });

  it("posts a reply to the ticket, clears the box, and says it is queued when Pax does not answer", async () => {
    routes["/api/support/tickets/12/messages"] = () => ({ body: { response: null, inSupportQueue: true } });
    await render();
    await click("button-ticket-12");
    const box = q("input-ticket-reply-12") as HTMLTextAreaElement;
    expect(container.querySelector(`label[for="${box.id}"]`)?.textContent).toBe("Your reply");
    type(box, "Still blank.");
    await click("button-ticket-reply-12");
    expect(posts).toEqual([{ url: "/api/support/tickets/12/messages", body: { message: "Still blank." } }]);
    expect(box.value).toBe("");
    expect(toast.mock.calls[0][0].description).toContain("support queue");
  });

  it("keeps the draft when the reply does not send", async () => {
    routes["/api/support/tickets/12/messages"] = () => ({ status: 500, body: { error: "INTERNAL", message: "It broke" } });
    await render();
    await click("button-ticket-12");
    type(q("input-ticket-reply-12") as HTMLTextAreaElement, "Still blank.");
    await click("button-ticket-reply-12");
    expect((q("input-ticket-reply-12") as HTMLTextAreaElement).value).toBe("Still blank.");
    expect(toast.mock.calls[0][0]).toMatchObject({ variant: "destructive" });
  });

  it("a resolved ticket can be reopened by replying", async () => {
    const done = { ...ticket, status: "resolved", inSupportQueue: false };
    routes["/api/support/tickets"] = () => ({ body: [done] });
    routes["/api/support/tickets/12"] = () => ({ body: { ticket: done, messages: [] } });
    await render();
    expect(q("status-ticket-12")?.textContent).toBe("Resolved");
    await click("button-ticket-12");
    expect(container.querySelector('label[for="ticket-reply-12"]')?.textContent).toBe("Reply to reopen this ticket");
  });

  it("a failed load is an error, not an empty page; no tickets shows no empty card", async () => {
    routes["/api/support/tickets"] = () => ({ status: 500, body: { error: "INTERNAL", message: "It broke" } });
    await render();
    expect(q("error-support-tickets")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    queryClient.clear();
    routes["/api/support/tickets"] = () => ({ body: [] });
    await render();
    expect(q("card-support-tickets")).toBeNull();
  });

  it("a reply typed in one case is not in the next, and a rating isn't either", async () => {
    const supportCase = (id: number) => ({ id, subject: `Case ${id}`, status: "open", createdAt: "2026-12-20T15:00:00.000Z", rating: null });
    routes["/api/support/cases"] = () => ({ body: [supportCase(1), supportCase(2)] });
    for (const id of [1, 2]) routes[`/api/support/cases/${id}`] = () => ({ body: { case: supportCase(id), messages: [] } });
    routes["/api/support/cases/2/messages"] = () => ({ body: {} });
    await render();
    const box = () => q("input-reply-message") as HTMLTextAreaElement;
    await click("button-case-1");
    type(box(), "About case 1");
    await click("button-case-2");
    expect(box().value).toBe("");
    type(box(), "About case 2");
    await click("button-send-message");
    expect(posts).toEqual([{ url: "/api/support/cases/2/messages", body: { message: "About case 2" } }]);
    expect(box().value).toBe("");
    await click("button-case-1");
    expect(box().value).toBe("About case 1");
  });
});
