// @vitest-environment jsdom
/**
 * Two things a limited member's rule changes on screen. When an @mention was
 * not sent to someone, the author is told who; when it reached everyone,
 * nothing is said. And "Past briefs" is not offered to someone it is not open
 * to, rather than opening onto an error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "me" }, isLoading: false, isAuthenticated: true }) }));
vi.mock("@/hooks/use-realtime", () => ({ useRealtime: () => ({ on: () => () => {}, connected: false, subscribe: () => {}, send: () => {} }) }));

import { TeamChatPanel } from "../../client/src/components/team-chat-panel";
import { MorningBrief } from "../../client/src/components/today/MorningBrief";
import { mentionNotice } from "../../client/src/lib/mention-notice";

let container: HTMLDivElement;
let root: Root;
const render = async (node: React.ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  await act(async () => root.render(React.createElement(QueryClientProvider, { client }, node)));
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
};

beforeEach(() => {
  toast.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the author of an @mention", () => {
  const send = async (notNotified: string[]) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body =
        init?.method === "POST" ? { id: 9, conversationId: 1, senderId: "me", body: "@ana hi", createdAt: "2026-12-21T00:00:00Z", notNotified }
        : url.startsWith("/api/team-messaging/channels") ? [{ id: 1, name: "general", isDirect: false, participantIds: ["me"], lastMessageAt: null, status: "active" }]
        : url.includes("/messages") ? { messages: [], hasMore: false }
        : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    await render(React.createElement(TeamChatPanel));
    const input = container.querySelector<HTMLInputElement>("form input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "@ana hi");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.textContent).toContain("@ana hi");
  };

  it("is told who was not notified", async () => {
    await send(["Ana"]);
    expect(toast).toHaveBeenCalledWith({ title: "Ana was not notified", description: "They are not in this conversation. Your message was sent to everyone who is." });
  });

  it("hears nothing when it reached everyone named", async () => {
    await send([]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("the words, for one person, for two, and on a record", () => {
    expect(mentionNotice(["Ana", "Ben"], "conversation")?.title).toBe("Ana and Ben were not notified");
    expect(mentionNotice(["Ana"], "record")?.description).toBe("They do not have access to this record. Your comment was posted.");
    expect(mentionNotice(undefined, "record")).toBeNull();
  });
});

describe("Past briefs", () => {
  const card = { id: null, date: "2026-12-21", headline: "A quiet day", sections: { changed: [], needsYou: [], prepared: [] }, dismissed: false };
  it.each([[true, true], [undefined, true], [false, false]])("archive %s: offered %s", async (archive, offered) => {
    await render(React.createElement(MorningBrief, { card: { ...card, archive } } as never));
    expect(container.textContent).toContain("A quiet day");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="button-morning-brief-toggle"]')!.click());
    expect(container.querySelector('[data-testid="button-past-briefs"]') !== null).toBe(offered);
  });
});
