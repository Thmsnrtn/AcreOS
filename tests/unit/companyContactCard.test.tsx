// @vitest-environment jsdom
/**
 * Settings → Organization → Company contact details.
 *
 * Statements, offer letters, contracts and flyers print the organization's
 * phone, email and address, and no screen set them. This renders the real card
 * over a faked network and pins what it sends, who may change it, and that a
 * failed read is not shown as three blank boxes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const h = vi.hoisted(() => ({
  settings: null as Record<string, unknown> | null,
  role: "owner",
  fail: null as string | null,
  patches: [] as unknown[],
}));

const { CompanyContactCard } = await import("../../client/src/components/settings/CompanyContactCard");

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  h.settings = { timezone: "America/Denver", showTips: false, companyPhone: "(555) 010-2000" };
  h.role = "owner";
  h.fail = null;
  h.patches = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (h.fail && url === h.fail) return json({ error: "x", message: "down", statusCode: 500 }, 500);
    if (url === "/api/me/permissions") return json({ role: h.role, permissions: {} });
    if (url === "/api/organization") {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        h.patches.push(body);
        h.settings = { ...h.settings, ...body.settings };
      }
      return json({ id: 7, name: "Cedar Land", settings: h.settings });
    }
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const byId = <T extends HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 100 && !until(); i++) await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  expect(until()).toBe(true);
};
/** Lets anything a broken card would do arrive before asserting it didn't. */
const quiet = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));
async function render(until: () => boolean) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(CompanyContactCard)));
  });
  await settle(until);
}
function type(id: string, value: string) {
  const el = byId<HTMLInputElement>(id)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const saveButton = () => byId<HTMLButtonElement>("button-save-company-contact")!;

describe("the company contact card", () => {
  it("shows what is stored and sends only the three details, trimmed", async () => {
    await render(() => byId("input-company-phone") !== null);
    expect(byId<HTMLInputElement>("input-company-phone")!.value).toBe("(555) 010-2000");
    expect(saveButton().disabled).toBe(true);
    type("input-company-email", "office@example.com");
    type("input-company-address", " 12 Main St, Pueblo, CO 81001 ");
    expect(saveButton().disabled).toBe(false);
    act(() => saveButton().click());
    await settle(() => h.patches.length === 1 && saveButton().textContent === "Save");
    expect(h.patches).toEqual([
      {
        settings: {
          companyPhone: "(555) 010-2000",
          companyEmail: "office@example.com",
          companyAddress: "12 Main St, Pueblo, CO 81001",
        },
      },
    ]);
    // The rest of the settings are still in the app's copy of the organization.
    const cached = client.getQueryData<{ settings: Record<string, unknown> }>(["/api/organization"])!;
    expect(cached.settings).toMatchObject({ timezone: "America/Denver", showTips: false, companyEmail: "office@example.com" });
    expect(saveButton().disabled).toBe(true);
  });

  it("keeps what is being typed when the organization is read again", async () => {
    await render(() => byId("input-company-phone") !== null);
    type("input-company-address", "12 Ma");
    await act(async () => void (await client.refetchQueries({ queryKey: ["/api/organization"] })));
    await quiet();
    expect(byId<HTMLInputElement>("input-company-address")!.value).toBe("12 Ma");
  });

  it("does not send an email address that cannot receive mail", async () => {
    await render(() => byId("input-company-email") !== null);
    type("input-company-email", "office at example");
    expect(byId("text-company-email-error")).not.toBeNull();
    act(() => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await quiet();
    expect(h.patches).toEqual([]);
  });

  it("says plan payment notices go to the same email and phone", async () => {
    await render(() => byId("text-plan-payment-notices") !== null);
    const said = byId("text-plan-payment-notices")!.textContent!;
    expect(said).toContain("we email this address instead of the account owner's");
    expect(said).toContain("text this phone once");
  });

  it("a member reads them and cannot change them", async () => {
    h.role = "member";
    await render(() => container.textContent!.includes("An owner or admin can change these."));
    expect(container.textContent).toContain("(555) 010-2000");
    expect(container.textContent).toContain("Not set");
    expect(container.querySelector("input")).toBeNull();
  });

  for (const url of ["/api/organization", "/api/me/permissions"]) {
    it(`says it couldn't load them when ${url} fails, and loads them on retry`, async () => {
      h.fail = url;
      await render(() => byId("error-company-contact-title") !== null);
      expect(container.querySelector("input")).toBeNull();
      expect(container.textContent).not.toContain("Not set");
      h.fail = null;
      act(() => byId("error-company-contact-retry-button")!.click());
      await settle(() => byId("input-company-phone") !== null);
    });
  }

  it("is mounted once, inside the Organization tab", () => {
    const file = resolve(__dirname, "../../client/src/pages/settings.tsx");
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const mounts: string[] = [];
    const walk = (n: ts.Node, tab: string) => {
      const open = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
      const name = open?.tagName.getText(sf);
      if (name === "TabsContent") {
        const value = open!.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === "value");
        tab = value && ts.isJsxAttribute(value) ? value.initializer!.getText(sf) : tab;
      }
      if (name === "CompanyContactCard") mounts.push(tab);
      ts.forEachChild(n, (c) => walk(c, tab));
    };
    walk(sf, "");
    expect(mounts).toEqual(['"organization"']);
  });
});
