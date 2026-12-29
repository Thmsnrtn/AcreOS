// @vitest-environment jsdom
/**
 * A buyer's reply logged by mistake can be put right on the blast page. The
 * buttons used to vanish once a reply was logged, so a wrong tap was permanent.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const T = vi.hoisted(() => ({ toasts: [] as Array<{ title: string; description?: string }>, status: "sent", refuse: false, patches: [] as unknown[] }));
vi.mock("wouter", () => ({
  useRoute: () => [true, { id: "b1" }],
  useLocation: () => ["/buyer-blasts/b1", () => undefined],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("@/hooks/use-toast", () => {
  const toast = (t: { title: string; description?: string }) => T.toasts.push(t);
  return { toast, useToast: () => ({ toast }) };
});

import BuyerBlastsPage from "@/pages/buyer-blasts";
import { queryClient } from "@/lib/queryClient";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const recipient = () => ({ id: "r1", buyerProfileId: 1, email: "bea@example.test", matchScore: 90, status: T.status, sentAt: null, respondedAt: null, responseNotes: null, failureReason: null, buyerFirstName: "Bea", buyerLastName: "Buyer" });

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(T, { toasts: [], status: "sent", refuse: false, patches: [] });
  queryClient.clear();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      if (T.refuse) return json({ error: "Forbidden", message: "Only owners and admins can do this.", statusCode: 403 }, 403);
      const body = JSON.parse(String(init.body)) as { status: string };
      T.patches.push([url, body]);
      T.status = body.status;
      return json({ recipient: recipient() });
    }
    return json(url.includes("/b1") ? { blast: { id: "b1", subject: "New land", propertyId: 7, recipientCount: 1, sentCount: 1, failedCount: 0, repliedCount: 0, status: "sent", bodySnapshot: null }, recipients: [recipient()] } : {});
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(BuyerBlastsPage))));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const answers = () => Array.from(host.querySelectorAll("tbody button")).map((b) => b.textContent?.trim());
const tap = async (label: string) => {
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>("tbody button")).find((b) => b.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
  await settle();
};

it("offers the other answer, and taking it back, once a reply is logged", async () => {
  expect(answers()).toEqual(["Interested", "Not"]);
  await tap("Interested");
  expect(answers()).toEqual(["Not", "No reply"]);
  await tap("Not");
  expect(answers()).toEqual(["Interested", "No reply"]);
  await tap("No reply");
  expect(answers()).toEqual(["Interested", "Not"]);
  expect(T.patches).toEqual(["replied_interested", "replied_not_interested", "sent"].map((status) => ["/api/buyer-blasts/recipients/r1", { status }]));
});

it("says why when a reply could not be saved", async () => {
  T.refuse = true;
  await tap("Interested");
  // Once: the app shows every failed save, so the page adds no message of its own.
  expect(T.toasts).toHaveLength(1);
  expect(T.toasts[0].description).toContain("have permission");
});
