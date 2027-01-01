// @vitest-environment jsdom
/**
 * The inbox says when its email list is the newest part of the mailbox.
 *
 * `/api/inbox/unified` lists at most the 50 newest matching emails and returns
 * `emailTotal`, the count of every matching email. The page's bucket headers
 * ("Earlier · 12 messages") count the rows it holds, so the list says
 * "Showing the N newest of M emails." whenever the mailbox holds more.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ api: vi.fn(), book: vi.fn(), toast: vi.fn(), client: null as unknown as QueryClient }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => [] }, mutations: { retry: false } } });
  return { queryClient: h.client, apiRequest: h.api, fetchJsonArray: h.book };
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
const listKey = ["/api/inbox/unified", { isArchived: "false", channel: "all" }];
let root: Root; let container: HTMLDivElement;
const response = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
const email = (id: number) => ({ id, leadId: null, senderName: `Sender ${id}`, senderEmail: `s${id}@example.test`, subject: `Subject ${id}`, bodyText: "Body", receivedAt: new Date().toISOString(), isRead: true, isStarred: false });
beforeEach(() => {
  vi.resetAllMocks(); h.client.clear();
  h.client.setQueryData(["/api/inbox/unread-count"], { count: 0 });
  h.book.mockResolvedValue([]);
  h.api.mockImplementation(async () => response({ ok: true }));
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); h.client.clear(); container.remove(); });
async function mount() {
  await act(async () => root.render(<QueryClientProvider client={h.client}><InboxPage /></QueryClientProvider>));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
}
const scope = () => container.querySelector('[data-testid="inbox-email-scope"]');

it("says how many of the mailbox's emails it lists", async () => {
  h.client.setQueryData(listKey, { emails: [email(1), email(2)], emailTotal: 1240, smsConversations: [] });
  await mount();
  expect(scope()?.textContent).toBe("Showing the 2 newest of 1,240 emails.");
});
it("a list that holds every matching email says nothing extra", async () => {
  h.client.setQueryData(listKey, { emails: [email(1), email(2)], emailTotal: 2, smsConversations: [] });
  await mount();
  expect(container.textContent).toContain("Subject 1");
  expect(scope()).toBeNull();
});
