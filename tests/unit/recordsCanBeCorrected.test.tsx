// @vitest-environment jsdom
/**
 * The screens that put a record right (2026-12-31).
 *
 *   - a list box keeps the comma and the space as they are typed;
 *   - Tenants has an Edit that opens on what is stored and saves over it;
 *   - a unit's box left blank is sent as cleared, not left out;
 *   - deleting a custom field asks first, says what is lost, and is offered
 *     only to the people the server allows.
 *
 * The real components are rendered; only `fetch` and the account hooks are
 * stood in for. The server's half is recordsCanBeCorrected.realdb.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const F = vi.hoisted(() => ({ canAccessSettings: true, permissionsFail: false, usage: { status: 200, records: 3 } }));
vi.mock("../../client/src/hooks/use-organization", async (real) => ({
  ...(await real<object>()),
  useUserPermissions: () => F.permissionsFail
    ? { data: undefined, isError: true }
    : { data: { permissions: { canAccessSettings: F.canAccessSettings } }, isError: false },
}));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
// The three-dot menu does not open in jsdom; its items are what matter here.
vi.mock("../../client/src/components/ui/dropdown-menu", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: Pass, DropdownMenuTrigger: Pass, DropdownMenuContent: Pass,
    DropdownMenuItem: ({ children, onClick, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...rest} onClick={onClick}>{children}</button>,
  };
});

import { CommaListInput } from "../../client/src/components/comma-list-input";
import { CustomFieldsManager } from "../../client/src/components/custom-fields";
import { queryClient } from "../../client/src/lib/queryClient";
import TenantsPage from "../../client/src/pages/tenants";
import { UnitsPanel } from "../../client/src/components/rentals/units-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TENANT = {
  id: "t-1", isEntity: false, companyName: null, firstName: "Ana", lastName: "Reyes", email: "ana@example.test", phone: "5125550100",
  smsConsent: true, status: "active", screeningCompletedAt: null, screeningCreditScore: null, screeningHasPriorEviction: null,
  screeningHasCriminalRecord: null, screeningCriteriaMet: null,
};
const UNIT = { id: "u-1", label: "3B", kind: "unit", status: "active", bedrooms: 2, bathrooms: "1.5", squareFeet: 900, marketRentCents: 120000, notes: null, leaseCount: 0, activeLeaseCount: 0 };
let container: HTMLDivElement;
let root: Root;
let sent: Array<{ method: string; url: string; body: unknown }>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); });
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (el: HTMLElement | null) => {
  expect(el, "something to click").not.toBeNull();
  await act(async () => { el!.click(); });
  await settle();
};
const type = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const show = async (page: React.ReactElement) => {
  await act(async () => { root.render(<QueryClientProvider client={queryClient}>{page}</QueryClientProvider>); });
  await settle();
};

beforeEach(() => {
  F.canAccessSettings = true;
  F.permissionsFail = false;
  F.usage = { status: 200, records: 3 };
  sent = [];
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return json({});
    }
    if (url.endsWith("/usage")) return F.usage.status === 200 ? json({ records: F.usage.records }) : json({ message: "no" }, F.usage.status);
    if (url.includes("/api/custom-fields/definitions")) return json([{ id: 7, fieldName: "gate", fieldLabel: "Gate code", fieldType: "text", entityType: "lead", isRequired: false }]);
    if (url === "/api/rentals/properties/42/units") return json({ units: [UNIT], count: 1 });
    if (url.includes("/api/tenants")) return json({ tenants: [TENANT] });
    return json({});
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("a list box keeps what is typed and reports the list it reads as", async () => {
  const lists: string[][] = [];
  function Box() {
    const [items, setItems] = React.useState<string[]>(["TX"]);
    return <CommaListInput id="list" label="States" items={items} onItems={(next) => { lists.push(next); setItems(next); }} />;
  }
  await show(<Box />);
  const box = document.querySelector<HTMLInputElement>("#list")!;
  expect(box.value).toBe("TX");
  expect(box.labels?.[0]?.textContent).toBe("States");
  for (const text of ["TX,", "TX, ", "TX, San ", "TX, San Saba"]) {
    await type(box, text);
    expect(box.value).toBe(text);
  }
  expect(lists.at(-1)).toEqual(["TX", "San Saba"]);
});

describe("Tenants", () => {
  // 2026-12-31: this expected the consent tick to be sent with a new number.
  // It was given for the old one, so the tick comes off (consentStaysWithItsNumber).
  it("edits the tenant from what is stored", async () => {
    await show(<TenantsPage />);
    await click(at("button-edit-tenant-t-1"));
    expect(document.body.textContent).toContain("Edit Ana Reyes");
    const phone = [...document.querySelectorAll("input")].find((i) => i.value === TENANT.phone)!;
    expect([...document.querySelectorAll("input")].map((i) => i.value)).toEqual(expect.arrayContaining(["Ana", "Reyes", "ana@example.test"]));
    // Written another way it is the same number, so the consent stays ticked.
    const consent = document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1];
    await type(phone, "(512) 555-0100");
    expect([consent.checked, at("text-new-number-needs-consent")]).toEqual([true, null]);
    await type(phone, "5125550199");
    expect(consent.checked).toBe(false);
    expect(at("text-new-number-needs-consent")?.textContent).toContain("agreed to texts on the old number");
    await click(at("button-save-tenant"));
    expect(sent).toEqual([{ method: "PATCH", url: "/api/tenants/t-1", body: { isEntity: false, firstName: "Ana", lastName: "Reyes", email: "ana@example.test", phone: "5125550199", smsConsent: false } }]);
    expect(at("button-save-tenant")).toBeNull();
  });

  it("keeps a tick made for the new number, and gives the old one back with the old number", async () => {
    await show(<TenantsPage />);
    await click(at("button-edit-tenant-t-1"));
    const phone = [...document.querySelectorAll("input")].find((i) => i.value === TENANT.phone)!;
    const consent = document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1];
    await type(phone, "5125550199");
    await type(phone, TENANT.phone);
    expect(consent.checked).toBe(true);
    await type(phone, "5125550199");
    await click(consent);
    await type(phone, "5125550198");
    expect(consent.checked).toBe(true);
    await click(at("button-save-tenant"));
    expect(sent.at(-1)).toMatchObject({ body: { phone: "5125550198", smsConsent: true } });
  });

  it("opens Add tenant blank after an edit was looked at", async () => {
    await show(<TenantsPage />);
    await click(at("button-edit-tenant-t-1"));
    const toggle = () => [...document.querySelectorAll("button")].find((b) => /^(Cancel|Add tenant)$/.test(b.textContent!.trim()) && b.dataset.testid !== "button-save-tenant")!;
    await click(toggle());
    await click(toggle());
    expect(document.body.textContent).toContain("New tenant");
    expect([...document.querySelectorAll("input")].some((i) => i.value === "Ana")).toBe(false);
  });
});

it("a unit's emptied boxes are sent as cleared", async () => {
  await show(<UnitsPanel initialPropertyId={42} />);
  await click(document.querySelector<HTMLElement>('[aria-label="Edit unit 3B"]'));
  for (const id of ["edit-unit-bathrooms", "edit-unit-sqft", "edit-unit-rent"]) await type(document.getElementById(id) as HTMLInputElement, "");
  await click(at("button-edit-unit-submit"));
  expect(sent).toEqual([{ method: "PATCH", url: "/api/rentals/units/u-1", body: { label: "3B", kind: "unit", status: "active", bedrooms: 2, bathrooms: null, squareFeet: null, marketRentCents: null } }]);
});

describe("Delete on a custom field", () => {
  const ask = async () => {
    await show(<CustomFieldsManager />);
    await click(at("button-delete-field-7"));
  };
  const words = () => at("confirm-dialog-description")?.textContent;

  it("asks first, with how many records lose something, then deletes", async () => {
    await ask();
    expect(sent).toEqual([]);
    expect(at("confirm-dialog-title")?.textContent).toBe('Delete "Gate code"?');
    expect(words()).toBe("3 records have something stored in it. That is deleted for good.");
    await click(at("button-confirm-action"));
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual(["DELETE /api/custom-fields/definitions/7"]);
    expect(at("confirm-dialog-title")).toBeNull();
  });

  it("changes nothing when the person backs out", async () => {
    await ask();
    await click(at("button-confirm-cancel"));
    expect(sent).toEqual([]);
  });

  it("says when it couldn't count, never that nothing is stored", async () => {
    F.usage = { status: 500, records: 0 };
    await ask();
    await vi.waitFor(async () => { await settle(); expect(words()).toMatch(/^We couldn't count/); }, { timeout: 8000 });
  }, 15_000);

  it("stays when we couldn't read who may delete, so the server gives the answer", async () => {
    F.permissionsFail = true;
    await show(<CustomFieldsManager />);
    expect(at("button-delete-field-7")).not.toBeNull();
  });

  it("isn't offered to someone the server would refuse", async () => {
    F.canAccessSettings = false;
    await show(<CustomFieldsManager />);
    expect(document.body.textContent).toContain("Gate code");
    expect(at("button-delete-field-7")).toBeNull();
  });
});
