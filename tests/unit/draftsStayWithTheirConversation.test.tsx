// @vitest-environment jsdom
/**
 * A reply typed for one person stayed in the box when another conversation was
 * opened, and Send mailed it to that other person. The real Inbox page over a
 * stand-in server: each conversation has its own unsent text, an answer that
 * arrives late lands where it was asked for, and an open email's buttons say
 * what is true of it now.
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
let sent: Array<{ url: string; body: Record<string, unknown> }>;
/** Requests that wait until the test answers them, by what they are for. */
let held: Record<string, (body: unknown) => void>;
let hold: (key: string) => boolean;
let refuse: (url: string) => boolean;
const email = (id: number, name: string): Email => ({
  id, leadId: id, senderName: name, senderEmail: `${name.toLowerCase()}@example.test`, subject: `Lot ${id}`, bodyText: "Hi",
  messageId: `in-${id}`, receivedAt: new Date().toISOString(), isRead: true, isStarred: false, isArchived: false,
});
const texts = [21, 22].map((id) => ({ id, leadId: id, channel: "sms", status: "active", lastMessageAt: new Date().toISOString() }));
const mail = (id: string) => ({ id, threadId: `t-${id}`, from: `${id}@example.test`, fromName: id, subject: `From ${id}`, snippet: "", date: new Date().toISOString() });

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
  if (pathname === "/api/mailbox") return { mailboxes: [{ id: 1, provider: "gmail", emailAddress: "me@example.test", mine: true, settings: {} }] };
  if (pathname === "/api/mailbox/1/messages") return { messages: [mail("ann"), mail("bob")] };
  if (pathname.startsWith("/api/mailbox/1/messages/")) return { message: { ...mail(pathname.split("/").pop()!), bodyText: "Hi", internetMessageId: "x" } };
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
const release = async (key: string, body: unknown) => {
  expect(held[key], `${key} was asked for`).toBeDefined();
  await act(async () => held[key](body));
  await settle();
};

beforeEach(async () => {
  emails = [email(5, "Ann"), email(6, "Bob")];
  sent = [];
  held = {};
  hold = () => false;
  refuse = () => false;
  toast.mockReset();
  queryClient.clear();
  Element.prototype.scrollIntoView ??= () => undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method !== "GET") sent.push({ url, body });
    if (method === "GET" && refuse(url)) return new Response(JSON.stringify({ message: "It broke" }), { status: 500, headers: { "Content-Type": "application/json" } });
    const key = `${url}|${body.messageId ?? body.to ?? ""}`;
    const reply = hold(key) ? await new Promise((resolve) => { held[key] = resolve; }) : answer(method, url, body);
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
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
const sends = (url: string) => sent.filter((s) => s.url === url).map((s) => s.body);

describe("an unsent email reply", () => {
  it("is not in the next person's box, is not sent to them, and is still there for the first", async () => {
    await click("button-open-email-5");
    await click("button-reply");
    await type("input-reply-text", "We can offer $12,000 for your lot");
    await click("button-open-email-6");
    expect(byId("input-reply-text"), "no reply is open for Bob").toBeNull();
    await click("button-reply");
    expect(box("input-reply-text")).toBe("Pax for 6");
    await type("input-reply-text", "Thanks Bob");
    await click("button-send-reply");
    expect(sends("/api/send-email")).toMatchObject([{ to: "bob@example.test", text: "Thanks Bob", leadId: 6, inReplyToMessageId: "in-6" }]);

    await click("button-open-email-5");
    expect(box("input-reply-text")).toBe("We can offer $12,000 for your lot");
    await click("button-send-reply");
    expect(sends("/api/send-email")[1]).toMatchObject({ to: "ann@example.test", text: "We can offer $12,000 for your lot" });
  });

  it("goes back to the list and into another message on a phone the same way", async () => {
    await click("button-open-email-5");
    await click("button-reply");
    await type("input-reply-text", "For Ann");
    await click("button-back-to-list");
    await click("button-open-email-6");
    expect(byId("input-reply-text")).toBeNull();
    await click("button-back-to-list");
    await click("button-open-email-5");
    expect(box("input-reply-text")).toBe("For Ann");
  });

  it("a Pax draft still being written lands with the message it was asked for", async () => {
    hold = (key) => key === "/api/ai/draft-reply|5";
    await click("button-open-email-5");
    await click("button-reply");
    await click("button-open-email-6");
    await click("button-reply");
    await type("input-reply-text", "Mine for Bob");
    await release("/api/ai/draft-reply|5", { draft: "Dear Ann, $12,000", attribution: "Drafted by Pax", model: "m" });
    expect(box("input-reply-text")).toBe("Mine for Bob");
    await click("button-open-email-5");
    expect(box("input-reply-text")).toBe("Dear Ann, $12,000");
    expect(sends("/api/ai/draft-reply").filter((b) => b.messageId === 5), "asked for once").toHaveLength(1);
  });

  it("words typed while Pax was writing are kept", async () => {
    hold = (key) => key === "/api/ai/draft-reply|5";
    await click("button-open-email-5");
    await click("button-reply");
    await type("input-reply-text", "My own words");
    await release("/api/ai/draft-reply|5", { draft: "Pax's words", attribution: "Drafted by Pax", model: "m" });
    expect(box("input-reply-text")).toBe("My own words");
  });

  it("a send that finishes after another message is opened clears only its own, and cannot be sent twice meanwhile", async () => {
    hold = (key) => key === "/api/send-email|ann@example.test";
    await click("button-open-email-5");
    await click("button-reply");
    await type("input-reply-text", "For Ann");
    await click("button-send-reply");
    await click("button-open-email-6");
    await click("button-reply");
    await type("input-reply-text", "For Bob");
    await click("button-open-email-5");
    expect(must<HTMLButtonElement>("button-send-reply").disabled, "still on its way").toBe(true);
    await click("button-open-email-6");
    await release("/api/send-email|ann@example.test", { success: true });
    expect(box("input-reply-text")).toBe("For Bob");
    await click("button-open-email-5");
    expect(byId("input-reply-text")).toBeNull();
    expect(sends("/api/send-email")).toHaveLength(1);
  });
});

it("an unsent text message stays with its conversation", async () => {
  await click("sms-conversation-row-21");
  await type("input-sms-message", "For 21");
  await click("sms-conversation-row-22");
  expect(box("input-sms-message")).toBe("");
  await type("input-sms-message", "For 22");
  await click("button-send-sms");
  expect(sends("/api/leads/22/sms")).toEqual([{ message: "For 22" }]);
  expect(sends("/api/leads/21/sms")).toEqual([]);
  await click("sms-conversation-row-21");
  expect(box("input-sms-message")).toBe("For 21");
});

it("the Mail tab's unsent reply stays with its message", async () => {
  await click("tab-channel-mail");
  await settle(); // the mailbox, then its messages
  const open = (from: string) => click(`native-mail-row-${from}`);
  await open("ann");
  await click("button-mail-reply");
  await type("input-mail-reply", "For Ann");
  await open("bob");
  expect(byId("input-mail-reply")).toBeNull();
  await click("button-mail-reply");
  await type("input-mail-reply", "For Bob");
  await click("button-mail-send-reply");
  expect(sends("/api/mailbox/1/send")).toMatchObject([{ to: "bob@example.test", body: "<p>For Bob</p>" }]);
  await open("ann");
  expect(box("input-mail-reply")).toBe("For Ann");
});

describe("an open email's buttons", () => {
  it("say it is read once it is, even after it leaves the Unread tab, and can mark it unread", async () => {
    emails[0].isRead = false;
    await act(async () => { await queryClient.invalidateQueries(); });
    await click("tab-status-unread");
    await click("button-open-email-5");
    expect(byId("button-open-email-5"), "it has left the Unread list").toBeNull();
    expect(must("button-toggle-read").textContent).toBe("Mark unread");
    await click("button-toggle-read");
    expect(emails[0].isRead).toBe(false);
    expect(must("button-toggle-read").textContent).toBe("Mark read");
  });

  it("stay usable, and say so, when the email can't be read again", async () => {
    refuse = (url) => url === "/api/inbox/5";
    await click("button-open-email-5");
    await vi.waitFor(() => expect(byId("open-email-error")?.textContent).toContain("may be out of date"), { timeout: 15_000 });
    expect(document.body.textContent).toContain("Lot 5");
    refuse = () => false;
    await click("button-open-email-6");
    expect(byId("open-email-error")).toBeNull();
  });

  it("show the star as it is", async () => {
    await click("button-open-email-5");
    expect(must("button-star-message").textContent).toBe("Star");
    await click("button-star-message");
    expect(emails[0].isStarred).toBe(true);
    expect(must("button-star-message").textContent).toBe("Unstar");
  });
});

it("Unread with nothing unread says so when there are texts, and offers the way back", async () => {
  await click("tab-status-unread");
  expect(byId("sms-conversation-row-21")).toBeNull();
  expect(document.body.textContent).toContain("No unread emails");
  expect(document.body.textContent).toContain("Texts are listed under All.");
  await click("inbox-empty-view-all");
  expect(byId("sms-conversation-row-21")).not.toBeNull();
});
