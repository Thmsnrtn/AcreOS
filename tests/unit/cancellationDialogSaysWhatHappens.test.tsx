// @vitest-environment jsdom
/**
 * The cancel dialog says what will really happen before the customer confirms,
 * and what did happen after. Behind on payment, the plan ends today and the
 * unpaid bill is written off (founder decision 2026-12-30); it used to promise
 * the plan until the end of a period that was never paid for.
 *
 * Renders the real dialog over a faked fetch; every amount is a fixture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { CancellationDialog } from "@/components/cancellation-dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The `ending` part of the context answer; undefined answers an error. */
let ending: { when: string; unpaidCents: number | null } | undefined;
let answer: Record<string, unknown>;
let hold: Promise<void> | null;
let container: HTMLDivElement;
let root: Root;

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
beforeEach(() => {
  hold = null;
  queryClient.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === "/api/subscription/cancel") return reply(200, answer);
    await hold;
    return ending ? reply(200, { currentTier: "pro", ending }) : reply(400, { error: "BAD_REQUEST", message: "no", statusCode: 400 });
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 300 && !until(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
};
const press = async (label: RegExp) => {
  const b = [...document.querySelectorAll("button")].find((x) => label.test(x.textContent ?? ""));
  expect(b, String(label)).toBeDefined();
  expect(b!.disabled).toBe(false);
  await act(async () => { b!.click(); });
};
/** Opens the dialog and goes to the confirm step. */
async function confirmStep(ready: RegExp) {
  await act(async () => {
    root.render(
      React.createElement(QueryClientProvider, { client: queryClient },
        React.createElement(CancellationDialog, { open: true, onOpenChange: () => undefined, currentTier: "pro" } as React.ComponentProps<typeof CancellationDialog>),
        React.createElement(Toaster)),
    );
  });
  await press(/Skip and cancel/);
  await settle(() => ready.test(text()));
  return text();
}

describe("before confirming", () => {
  it("behind on payment: ends today, that bill is written off, not charged, data stays", async () => {
    ending = { when: "now", unpaidCents: 4900 };
    const said = await confirmStep(/ends today, because/);
    expect(said).toContain("Your plan ends today, because your last payment didn't go through.");
    expect(said).toContain("Your unpaid $49.00 bill is written off and you won't be charged for it.");
    expect(said).toContain("Your data stays");
    expect(said).not.toMatch(/until the end of/);
  });

  it("the amount isn't known: no number is made up", async () => {
    ending = { when: "now", unpaidCents: null };
    const said = await confirmStep(/ends today, because/);
    expect(said).toContain("Your unpaid bill is written off");
    expect(said).not.toMatch(/\$/);
  });

  it("paid up: the words it always had", async () => {
    ending = { when: "period_end", unpaidCents: null };
    const said = await confirmStep(/will remain active/);
    expect(said).toContain("Your subscription will remain active until the end of your current billing period. Your data will be preserved, and you can re-subscribe at any time.");
    expect(said).not.toMatch(/written off|unpaid/);
  });

  it("a paid period with another bill unpaid: that one is still due", async () => {
    ending = { when: "period_end", unpaidCents: 2000 };
    expect(await confirmStep(/will remain active/)).toContain("Your unpaid $20.00 bill is still due.");
  });

  it.each([["Stripe can't say", { when: "unknown", unpaidCents: null }], ["the read fails", undefined]])("%s: both cases are said, and cancelling still works", async (_name, e) => {
    ending = e;
    answer = { cancelled: true, endsAt: null };
    const said = await confirmStep(/If your last payment went through/);
    expect(said).toContain("you keep your plan until the end of the period you paid for");
    expect(said).toContain("your plan ends today and the unpaid bill is written off");
    await press(/Confirm cancellation/);
    await settle(() => /Subscription cancelled/.test(text()));
    expect(text()).toContain("Subscription cancelled");
  });

  it("while it is still being read, neither case is promised", async () => {
    let release = () => {};
    hold = new Promise<void>((r) => { release = r; });
    ending = { when: "now", unpaidCents: 4900 };
    expect(await confirmStep(/If your last payment went through/)).not.toMatch(/ends today, because/);
    release();
    await settle(() => /ends today, because/.test(text()));
    expect(text()).toContain("$49.00");
  });
});

describe("after confirming", () => {
  const confirmed = async (a: Record<string, unknown>) => {
    ending = { when: "now", unpaidCents: 4900 };
    answer = a;
    await confirmStep(/ends today, because/);
    const refresh = vi.spyOn(queryClient, "invalidateQueries");
    await press(/Confirm cancellation/);
    await settle(() => /Subscription cancelled/.test(text()));
    const refreshed = refresh.mock.calls.map(([q]) => JSON.stringify(q?.queryKey));
    refresh.mockRestore();
    return { said: text(), refreshed };
  };

  it("ended now: on Free, the bill won't be charged, and the page reads the plan again", async () => {
    const { said, refreshed } = await confirmed({ cancelled: true, endsAt: null, endedNow: true, writtenOffCents: 4900, paidAtTheLastMoment: false });
    expect(said).toContain("You're on the Free plan and your data is still here. Your unpaid $49.00 bill won't be charged.");
    expect(refreshed).toContain('["/api/organization"]');
  });

  it("the card cleared at the last moment: never told they won't be charged for it", async () => {
    const { said } = await confirmed({ cancelled: true, endsAt: null, endedNow: true, writtenOffCents: 0, paidAtTheLastMoment: true });
    expect(said).toContain("Your card was charged just as the plan ended.");
    expect(said).not.toContain("bill won't be charged");
  });

  it("ends later: the date, as before", async () => {
    const { said, refreshed } = await confirmed({ cancelled: true, endsAt: "2027-01-20T12:00:00.000Z" });
    expect(said).toContain("It won't renew. You keep full access until");
    expect(refreshed).not.toContain('["/api/organization"]');
  });
});
