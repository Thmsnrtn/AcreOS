// @vitest-environment jsdom
/**
 * The Buyer blasts page while a blast goes out (2027-01-02): a long list is
 * answered before it is finished, so the page says how far it got; an answer
 * that never came says so instead of "failed", and the next press carries the
 * same once-only key; an email that may have gone out is not shown as failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const H = vi.hoisted(() => ({ toast: vi.fn(), blastId: null as string | null }));
vi.mock("wouter", () => ({
  useRoute: () => (H.blastId ? [true, { id: H.blastId }] : [false, null]),
  useLocation: () => ["/", () => undefined],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: H.toast }), toast: H.toast }));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("../../client/src/components/property-combobox", () => ({
  propertyLabel: () => "7 Test Rd",
  PropertyCombobox: (p: { id: string; placeholder: string; onChange: (id: number, row: unknown) => void }) =>
    React.createElement("button", { type: "button", id: p.id, onClick: () => p.onChange(7, { id: 7 }) }, p.placeholder),
}));
import BuyerBlastsPage, { BuyerBlastsPanel } from "../../client/src/pages/buyer-blasts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const blast = (over: Record<string, unknown> = {}) => ({
  id: "b1", propertyId: 7, subject: "New land", bodySnapshot: null, channel: "email", status: "sent", recipientCount: 200,
  sentCount: 200, failedCount: 0, repliedCount: 0, createdAt: "2027-01-02T12:00:00Z", completedAt: null, ...over,
});
const realFetch = globalThis.fetch;
let root: Root;
let box: HTMLDivElement;
let keys: Array<string | undefined>;
let onSend: () => Response | Promise<Response>;
let detail: () => unknown;
let list: unknown[];

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const until = async (ready: () => unknown, tries = 400) => {
  for (let i = 0; i < tries && !ready(); i++) await act(async () => void (await new Promise((r) => setTimeout(r, 15))));
  expect(ready()).toBeTruthy();
};
const type = (id: string, value: string) => {
  const el = document.getElementById(id) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const show = (page: React.ComponentType) =>
  act(async () => root.render(React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, React.createElement(page))));

async function compose() {
  await show(BuyerBlastsPanel);
  await until(() => q("new-blast-button"));
  act(() => q("new-blast-button")!.click());
  await until(() => document.getElementById("bb-property"));
  act(() => document.getElementById("bb-property")!.click());
  type("bb-subject", "New land");
  type("bb-body", "Five acres");
  act(() => [...document.querySelectorAll("button")].find((b) => /^Preview/.test(b.textContent ?? ""))!.click());
  await until(() => !(q("confirm-send-blast") as HTMLButtonElement).disabled);
}
const press = async () => {
  const before = H.toast.mock.calls.length;
  act(() => q("confirm-send-blast")!.click());
  await until(() => H.toast.mock.calls.length > before);
  return H.toast.mock.calls.at(-1)![0] as { title: string; description: string; variant?: string };
};

beforeEach(() => {
  H.toast.mockClear();
  H.blastId = null;
  keys = [];
  list = [];
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    if (path.includes("/blast-buyers")) {
      const body = JSON.parse(String(init!.body)) as { dryRun: boolean };
      if (body.dryRun) return json({ dryRun: true, recipientCount: 1, recipients: [{ buyerProfileId: 1, name: "Bea", email: "b@x.test", matchScore: 90 }] });
      keys.push((init!.headers as Record<string, string>)["Idempotency-Key"]);
      return onSend();
    }
    if (path.includes("/api/buyer-blasts/")) return json(detail());
    return json({ blasts: list, buyers: [], total: 0 });
  }) as typeof fetch;
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  globalThis.fetch = realFetch;
});

describe("sending a blast", () => {
  it("a long list still going out says how far it got", async () => {
    onSend = () => json({ blast: blast({ status: "queued", sentCount: 120 }) }, 201);
    await compose();
    expect(await press()).toMatchObject({ title: "Your blast is going out", description: "Sent to 120 of 200 buyers so far. The rest follow by themselves." });
  });

  it.each([
    ["the connection dropped", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the server failed", () => json({ error: "INTERNAL", message: "boom" }, 502)],
  ])("no answer because %s: it says to check, and the next press has the same key", async (_why, answer) => {
    onSend = answer;
    await compose();
    const said = await press();
    expect(said.title).toBe("We lost contact");
    expect(said.description).toMatch(/may be going out.*before you send again/);
    expect(q("confirm-send-blast")).not.toBeNull();
    onSend = () => json({ blast: blast() }, 201);
    await press();
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it("a changed blast is a new one", async () => {
    onSend = () => json({ error: "CONFLICT", message: "A blast about this property is still going out.", statusCode: 409 }, 409);
    await compose();
    expect(await press()).toMatchObject({ title: "Blast not sent", description: "A blast about this property is still going out." });
    type("bb-subject", "Price drop");
    await press();
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("emails that may have gone out are never called failed", async () => {
    onSend = () => json({ blast: blast({ recipientCount: 5, sentCount: 3, failedCount: 1 }) }, 201);
    await compose();
    expect(await press()).toMatchObject({ title: "Check your blast", description: "Sent to 3 buyers. We can't tell if it reached 1 more, so those weren't sent again." });
  });
});

describe("the blast's own page", () => {
  it("counts up while it goes out, then shows who may have been sent", async () => {
    H.blastId = "b1";
    const person = (id: string, status: string) => ({ id, buyerProfileId: 1, matchScore: 90, email: `${id}@x.test`, status, failureReason: null, buyerFirstName: id, buyerLastName: null });
    let now = { blast: blast({ status: "queued", recipientCount: 3, sentCount: 1 }), recipients: [person("ann", "sent"), person("bo", "queued")] };
    detail = () => now;
    await show(BuyerBlastsPage);
    await until(() => q("blast-going-out"));
    expect(document.body.textContent).not.toContain("may have been sent");
    now = { blast: blast({ recipientCount: 3, sentCount: 1, failedCount: 1 }), recipients: [person("ann", "sent"), person("bo", "unconfirmed")] };
    await until(() => !q("blast-going-out") && document.body.textContent!.includes("1 may have been sent"), 1_000); // it asks again every 5 seconds
    const row = [...document.querySelectorAll("tr")].find((r) => r.textContent!.includes("bo@x.test"))!;
    expect(row.textContent).toContain("may have been sent");
    expect(row.querySelectorAll("button")).toHaveLength(0);
  }, 20_000);

  it("the list says a blast is going out", async () => {
    list = [blast({ status: "queued", sentCount: 1 })];
    await show(BuyerBlastsPanel);
    await until(() => document.body.textContent!.includes("New land"));
    expect(document.body.textContent).toContain("Going out");
    expect(document.body.textContent).not.toContain("queued");
  });
});
