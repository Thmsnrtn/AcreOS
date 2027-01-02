// @vitest-environment jsdom
/**
 * The archive dialog promised an email could be brought back, and nothing could
 * bring it back. The real Inbox page: an archived email offers Restore (in the
 * list and when open), the request goes to the restore route, and the dialog
 * names that button. The route itself is
 * driven in `inboxStarredReadsTheWholeMailbox.realdb.test.ts`.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn(), client: null as unknown as QueryClient }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => [] }, mutations: { retry: false } } });
  return { queryClient: h.client, apiRequest: h.api, fetchJsonArray: async () => [] };
});
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageName: () => "" }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/hooks/usePaxNeedsYou", () => ({ usePaxNeedsYouCount: () => ({ count: 0 }) }));
vi.mock("@/components/provider-readiness-banner", () => ({ ProviderReadinessBanner: () => null, ProviderStatusIndicator: () => null }));
vi.mock("@/components/team-chat-panel", () => ({ TeamChatPanel: () => null }));
vi.mock("@/components/native-mail-panel", () => ({ NativeMailPanel: () => null }));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
import InboxPage from "../../client/src/pages/inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const email = (id: number, isArchived: boolean) => ({ id, leadId: null, senderName: "Sam Seller", senderEmail: "sam@example.test", subject: `Lot ${id}`, bodyText: "Hi", receivedAt: new Date().toISOString(), isRead: true, isArchived, isStarred: false });
let root: Root;
let container: HTMLDivElement;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => {
  const el = byId(id);
  expect(el, id).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    el!.click();
  });
  await settle();
};

beforeEach(async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  h.api.mockReset().mockImplementation(async () => new Response("{}"));
  h.toast.mockReset();
  h.client.clear();
  h.client.setQueryData(["/api/inbox/unified", { isArchived: "false", channel: "all" }], { emails: [email(5, false)], smsConversations: [] });
  h.client.setQueryData(["/api/inbox/unified", { isArchived: "true", channel: "all" }], { emails: [email(6, true)], smsConversations: [] });
  h.client.setQueryData(["/api/inbox/unread-count"], { count: 0 });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={h.client}><InboxPage /></QueryClientProvider>));
  await settle();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("an archived email is restored from the list row", async () => {
  await click("tab-status-archived");
  expect(byId("button-quick-archive-email-6")).toBeNull();
  await click("button-quick-restore-email-6");
  expect(h.api).toHaveBeenCalledWith("POST", "/api/inbox/6/unarchive");
  expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Message restored" }));
});

it("an opened archived email offers Restore in place of Archive", async () => {
  await click("tab-status-archived");
  await click("button-open-email-6");
  expect(byId("button-archive-message")).toBeNull();
  await click("button-restore-message");
  expect(h.api).toHaveBeenCalledWith("POST", "/api/inbox/6/unarchive");
});

it("the archive dialog names the button that brings the email back", async () => {
  await click("button-open-email-5");
  expect(byId("button-restore-message")).toBeNull();
  await click("button-archive-message");
  const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!.textContent;
  expect(dialog).toContain("The email moves to your Archived tab. To bring it back, open it there and choose Restore.");
  expect(dialog).not.toMatch(/unstar|repl(y|ies)/i);
});
