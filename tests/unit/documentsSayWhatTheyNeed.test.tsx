// @vitest-environment jsdom
/**
 * The Documents page and the deal page say which documents could not be made
 * and what each still needs (2026-12-31). A package whose documents were all
 * refused used to answer "Documents generated successfully", read Complete, and
 * lose its Generate button.
 */
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";

const toasts = vi.hoisted(() => [] as { title?: string; description?: string }[]);
vi.mock("@/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); return { id: "1", dismiss() {}, update() {} }; };
  return { toast, useToast: () => ({ toast, toasts: [], dismiss() {} }) };
});
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true }) }));

import DocumentsPage from "@/pages/documents";
import { TemplateEditor } from "@/components/template-editor";
import { MissingFieldBoxes, packageItems, packageMissing, packageOutcome, whatItNeeds, withAnswer } from "@/components/documents/what-it-needs";
import { queryClient } from "@/lib/queryClient";
import { fieldsIn, fillTemplate } from "../../server/services/documents/fillTemplate";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { method: string; url: string; body: Record<string, unknown> };
let root: Root;
let overview: { templates: unknown[]; documents: unknown[]; packages: Record<string, unknown>[] };
let reply: (sent: Sent) => [number, unknown];
let sent: Sent[];
let overviewReads: number;

const flush = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const tid = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const click = async (id: string) => {
  const el = tid(id);
  expect(el, `no ${id} on the page`).not.toBeNull();
  await act(async () => { el!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); el!.click(); });
  await flush();
};
const type = async (id: string, value: string) => {
  const el = tid<HTMLInputElement>(id)!;
  expect(el, `no ${id} on the page`).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const show = async (ui: React.ReactElement) => {
  await act(async () => { root.render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>); });
  await flush(60);
};

const TEMPLATE = { id: 4, organizationId: 1, name: "Our contract", type: "custom", category: "closing", content: "{{purchase_price}} {{down_payment}}", isSystemTemplate: false, isActive: true, version: 1, variables: [{ name: "purchase_price", type: "currency", required: true }] };
const NEEDS = { field: "down_payment", label: "Down payment", type: "currency", fixAt: "Deal #7 → Terms" };
const pkg = (documents: unknown[], status = "draft") => ({ id: 9, organizationId: 1, name: "Closing set", dealId: 7, status, documents, createdAt: "2026-12-01T00:00:00Z" });
const HELD = { templateId: 4, order: 2, status: "blocked", reason: "This document can't be made yet. Still needed: Down payment.", missing: [NEEDS] };
const MADE = { templateId: 4, order: 1, status: "generated", documentId: 31 };

beforeEach(() => {
  toasts.length = 0;
  sent = [];
  overviewReads = 0;
  overview = { templates: [TEMPLATE], documents: [], packages: [] };
  reply = () => [200, {}];
  queryClient.clear();
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    let [status, body]: [number, unknown] = [200, []];
    if (method !== "GET") {
      const one = { method, url, body: init?.body ? JSON.parse(String(init.body)) : {} };
      sent.push(one);
      [status, body] = reply(one);
    } else if (url.startsWith("/api/documents/overview")) {
      overviewReads++;
      body = { ...overview, generatedAt: "2026-12-31T00:00:00Z" };
    }
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  navigate("/");
});

describe("making one document", () => {
  const openDialog = async () => {
    navigate("/documents");
    await show(<DocumentsPage />);
    await click("button-generate-from-template-4");
  };

  it("a refusal shows a box for each thing still needed, and the next try sends it", async () => {
    reply = () => [422, { error: "UNPROCESSABLE", message: "This document can't be made yet.", statusCode: 422, details: { missing: [NEEDS] } }];
    await openDialog();
    expect(tid("input-needed-missing")).toBeNull();
    await click("button-generate-document");
    expect(tid("input-needed-missing")?.textContent).toContain("Down payment");
    expect(tid("input-needed-missing")?.textContent).toContain("Deal #7 → Terms");
    reply = () => [201, { id: 1 }];
    await type("input-needed-down_payment", "$500");
    await click("button-generate-document");
    expect(sent.at(-1)?.body).toMatchObject({ templateId: 4, variables: { down_payment: "$500" } });
    expect(tid("button-generate-document")).toBeNull();
  });

  it("a state warning can be acknowledged; a state block cannot", async () => {
    const refusal = (error: string) => () => [409, { error, message: "Assignments need a licence here.", citation: "Stat. 1", statusCode: 409 }] as [number, unknown];
    reply = refusal("wholesaler_compliance_blocked");
    await openDialog();
    await click("button-generate-document");
    expect(tid("document-state-rule")?.textContent).toContain("Assignments need a licence here.");
    expect(tid("button-generate-anyway")).toBeNull();
    reply = refusal("wholesaler_compliance_warn");
    await click("button-generate-document");
    expect(sent.at(-1)?.body.ackComplianceWarning).toBeUndefined();
    reply = () => [201, { id: 1 }];
    await click("button-generate-anyway");
    expect(sent.at(-1)?.body.ackComplianceWarning).toBe(true);
  });
});

describe("a package", () => {
  it("made in part: says so, opens on what is held back, and finishes from there", async () => {
    overview.packages = [pkg([{ templateId: 4, order: 1, status: "pending" }, { templateId: 4, order: 2, status: "pending" }])];
    reply = () => {
      overview.packages = [pkg([MADE, HELD])];
      return [200, { success: true, package: overview.packages[0] }];
    };
    navigate("/documents?packageId=9");
    await show(<DocumentsPage />);
    await click("button-generate-all-detail");
    expect(toasts.at(-1)?.title).toBe("1 of 2 documents made");
    expect(tid("package-doc-reason-1")?.textContent).toContain("Down payment");
    expect(tid("package-doc-reason-0")).toBeNull();
    expect(tid("button-generate-all-detail")?.textContent).toContain("Generate the rest");
    reply = () => {
      overview.packages = [pkg([MADE, { ...MADE, order: 2, documentId: 32 }], "complete")];
      return [200, { success: true, package: overview.packages[0] }];
    };
    await type("input-package-down_payment-Deal-7-Terms", "$500");
    expect(tid<HTMLInputElement>("input-package-down_payment-Deal-7-Terms")?.value).toBe("$500");
    await click("button-generate-all-detail");
    expect(sent.at(-1)).toMatchObject({ url: "/api/document-packages/9/generate-all", body: { answers: { 4: { down_payment: "$500" } } } });
    expect(toasts.at(-1)?.title).toBe("Documents generated successfully");
    expect(tid("button-generate-all-detail")).toBeNull();
    expect(tid("input-package-missing")).toBeNull();
  });

  it("one that already reads complete with nothing made can still be finished", async () => {
    overview.packages = [pkg([HELD], "complete")];
    navigate("/documents?packageId=9");
    await show(<DocumentsPage />);
    expect(tid("button-generate-all-detail")).not.toBeNull();
    expect(tid("input-package-missing")).not.toBeNull();
  });

  it("held by a state warning: the go-ahead is its own button", async () => {
    overview.packages = [pkg([{ templateId: 4, order: 1, status: "blocked", reason: "Rules.", compliance: { error: "wholesaler_compliance_warn", message: "Rules." } }])];
    navigate("/documents?packageId=9");
    await show(<DocumentsPage />);
    expect(tid("package-state-rule")?.textContent).toContain("Rules.");
    await click("button-generate-all-detail");
    expect(sent.at(-1)?.body.ackComplianceWarning).toBeUndefined();
    await click("button-generate-all-anyway");
    expect(sent.at(-1)?.body.ackComplianceWarning).toBe(true);
  });
});

describe("the pieces", () => {
  const boxesFor = (documents: unknown[]) => packageMissing(packageItems(pkg(documents) as never), (i) => i.name ?? "?");

  it("a value kept in one place is asked for once, and its answer goes to every document that prints it", () => {
    const boxes = boxesFor([HELD, { ...HELD, order: 3 }, { ...HELD, templateId: 6, order: 4 }, MADE]);
    expect(boxes).toEqual([{ ...NEEDS, key: "down_payment-Deal-7-Terms", templateIds: [4, 6] }]);
    expect(withAnswer({ 4: { other: "x" } }, boxes[0], "$5")).toEqual({ 4: { other: "x", down_payment: "$5" }, 6: { down_payment: "$5" } });
    expect(packageOutcome(pkg([HELD, MADE]) as never)).toEqual({ made: 1, of: 2 });
  });

  it("anything else is asked for by each document: one name can mean two things", async () => {
    const amount = { field: "amount", label: "Amount", type: "text" };
    overview.packages = [pkg([{ templateId: 4, order: 1, status: "blocked", name: "Deposit", missing: [amount] }, { templateId: 6, order: 2, status: "blocked", name: "Fee", missing: [amount] }])];
    navigate("/documents?packageId=9");
    await show(<DocumentsPage />);
    expect(document.querySelector('label[for="input-package-amount-4"]')?.textContent).toBe("Amount (Deposit)");
    expect(document.querySelector('label[for="input-package-amount-6"]')?.textContent).toBe("Amount (Fee)");
    await type("input-package-amount-4", "$500");
    expect(tid<HTMLInputElement>("input-package-amount-6")?.value).toBe("");
    await type("input-package-amount-6", "$75");
    await click("button-generate-all-detail");
    expect(sent.at(-1)?.body.answers).toEqual({ 4: { amount: "$500" }, 6: { amount: "$75" } });
  });

  it("two places for one field are two boxes", () => {
    const at = (label: string, fixAt: string) => ({ field: "purchase_price", label, fixAt });
    expect(boxesFor([
      { templateId: 4, order: 1, status: "blocked", missing: [at("Sale price", "Deal #7 → Accepted amount")] },
      { templateId: 6, order: 2, status: "blocked", missing: [at("Original purchase price", "Property #3 → Purchase price")] },
    ]).map((b) => [b.label, b.templateIds])).toEqual([["Sale price", [4]], ["Original purchase price", [6]]]);
  });

  it("an ordinary failure is not read as something to fill in", () => {
    expect(whatItNeeds(new Error("500"))).toEqual({ missing: [], stateRule: null });
    expect(whatItNeeds({ body: { error: "INTERNAL", details: { missing: "x" } } })).toEqual({ missing: [], stateRule: null });
  });

  it("nothing missing draws nothing", async () => {
    await show(<div data-testid="wrap"><MissingFieldBoxes missing={[]} values={{}} onChange={() => {}} idPrefix="x" /></div>);
    expect(tid("wrap")?.innerHTML).toBe("");
  });
});

describe("the template editor", () => {
  it("a second edit opens on the first one: a save refreshes the list the page draws from", async () => {
    navigate("/documents");
    await show(<DocumentsPage />);
    const before = overviewReads;
    await act(async () => { root.render(<QueryClientProvider client={queryClient}><DocumentsPage /><TemplateEditor template={TEMPLATE as never} mode="edit" /></QueryClientProvider>); });
    await flush();
    reply = () => [200, TEMPLATE];
    await click("button-save-template");
    expect(sent.at(-1)).toMatchObject({ method: "PATCH", url: "/api/document-templates/4" });
    await flush(60);
    expect(overviewReads).toBeGreaterThan(before);
  });

  it("every field in its Insert Variable menu is one the server can fill", () => {
    const source = readFileSync("client/src/components/template-editor.tsx", "utf8");
    const menu = source.slice(source.indexOf("const AVAILABLE_VARIABLES"), source.indexOf("\n];", source.indexOf("const AVAILABLE_VARIABLES")));
    const offered = [...menu.matchAll(/name: "([^"]+)"/g)].map((m) => m[1]);
    expect(offered.length).toBeGreaterThanOrEqual(25);
    // The names the server keeps a deal's, property's, contact's and company's values under.
    const kept = ["property_address", "parcel_number", "county", "state", "property_acres", "purchase_price", "assessed_value", "legal_description", "contact_first_name", "contact_last_name", "contact_name", "contact_email", "contact_phone", "contact_address", "company_name", "company_email", "company_phone", "company_address", "deal_title", "offer_amount", "earnest_money", "closing_date", "principal_amount", "interest_rate", "term_months", "monthly_payment", "down_payment", "today", "today_short"];
    const content = offered.map((n) => `{{${n}}}`).join("|");
    expect(fieldsIn(content)).toEqual([...new Set(offered)]);
    const filled = fillTemplate({ content }, Object.fromEntries(kept.map((k) => [k, `<${k}>`])));
    expect(filled).toMatchObject({ ok: true });
    expect((filled as { content: string }).content.split("|").every((v) => /^<\w+>$/.test(v))).toBe(true);
  });
});
