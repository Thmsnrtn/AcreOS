// @vitest-environment jsdom
/**
 * A reply whose answer never came said "Couldn't send reply", so the person
 * pressed Send again and the seller got it twice. The real Inbox page over a
 * stand-in server: it says it may have been sent, Send carries the same key
 * for the same words, and only a person's yes sends them twice.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/hooks/usePaxNeedsYou", () => ({ usePaxNeedsYouCount: () => ({ count: 0 }) }));
vi.mock("@/components/provider-readiness-banner", () => ({ ProviderReadinessBanner: () => null, ProviderStatusIndicator: () => null }));
vi.mock("@/components/team-chat-panel", () => ({ TeamChatPanel: () => null }));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import { queryClient } from "@/lib/queryClient";
import InboxPage from "../../client/src/pages/inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Email = { id: number; isRead: boolean; isStarred: boolean; isArchived: boolean } & Record<string, unknown>;
let emails: Email[];
let sent: Array<{ url: string; key: string | null; body: Record<string, unknown> }>;
/** What a send gets back, in order; null = the connection drops. Empty: it is sent. */
let answers: Array<{ status: number; body: unknown } | null>;
const email = (id: number, name: string): Email => ({
  id, leadId: id, senderName: name, senderEmail: `${name.toLowerCase()}@example.test`, subject: `Lot ${id}`, bodyText: "Hi",
  messageId: `in-${id}`, receivedAt: new Date().toISOString(), isRead: true, isStarred: false, isArchived: false,
});
const texts = [21, 22].map((id) => ({ id, leadId: id, channel: "sms", status: "active", lastMessageAt: new Date().toISOString() }));

function answer(method: string, url: string, body: Record<string, unknown>): unknown {
  const { pathname, searchParams: q } = new URL(url, "http://x");
  const one = /^\/api\/inbox\/(\d+)(?:\/(\w+))?$/.exec(pathname);
  if (one) {
    const row = emails.find((e) => e.id === Number(one[1]))!;
    if (one[2] === "read") row.isRead = true;
    if (one[2] === "unread") row.isRead = false;
    if (one[2] === "star") row.isStarred = !row.isStarred;
    return { ...row };
  }
  if (pathname === "/api/inbox/unified") {
    // As the route answers: texts only when no email state is asked for.
    const states = q.has("isRead") || q.has("isStarred") || q.get("isArchived") === "true";
    const list = emails.filter((e) => (["isRead", "isStarred", "isArchived"] as const).every((k) => !q.has(k) || String(e[k]) === q.get(k)));
    return { emails: list.map((e) => ({ ...e })), emailTotal: list.length, smsConversations: q.get("channel") === "sms" || !states ? texts : [] };
  }
  if (pathname === "/api/inbox/unread-count") return { count: emails.filter((e) => !e.isRead).length };
  const lead = /^\/api\/leads\/(\d+)$/.exec(pathname);
  if (lead) return { id: Number(lead[1]), firstName: "Lead", lastName: lead[1], phone: `555-${lead[1]}` };
  if (pathname === "/api/ai/draft-reply") return { draft: `Pax for ${body.messageId}`, attribution: "Drafted by Pax", model: "m" };
  return method === "GET" ? [] : { success: true };
}

let container: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 2)); });
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const must = <T extends HTMLElement = HTMLElement>(id: string) => { const el = byId<T>(id); if (!el) throw new Error(`${id} is not on the screen`); return el; };
const click = async (id: string) => {
  await act(async () => { must(id).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); must(id).click(); });
  await settle();
};
const type = async (id: string, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(must(id), value);
    must(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const box = (id: string) => must<HTMLTextAreaElement>(id).value;
beforeEach(async () => {
  emails = [email(5, "Ann"), email(6, "Bob")];
  sent = [];
  answers = [];
  toast.mockReset();
  queryClient.clear();
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method !== "GET") sent.push({ url, key: new Headers(init?.headers).get("Idempotency-Key"), body });
    const next = url.includes("send-email") || url.endsWith("/sms") ? answers.shift() : undefined;
    if (next === null) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(next?.body ?? answer(method, url, body)), { status: next?.status ?? 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={queryClient}><InboxPage /></QueryClientProvider>));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});
const sends = (url: string) => sent.filter((s) => s.url === url);
const said = () => toast.mock.calls.at(-1)?.[0] as { title: string; description: string };
const MAYBE = { status: 409, body: { error: "CONFLICT", message: "This reply may already have gone out, so it wasn't sent again.", statusCode: 409, details: { reason: "may_have_been_sent" } } };


describe("a reply by email", () => {
  const write = async (text: string) => {
    await click("button-open-email-5");
    await click("button-reply");
    await type("input-reply-text", text);
  };

  it.each([["the connection drops", null], ["the server breaks off", { status: 502, body: {} }]])("when %s: it may have been sent, the words stay, and Send carries the same key", async (_what, lost) => {
    answers = [lost];
    await write("Noon works.");
    await click("button-send-reply");
    expect(said()).toMatchObject({ title: "We didn't hear back", description: "Your reply may have been sent. Your draft is still here. Press Send again to check: it won't go out twice." });
    expect(box("input-reply-text")).toBe("Noon works.");
    await click("button-send-reply");
    const [first, second] = sends("/api/send-email");
    expect(first.key).toMatch(/^[\w-]{8,100}$/);
    expect(second.key).toBe(first.key);
    expect(said().title).toBe("Reply sent");
  });

  it("changed words are a different reply, and so is the next one after a send", async () => {
    answers = [null];
    await write("Noon works.");
    await click("button-send-reply");
    await type("input-reply-text", "One o'clock works.");
    await click("button-send-reply");
    await click("button-reply");
    await type("input-reply-text", "One o'clock works.");
    await click("button-send-reply");
    expect(new Set(sends("/api/send-email").map((s) => s.key)).size).toBe(3);
  });

  it("asks before sending words that may have gone out; no keeps them, yes sends them as a new reply", async () => {
    answers = [MAYBE, MAYBE];
    await write("Noon works.");
    await click("button-send-reply");
    expect(must("confirm-dialog-title").textContent).toBe("Send it again?");
    expect(must("confirm-dialog-description").textContent).toBe("Your reply may already have reached ann@example.test, and we can't tell. If it did, sending again means they get it twice.");
    expect(toast.mock.calls.map(([t]) => t.title), "nobody knows that it failed").not.toContain("Couldn't send reply");
    await click("button-confirm-cancel");
    expect(byId("confirm-dialog-title")).toBeNull();
    expect(box("input-reply-text")).toBe("Noon works.");
    expect(sends("/api/send-email")).toHaveLength(1);

    await click("button-send-reply");
    await click("button-confirm-action");
    const keys = sends("/api/send-email").map((s) => s.key);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(said().title).toBe("Reply sent");
  });

  it("the question stays with the reply it is about", async () => {
    answers = [MAYBE];
    await write("Noon works.");
    await click("button-send-reply");
    expect(byId("confirm-dialog-title")).not.toBeNull();
    await click("button-open-email-6");
    expect(byId("confirm-dialog-title")).toBeNull();
  });

  it("a plain refusal still says why", async () => {
    answers = [{ status: 422, body: { error: "UNPROCESSABLE", message: "Connect your email in Settings to send this.", statusCode: 422 } }];
    await write("Noon works.");
    await click("button-send-reply");
    expect(said()).toMatchObject({ title: "Couldn't send reply", description: "Connect your email in Settings to send this. Your draft is still here." });
  });
});

describe("a text", () => {
  const write = async () => { await click("sms-conversation-row-21"); await type("input-sms-message", "On my way"); await click("button-send-sms"); };

  it("with no answer may have been sent, and Send carries the same key", async () => {
    answers = [null];
    await write();
    expect(said()).toMatchObject({ title: "We didn't hear back", description: "Your text may have been sent. If it isn't in the conversation in a minute, press Send again." });
    await click("button-send-sms");
    const [first, second] = sends("/api/leads/21/sms");
    expect(first.key).toBeTruthy();
    expect(second.key).toBe(first.key);
    expect(box("input-sms-message")).toBe("");
  });

  it("pressed again while the first is still going out says so, without the server's own words", async () => {
    answers = [{ status: 409, body: { error: "IDEMPOTENCY_IN_PROGRESS", message: "A request with this Idempotency-Key is still being processed. Retry in a moment.", statusCode: 409 } }];
    await write();
    expect(said()).toMatchObject({ title: "Still sending" });
    expect(box("input-sms-message")).toBe("On my way");
  });

  it("refused says why, and the words stay", async () => {
    answers = [{ status: 403, body: { error: "FORBIDDEN", message: "This person asked not to be texted.", statusCode: 403 } }];
    await write();
    expect(said()).toMatchObject({ title: "Couldn't send SMS", description: "This person asked not to be texted. Your message is still here." });
    expect(box("input-sms-message")).toBe("On my way");
  });
});
