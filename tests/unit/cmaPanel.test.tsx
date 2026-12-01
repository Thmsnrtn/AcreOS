// @vitest-environment jsdom
/**
 * CmaPanel — the CMA gate-open slice (RW-P12 W-10 + W-13 + AI-F1; decided
 * 2026-11-29, recommend-proceed §3).
 *
 * Pinned:
 *   1. the panel is NOT persona-gated — it renders for any org (the server is
 *      the gate: every residential business type is served, the rest 404);
 *   2. the AI-F1 sentence ("This is an estimate, not an appraisal or a broker
 *      price opinion") is on the surface in the pre-run AND result states —
 *      the fence that rides with the widening;
 *   3. nothing is fetched until the operator runs the CMA (paid/BYO lookup);
 *   4. the server gate itself: routes-deals.ts refuses non-residential types
 *      via isResidentialBusinessType, not the old agent_investor equality.
 *
 * Same harness as agencyDisclosurePanel.test.tsx: react-dom createRoot, a
 * per-test QueryClient, apiRequest mocked.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({
  request: vi.fn(),
}));
vi.mock("../../client/src/lib/queryClient", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: h.request,
}));

import { CmaPanel } from "../../client/src/components/deals/CmaPanel";

const ROOT = path.resolve(__dirname, "../..");
const PATH = "/api/deals/42/cma";
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const AI_F1 = "This is an estimate, not an appraisal or a broker price opinion.";

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CmaPanel dealId={42} />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

describe("panel ungating + AI-F1 fence", () => {
  it("renders pre-run with the AI-F1 sentence and fetches nothing until run", async () => {
    await mount();
    expect(byId("cma-panel")).not.toBeNull();
    expect(byId("button-run-cma")).not.toBeNull();
    expect(byId("cma-not-an-appraisal")?.textContent).toBe(AI_F1);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("after a run, the result state still carries the AI-F1 sentence", async () => {
    h.request.mockResolvedValue(
      ok({
        status: "ok",
        comps: [],
        valuation: null,
        subject: { propertyId: 7, address: "1 Main St", city: "Austin", state: "TX", zip: "78701", latitude: null, longitude: null },
        credentialSource: "organization",
        provenance: "Sold comparables and AVM from ATTOM Data via the residential seam.",
      }),
    );
    await mount();
    await act(async () => byId("button-run-cma")!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.request).toHaveBeenCalledWith("GET", PATH);
    expect(byId("cma-not-an-appraisal")?.textContent).toBe(AI_F1);
  });

  it("the honest unavailable state also carries the AI-F1 sentence", async () => {
    h.request.mockResolvedValue(
      ok({
        status: "unavailable",
        reason: "attom_not_connected",
        message: "Connect ATTOM to run a CMA.",
        comps: [],
        valuation: null,
        subject: null,
      }),
    );
    await mount();
    await act(async () => byId("button-run-cma")!.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(byId("cma-unavailable")).not.toBeNull();
    expect(byId("cma-not-an-appraisal")?.textContent).toBe(AI_F1);
  });
});

describe("server gate (source-pinned)", () => {
  it("the CMA route gates on isResidentialBusinessType, not agent_investor equality", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-deals.ts"), "utf8"));
    const gate = src.slice(src.indexOf('"/api/deals/:id/cma"'), src.indexOf('"/api/deals/:id/cma"') + 1600);
    expect(gate).toContain("isResidentialBusinessType(businessType)");
    expect(gate).not.toContain('businessType !== "agent_investor"');
  });
});
