// @vitest-environment jsdom
/**
 * Bar (b) desk callers — the client halves of the creative-finance terms desk
 * and the agent-investor own-book desk (2026-12-07).
 *
 * Both decision routes shipped server-side first, so verticalReadiness held
 * both verticals at `underwritten`: a decision no client can reach is not a
 * decision. These pins hold the client half to the server contract it calls:
 *
 *   creative_finance — the route takes the engine inputs as a typed `terms`
 *     object (no free-form `inputs`). The desk previews through the shared
 *     preview with engineId creative_finance_terms and records the SAME
 *     figures under `terms`, and only under `terms`.
 *   agent_investor — the engine needs `compCount`, which the desk DERIVES
 *     from the comp prices typed (never a separate typed number), and sends
 *     identically to the preview and the decision.
 *
 * And the captured decision body is REPLAYED against the real mounted route
 * (database and stores mocked, as in the routes' own suites), so a rename in
 * the route's schema that the client does not follow turns this suite red —
 * a hand-written expectation alone would agree with itself.
 *
 * And for both: the only writes are the preview and the one decision, the
 * page is routed exactly once, and the nav entry is a child behind an existing
 * door, gated to its vertical — never a new top-level entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";
// Aliased: a bare `Response` here would shadow the fetch Response the client mock builds.
import express, { type NextFunction, type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import request from "supertest";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({
  search: "",
  scenarioInputs: [] as Array<Record<string, unknown>>,
}));

// The server half, for the replay: the real routers and the real kit, with
// only the database and the two stores stubbed.
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve([{ id: 7, address: "9 Main St", county: "Orange", state: "FL", apn: "1" }]),
      }),
    }),
  },
}));
vi.mock("../../server/services/economics/scenarioStore", () => ({
  recordScenario: vi.fn(async (_org: number, req: { inputs: Record<string, unknown> }) => {
    h.scenarioInputs.push(req.inputs);
    return { id: 501, computedAt: new Date(0), body: { metrics: [], assumptions: [] } };
  }),
}));
vi.mock("../../server/services/decisions/decisionStore", () => ({
  recordDecision: vi.fn(async () => ({ id: 901, decidedAt: new Date(0), body: {} })),
}));

vi.mock("wouter", () => ({
  useSearch: () => h.search,
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/components/property-combobox", () => ({
  PropertyCombobox: (p: { value: number | null; onChange: (id: number) => void; "data-testid"?: string }) =>
    React.createElement(
      "button",
      { type: "button", "data-testid": p["data-testid"], "data-value": String(p.value), onClick: () => p.onChange(p.value ?? 7) },
      "pick",
    ),
}));

type Body = Record<string, unknown> & { inputs?: Record<string, unknown>; terms?: Record<string, unknown> };
const requests: Array<{ method: string; url: string; body: Body }> = [];
vi.mock("../../client/src/lib/queryClient", () => ({
  apiRequest: vi.fn(async (method: string, url: string, body: Body) => {
    requests.push({ method, url, body });
    const json =
      url === "/api/scenarios/preview"
        ? {
            engineId: body.engineId,
            engineVersion: "test-1",
            metrics: [{ id: "profit", value: 1_234_500, unit: "cents" }],
            assumptions: [],
            inputs: body.inputs,
          }
        : { decisionId: 777, scenarioId: 555 };
    return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
  }),
}));

import CreativeFinanceTermsPage from "../../client/src/pages/creative-finance/terms";
import AgentOwnBookPage from "../../client/src/pages/agent-investor/own-book";
import { CREATIVE_FINANCE_TERMS_FIELDS } from "../../shared/economics/fields/creativeFinanceTerms";
import { AGENT_OWN_BOOK_VALUATION_FIELDS, withCompCount } from "../../shared/economics/fields/agentOwnBookValuation";
import creativeFinanceDecisionRouter from "../../server/routes-creative-finance-decision";
import agentOwnBookDecisionRouter from "../../server/routes-agent-own-book-decision";

/** The real routers, mounted where server/routes.ts mounts them. */
function serverApp() {
  const a = express();
  a.use(express.json());
  a.use((req: ExpressRequest, _res: ExpressResponse, next: NextFunction) => {
    Object.assign(req, { organization: { id: 42 }, organizationId: 42, user: { id: "user_owner" } });
    next();
  });
  a.use("/api/creative-finance", creativeFinanceDecisionRouter);
  a.use("/api/agent-investor", agentOwnBookDecisionRouter);
  return a;
}

/** POST the body the desk actually sent to the real route; it must be accepted as-is. */
async function replay(url: string, body: Record<string, unknown>) {
  h.scenarioInputs.length = 0;
  const res = await request(serverApp()).post(url).send(body);
  expect(res.status, `the route refused the desk's own body: ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body.recordKind).toBe("decision");
  expect(h.scenarioInputs).toHaveLength(1);
  return h.scenarioInputs[0];
}

let container: HTMLDivElement;
let root: Root;
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function render(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, el));
  });
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 450));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}
function setValue(el: HTMLElement, value: string) {
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function recordDecision(prefix: string, kind: string) {
  act(() => q(`${prefix}-kind-${kind}`)!.click());
  setValue(q(`${prefix}-rationale`) as HTMLElement, "The numbers I entered support this call.");
  act(() => q(`${prefix}-review-in-14`)!.click());
  const record = q(`${prefix}-record`) as HTMLButtonElement;
  expect(record.disabled, "the desk should be recordable once every answer is given").toBe(false);
  await act(async () => {
    record.click();
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(q(`${prefix}-recorded`), "the decision was not recorded").not.toBeNull();
}

beforeEach(() => {
  requests.length = 0;
  h.search = "propertyId=7";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("creative_finance — the terms desk calls POST /api/creative-finance/decide", () => {
  const P = "underwrite-creative-finance";
  const typed: Record<string, string> = {
    wrapPriceCents: "200000",
    downPaymentCents: "20000",
    wrapRatePct: "8",
    wrapTermMonths: "360",
    balloonMonths: "60",
    subjectToBalanceCents: "120000",
    subjectToPaymentCents: "800",
    subjectToRatePct: "4",
    subjectToTermMonths: "300",
  };

  it("previews on the creative_finance_terms engine and records the same terms under `terms` only", async () => {
    await render(React.createElement(CreativeFinanceTermsPage));
    expect(q(`${P}-property`)?.getAttribute("data-value")).toBe("7");
    for (const f of CREATIVE_FINANCE_TERMS_FIELDS) setValue(q(`${P}-field-${f.key}`) as HTMLElement, typed[f.key]);
    await settle();
    const previews = requests.filter((r) => r.url === "/api/scenarios/preview");
    expect(previews.length).toBeGreaterThan(0);
    expect(previews.at(-1)!.body.engineId).toBe("creative_finance_terms");
    await recordDecision(P, "finance");

    const decides = requests.filter((r) => r.url === "/api/creative-finance/decide");
    expect(decides).toHaveLength(1);
    const body = decides[0].body;
    // The figures frozen are exactly the figures previewed — in cents/points/months.
    expect(body.terms).toEqual(previews.at(-1)!.body.inputs);
    expect(body.terms).toEqual({
      wrapPriceCents: 20_000_000,
      downPaymentCents: 2_000_000,
      wrapRatePct: 8,
      wrapTermMonths: 360,
      balloonMonths: 60,
      subjectToBalanceCents: 12_000_000,
      subjectToPaymentCents: 80_000,
      subjectToRatePct: 4,
      subjectToTermMonths: 300,
    });
    // The route omits `inputs`; sending it would be a second, unread copy.
    expect("inputs" in body).toBe(false);
    expect(body.propertyId).toBe(7);
    expect(body.kind).toBe("finance");
    expect(typeof body.reviewDueAt).toBe("string");

    const writes = requests.filter((r) => r.method !== "GET").map((r) => r.url);
    expect(new Set(writes)).toEqual(new Set(["/api/scenarios/preview", "/api/creative-finance/decide"]));

    // The real route accepts the desk's body and freezes exactly its terms.
    expect(await replay("/api/creative-finance/decide", body)).toEqual(body.terms);
  });

  it("every term the route requires is a required field — none defaulted", () => {
    expect(CREATIVE_FINANCE_TERMS_FIELDS.map((f) => f.key).sort()).toEqual(Object.keys(typed).sort());
    expect(CREATIVE_FINANCE_TERMS_FIELDS.filter((f) => f.optional)).toEqual([]);
  });
});

describe("agent_investor — the own-book desk calls POST /api/agent-investor/own-book/decide", () => {
  const P = "underwrite-agent-own-book";

  it("derives compCount from the comps typed and sends identical inputs to preview and decision", async () => {
    await render(React.createElement(AgentOwnBookPage));
    setValue(q(`${P}-field-askingPriceCents`) as HTMLElement, "250000");
    setValue(q(`${P}-field-targetMarginPct`) as HTMLElement, "20");
    setValue(q(`${P}-field-comp1SalePriceCents`) as HTMLElement, "300000");
    setValue(q(`${P}-field-comp2SalePriceCents`) as HTMLElement, "320000");
    await settle();
    const previews = requests.filter((r) => r.url === "/api/scenarios/preview");
    expect(previews.length).toBeGreaterThan(0);
    expect(previews.at(-1)!.body.engineId).toBe("agent_own_book_valuation");
    expect(previews.at(-1)!.body.inputs).toEqual({
      askingPriceCents: 25_000_000,
      targetMarginPct: 20,
      comp1SalePriceCents: 30_000_000,
      comp2SalePriceCents: 32_000_000,
      compCount: 2,
    });
    await recordDecision(P, "acquire");

    const decides = requests.filter((r) => r.url === "/api/agent-investor/own-book/decide");
    expect(decides).toHaveLength(1);
    expect(decides[0].body.inputs).toEqual(previews.at(-1)!.body.inputs);
    expect(decides[0].body.kind).toBe("acquire");
    expect(decides[0].body.propertyId).toBe(7);

    const writes = requests.filter((r) => r.method !== "GET").map((r) => r.url);
    expect(new Set(writes)).toEqual(new Set(["/api/scenarios/preview", "/api/agent-investor/own-book/decide"]));

    // The real route accepts the desk's body and freezes exactly its inputs.
    expect(await replay("/api/agent-investor/own-book/decide", decides[0].body)).toEqual(decides[0].body.inputs);
  });

  it("compCount is the highest comp typed; a gap is passed through for the engine to refuse", () => {
    expect(withCompCount({ askingPriceCents: 1 })).toEqual({ askingPriceCents: 1 });
    expect(withCompCount({ comp1SalePriceCents: 5 })).toEqual({ comp1SalePriceCents: 5, compCount: 1 });
    expect(withCompCount({ comp3SalePriceCents: 5 })).toEqual({ comp3SalePriceCents: 5, compCount: 3 });
    // A stray compCount is replaced by the derived one, never trusted.
    expect(withCompCount({ compCount: 9, comp2SalePriceCents: 5 })).toEqual({ comp2SalePriceCents: 5, compCount: 2 });
  });

  it("the form never offers compCount as a typed field", () => {
    expect(AGENT_OWN_BOOK_VALUATION_FIELDS.map((f) => f.key)).not.toContain("compCount");
  });
});

describe("placement — a child behind an existing door, routed once", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const read = (p: string) => stripComments(fs.readFileSync(path.join(ROOT, p), "utf8"));
  const sidebar = read("client/src/components/layout-sidebar.tsx");
  const app = read("client/src/App.tsx");

  const moduleBlock = (id: string, nextId: string) => {
    const start = sidebar.indexOf(`id: "${id}"`);
    const end = sidebar.indexOf(`id: "${nextId}"`, start);
    expect(start, id).toBeGreaterThan(-1);
    expect(end, nextId).toBeGreaterThan(start);
    return sidebar.slice(start, end);
  };

  it("the terms desk is a child of the creative_finance-gated module", () => {
    const block = moduleBlock("creative-finance", "money");
    expect(block).toMatch(/businessTypeOnly:\s*\["creative_finance"\]/);
    expect(block.split("\n").some((l) => l.includes('href: "/creative-finance/terms"'))).toBe(true);
    expect(sidebar.split('href: "/creative-finance/terms"').length - 1).toBe(1);
  });

  it("the own-book desk is a Deals child gated to agent_investor alone", () => {
    const block = moduleBlock("deals", "notes");
    const child = block.split("\n").find((l) => l.includes('href: "/agent-investor/own-book"'));
    expect(child, "the desk is not a child of the Deals module").toBeDefined();
    expect(child).toMatch(/businessTypeOnly:\s*\["agent_investor"\]\s*}/);
    expect(sidebar.split('href: "/agent-investor/own-book"').length - 1).toBe(1);
  });

  it.each(["/creative-finance/terms", "/agent-investor/own-book"])("%s is routed in App.tsx exactly once", (p) => {
    expect(app.split(`path="${p}"`).length - 1).toBe(1);
  });
});
