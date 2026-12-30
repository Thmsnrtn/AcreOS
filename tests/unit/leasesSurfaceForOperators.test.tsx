// @vitest-environment jsdom
/**
 * The Leases surface, walked as a brand-new buy-and-hold landlord.
 *
 * A staging walk found four things a customer could not get past or should
 * never have seen:
 *   1. the New lease form's first required field was a free-text "Property ID"
 *      — the customer had to know a database number;
 *   2. developer sentences on the page ("parent_lease_id", "there is no
 *      separate building table");
 *   3. the mobile-home desk's hint and the short-term-rental Bookings tab shown
 *      to every rental persona;
 *   4. the State select and the Section 8 checkbox had no name a script (or a
 *      screen reader) could find — and a server refusal could reach the toast as
 *      a generic line instead of the reason.
 *
 * Each block mounts the REAL page and asserts what the operator sees; the last
 * block reads the surface's source with the TypeScript parser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";

import {
  LEASE_STATE_CODES,
  refusalSentence,
  showsBookingsTab,
  showsParkUnderwriteHint,
  stateForProperty,
} from "../../client/src/lib/lease-form";
import { renderedCopy } from "../helpers/jsxCopy";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  businessType: "buy_and_hold" as string | undefined,
  search: "",
  toasts: [] as Array<{ title?: string; description?: string; variant?: string }>,
}));

// Radix Select does not open in jsdom: a plain trigger that keeps its id and
// aria-label, which is exactly what a person or a script finds.
vi.mock("../../client/src/components/ui/select", () => ({
  Select: ({ children }: any) => React.createElement("div", null, children),
  SelectTrigger: ({ children, ...rest }: any) => React.createElement("button", { type: "button", role: "combobox", ...rest }, children),
  SelectValue: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
}));
// The picker itself is covered by its own tests; here it is a button that
// chooses a Texas property, so the form can be completed.
vi.mock("../../client/src/components/property-combobox", () => ({
  propertyLabel: (p: { address?: string }) => p.address ?? "A property",
  PropertyCombobox: (p: any) =>
    React.createElement(
      "button",
      {
        type: "button",
        role: "combobox",
        id: p.id,
        "aria-label": p["aria-label"],
        "data-testid": "property-picker",
        onClick: () => p.onChange(7, { id: 7, state: "NY", address: "12 Elm St" }),
      },
      p.value ? "12 Elm St" : p.placeholder,
    ),
}));
vi.mock("wouter", () => ({
  useSearch: () => h.search,
  Link: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: any) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/hooks/use-toast", () => ({
  useToast: () => ({ toast: (t: any) => h.toasts.push(t) }),
}));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: { onboardingData: { businessType: h.businessType } } }),
}));
vi.mock("../../client/src/components/rentals/expenses-panel", () => ({ ExpensesPanel: () => null }));
vi.mock("../../client/src/components/rentals/t12-workspace", () => ({ T12Workspace: () => null }));
vi.mock("../../client/src/components/rentals/bookings-panel", () => ({ BookingsPanel: () => null }));
vi.mock("../../client/src/components/rentals/commercial-panel", () => ({ CommercialPanel: () => null }));

import LeasesPage from "../../client/src/pages/leases";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = path.resolve(__dirname, "../..");

interface Call { url: string; method: string; body: Record<string, unknown> | null }
let calls: Call[] = [];
let propertyTotal = 3;
let leaseReply: { status: number; body: unknown } | "network-down" = { status: 201, body: { lease: { id: "l1" } } };

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ url, method, body });
      let status = 200;
      let payload: unknown = {};
      if (method === "POST" && url === "/api/leases") {
        if (leaseReply === "network-down") return Promise.reject(new TypeError("Failed to fetch"));
        status = leaseReply.status;
        payload = leaseReply.body;
      } else if (method === "GET" && url === "/api/leases") {
        payload = { leases: [] };
      } else if (method === "GET" && url.startsWith("/api/properties")) {
        payload = { data: [], total: propertyTotal, page: 1, pageSize: 25 };
      } else if (method === "GET" && url.includes("/units")) {
        payload = { units: [], count: 0 };
      }
      return Promise.resolve(new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } }));
    }),
  );
}

async function flush(times = 8) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

let container: HTMLDivElement;
let root: Root;

async function mount(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, el));
  });
  await flush();
}

const q = (sel: string) => container.querySelector<HTMLElement>(sel);
async function click(el: Element | null) {
  expect(el, "element to click").not.toBeNull();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
function setValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  h.search = "";
  calls = [];
  h.toasts = [];
  h.businessType = "buy_and_hold";
  propertyTotal = 3;
  leaseReply = { status: 201, body: { lease: { id: "l1" } } };
  installFetch();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

async function openForm() {
  await mount(React.createElement(LeasesPage));
  await click([...container.querySelectorAll("button")].find((b) => /new lease/i.test(b.textContent ?? "")) ?? null);
}

// ─── 1. A property is chosen, never typed as a number ────────────────────────

describe("New lease — the property is picked, not typed", () => {
  it("offers a property picker and no free-text 'Property ID'", async () => {
    await openForm();
    expect(q('[data-testid="property-picker"]'), "the picker").not.toBeNull();
    expect(container.textContent ?? "").not.toMatch(/property id/i);
    expect(q("#lease-property-id"), "the old free-text id input").toBeNull();
    const label = q('label[for="lease-property"]');
    expect(label?.textContent).toMatch(/^Property/);
    expect(q("#lease-property")).not.toBeNull();
  });

  it("choosing a property sends its id and starts the State on the property's own state", async () => {
    await openForm();
    await click(q('[data-testid="property-picker"]'));
    setValue(q("#lease-start-date") as HTMLInputElement, "2026-12-01");
    setValue(q("#lease-rent") as HTMLInputElement, "1400");
    await click([...container.querySelectorAll("button")].find((b) => /create lease/i.test(b.textContent ?? "")) ?? null);
    const post = calls.find((c) => c.method === "POST" && c.url === "/api/leases");
    expect(post?.body).toMatchObject({ propertyId: 7, state: "NY", monthlyRentCents: 140000 });
  });

  it("an org with no property is told so and sent to add one — behind the existing door", async () => {
    propertyTotal = 0;
    await openForm();
    const empty = q('[data-testid="lease-no-properties"]');
    expect(empty, "honest empty state").not.toBeNull();
    expect(empty!.textContent).toMatch(/haven't added a property/i);
    expect(q('[data-testid="property-picker"]'), "no empty picker offered").toBeNull();
    expect(q('[data-testid="lease-add-property-link"]')?.getAttribute("href")).toBe("/properties");
  });

  it("an org with properties does not see the empty state", async () => {
    await openForm();
    expect(q('[data-testid="lease-no-properties"]')).toBeNull();
  });
});

// ─── 4. Every control on the form has a name ─────────────────────────────────

describe("New lease — every control has an accessible name", () => {
  it("each input, select and combobox in the form is named by a <label for>, an aria-label or a wrapping label", async () => {
    await openForm();
    const card = [...container.querySelectorAll("div")].find((d) => d.textContent?.startsWith("New lease") && d.querySelector("#lease-rent"))!;
    const controls = [...card.querySelectorAll<HTMLElement>("input, select, textarea, [role=combobox]")];
    expect(controls.length, "the form's controls were not found").toBeGreaterThanOrEqual(8);
    const unnamed = controls.filter((el) => {
      if (el.getAttribute("aria-label")?.trim()) return false;
      if (el.id && container.querySelector(`label[for="${el.id}"]`)?.textContent?.trim()) return false;
      if (el.closest("label")?.textContent?.trim()) return false;
      return true;
    });
    expect(unnamed.map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  });

  it("the State select is found by its label, and the Section 8 box by its label", async () => {
    await openForm();
    expect(q('label[for="lease-state"]')?.textContent).toMatch(/State/);
    expect(q("#lease-state")).not.toBeNull();
    expect(q('label[for="lease-section-8"]')?.textContent).toMatch(/Section 8/);
    expect(q("#lease-section-8")?.getAttribute("type")).toBe("checkbox");
  });
});

// ─── 4b. A refusal is shown as a sentence ─────────────────────────────────────

describe("New lease — what the server says is shown, in a plain sentence", () => {
  async function submit() {
    await openForm();
    await click(q('[data-testid="property-picker"]'));
    setValue(q("#lease-start-date") as HTMLInputElement, "2026-12-01");
    setValue(q("#lease-rent") as HTMLInputElement, "1400");
    await click([...container.querySelectorAll("button")].find((b) => /create lease/i.test(b.textContent ?? "")) ?? null);
  }

  it("a refusal that carries its own sentence is shown as written, even when it contains a word like 'invalid'", async () => {
    leaseReply = { status: 400, body: { error: "BAD_REQUEST", message: "The end date is invalid for this lease term", statusCode: 400 } };
    await submit();
    const t = h.toasts.at(-1);
    expect(t?.variant).toBe("destructive");
    expect(t?.description).toBe("The end date is invalid for this lease term.");
  });

  it("a field-validation refusal names the fields, not 'check the highlighted fields'", async () => {
    leaseReply = {
      status: 422,
      body: { error: "VALIDATION_FAILED", message: "Some fields need a fix:", statusCode: 422, details: [{ path: ["startDate"] }, { path: ["monthlyRentCents"] }] },
    };
    await submit();
    expect(h.toasts.at(-1)?.description).toBe("The lease wasn't saved — please check the start date and monthly rent.");
  });

  it("a request that never reached the server says nothing was saved", async () => {
    leaseReply = "network-down";
    await submit();
    expect(h.toasts.at(-1)?.description).toMatch(/couldn't reach RangeMeridian, so nothing was saved/);
  });
});

describe("refusalSentence", () => {
  it("falls back to a plain line per status when the server sent no sentence", () => {
    expect(refusalSentence(403, {})).toMatch(/permission/);
    expect(refusalSentence(404, null)).toMatch(/isn't in your account/);
    expect(refusalSentence(500, undefined)).toMatch(/nothing was saved/);
    expect(refusalSentence(418, {})).toMatch(/nothing was saved/);
  });
  it("never lets a raw status or an internal field name through", () => {
    for (const s of [refusalSentence(422, { details: [{ path: ["monthlyRentCents"] }] }), refusalSentence(400, { message: "" })]) {
      expect(s).not.toMatch(/Cents|\b\d{3}\b|undefined|\[object/);
    }
  });
});

describe("refusalSentence — sentence-bearing 422s (the activate shape)", () => {
  it("keeps the server's reason when a 422 carries one and no field list", () => {
    const body = { error: "UNPROCESSABLE", message: "Attach at least one tenant before activating", statusCode: 422, details: { code: "NO_TENANT" } };
    expect(refusalSentence(422, body)).toBe("Attach at least one tenant before activating.");
    expect(refusalSentence(422, { message: "This lease is already active.", details: { leaseId: "l1" } })).toBe("This lease is already active.");
  });
  it("a bare validation stub with no fields gets the neutral line, not the stub", () => {
    expect(refusalSentence(422, { message: "Some fields need a fix:", details: [] })).toBe("That wasn't accepted — please check the details you entered and try again.");
  });
});

describe("stateForProperty / LEASE_STATE_CODES", () => {
  it("every offered state is a two-letter code the lease route accepts", () => {
    expect(LEASE_STATE_CODES.length).toBe(51);
    for (const c of LEASE_STATE_CODES) expect(c).toMatch(/^[A-Z]{2}$/);
  });
  it("takes the property's state when it is one of them, else leaves the form alone", () => {
    expect(stateForProperty("ny", "TX")).toBe("NY");
    expect(stateForProperty("Texas", "TX")).toBe("TX");
    expect(stateForProperty(null, "CA")).toBe("CA");
  });
});

// ─── 3. Persona: each hint and tab belongs to the vertical that uses it ──────

describe("persona gating", () => {
  const TYPES = ["buy_and_hold", "short_term_rental", "multifamily", "mobile_home", "commercial", "land_flipper", undefined] as const;

  it("the pure rules: Bookings is short-term-rental only; the park hint is mobile-home only", () => {
    for (const t of TYPES) {
      expect(showsBookingsTab(t), `bookings for ${t}`).toBe(t === "short_term_rental");
      expect(showsParkUnderwriteHint(t), `park hint for ${t}`).toBe(t === "mobile_home");
    }
  });

  it.each(TYPES)("/leases tabs for %s", async (t) => {
    h.businessType = t;
    await mount(React.createElement(LeasesPage));
    expect(!!q('[data-testid="tab-bookings"]'), `Bookings tab for ${t}`).toBe(t === "short_term_rental");
    expect(q('[data-testid="tab-units"]'), "Units stays for everyone").not.toBeNull();
    expect(!!q('[data-testid="tab-commercial"]'), `Commercial tab for ${t}`).toBe(t === "commercial");
  });

  // Through the real page: the panel takes businessType from the page's one
  // organization read, so this pins the wiring, not just the panel.
  it.each(TYPES)("Units tab park-underwrite hint for %s", async (t) => {
    h.businessType = t;
    h.search = "?tab=units&propertyId=7";
    await mount(React.createElement(LeasesPage));
    expect(!!q('[data-testid="mobile-home-underwrite-link"]'), `hint for ${t}`).toBe(t === "mobile_home");
    expect(container.textContent ?? "").toMatch(/Rentable slots/);
  });
});

// ─── 2. Plain words, read from the source ────────────────────────────────────

describe("plain words on the Leases surface", () => {
  const SURFACE = [
    "client/src/pages/leases.tsx",
    "client/src/pages/inspection-detail.tsx",
    ...fs.readdirSync(path.join(ROOT, "client/src/components/rentals")).filter((f) => f.endsWith(".tsx")).map((f) => `client/src/components/rentals/${f}`),
  ];

  /** Words that belong to the code or the database, not to an operator. */
  const DEVELOPER_WORDS: Array<[string, RegExp]> = [
    ["a snake_case field name", /\b[a-z]+(?:_[a-z]+)+\b/],
    ["'denominator'", /denominator/i],
    ["'building table'", /building table|separate table/i],
    ["'lease-derived'", /lease-derived|lease-only model/i],
    ["'endpoint'", /\bendpoint\b|\bAPI\b/],
    ["'UUID'", /\bUUID\b/i],
    ["'modelled'", /\bmodelled\b/i],
    ["'re-derives'", /re-derives/i],
    ["'the server'", /\bthe server\b/i],
    ["a bare record number (#{id})", /#\s*\{/],
  ];

  /**
   * Shared form kits: real JSX, but almost no copy of their own (the copy lives
   * in the cards that use them). Each is still read and judged, against its own
   * measured floor rather than the surface's 15. An entry here must name a file
   * the surface actually reads.
   */
  const KIT_FLOORS: Record<string, number> = {
    "client/src/components/rentals/commercial-form-kit.tsx": 1, // "Not recorded"
    "client/src/components/rentals/lease-inspections.tsx": 6, // a list and one button; its form is inspection-form.tsx
    "client/src/components/rentals/lease-past-end.tsx": 4, // its sentences live in shared/rental/leasePastEnd.ts
    // Small dialogs (2026-12-28), measured at 9 each.
    "client/src/components/rentals/add-deposit.tsx": 9,
    "client/src/components/rentals/charge-corrections.tsx": 9,
    "client/src/components/rentals/lead-paint.tsx": 8, // the law itself is the server's refusal, shown as sent
  };
  const SURFACE_FLOOR = 15;

  it("every kit floor names a file the surface reads", () => {
    for (const f of Object.keys(KIT_FLOORS)) expect(SURFACE, f).toContain(f);
  });

  it.each(SURFACE)("%s shows no developer vocabulary", (file) => {
    const copy = renderedCopy(fs.readFileSync(path.join(ROOT, file), "utf8"), file);
    // Vacuity: a parser that stops matching a file reads as that file being clean.
    const floor = KIT_FLOORS[file] ?? SURFACE_FLOOR;
    expect(copy.length, `${file}: no rendered copy found — the parser stopped reading it`).toBeGreaterThanOrEqual(floor);
    const hits = copy.flatMap((c) => DEVELOPER_WORDS.filter(([, rx]) => rx.test(c.text)).map(([name]) => `${file}:${c.line} ${name}: ${c.text.slice(0, 90)}`));
    expect(hits).toEqual([]);
  });

  it("the gate itself reads a developer sentence in a header (mutation canary)", () => {
    const bad = `export const X = () => <p className="text-sm">One row per lease. Renewals reference the original via parent_lease_id.</p>;`;
    expect(renderedCopy(bad).some((c) => DEVELOPER_WORDS[0][1].test(c.text))).toBe(true);
    // …and a comment recording the removal is not copy.
    const commented = `// was: parent_lease_id\nexport const X = () => <p>One row per lease.</p>;`;
    expect(renderedCopy(commented).some((c) => DEVELOPER_WORDS[0][1].test(c.text))).toBe(false);
  });
});
