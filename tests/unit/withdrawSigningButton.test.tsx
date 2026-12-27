// @vitest-environment jsdom
/** The Withdraw button: when it shows, what it asks first, and what it sends. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../client/src/lib/queryClient";
import { WithdrawSigningButton, signingLinksEnded } from "../../client/src/components/withdraw-signing-button";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const soon = new Date(Date.now() + 86_400_000);
const past = new Date(Date.now() - 1000);
const doc = (status: string, expiresAt: Date | null = soon) => ({ id: 7, name: "Lot 12 agreement", status, expiresAt });
let root: Root;
let host: HTMLElement;
let sent: string[];
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const show = (d: ReturnType<typeof doc>) => act(async () => {
  root.render(<QueryClientProvider client={queryClient}><WithdrawSigningButton document={d} /></QueryClientProvider>);
});

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") sent.push(String(url));
    return new Response(JSON.stringify({ document: doc("cancelled", past) }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("withdrawing a document from signing", () => {
  it("asks first, says nobody is told, and only then stops the links", async () => {
    await show(doc("pending_signature"));
    await act(async () => byId("button-withdraw-document-7")!.click());
    expect(sent).toEqual([]);
    const words = byId("confirm-dialog-description")!.textContent!;
    expect(words).toContain("Lot 12 agreement");
    expect(words).toContain("nobody is told");
    await act(async () => {
      [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Stop the links"))!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(sent).toEqual(["/api/generated-documents/7/withdraw"]);
  });

  it("says a signature already made is not undone", async () => {
    await show(doc("partially_signed"));
    await act(async () => byId("button-withdraw-document-7")!.click());
    expect(byId("confirm-dialog-description")!.textContent).toContain("Withdrawing doesn't undo it");
  });

  it.each([["draft", null], ["signed", soon], ["cancelled", past], ["pending_signature", past], ["partially_signed", past]] as const)(
    "%s with links until %s offers nothing to withdraw", async (status, until) => {
      await show(doc(status, until as Date | null));
      expect(byId("button-withdraw-document-7")).toBeNull();
    });

  it("links have ended only for a document that was still out", () => {
    expect([doc("pending_signature", past), doc("partially_signed", past), doc("signed", past), doc("pending_signature")].map(signingLinksEnded))
      .toEqual([true, true, false, false]);
  });
});
