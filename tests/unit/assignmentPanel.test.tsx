// @vitest-environment jsdom
/**
 * W6.1 — AssignmentPanel gating + flow-state rendering.
 *
 * The panel is the first client surface on the contract-assignments
 * backend; these tests pin the parts that would silently break the
 * wholesale promise:
 *
 *   1. persona gate: hidden for a non-wholesaler org with no records,
 *      visible for wholesalers, and visible for ANY org when assignment
 *      records exist (data never hidden by a persona toggle);
 *   2. the empty state renders the create form (buyer + fee + date);
 *   3. an active draft renders the fee in dollars + the generate action;
 *   4. a signed assignment reads as executed revenue.
 *
 * Mounted via react-dom/client + QueryClientProvider with a global fetch
 * mock (repo pattern — see statementsPanel.test.tsx; no @testing-library).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { AssignmentPanel } from "../../client/src/components/deals/AssignmentPanel";

// 2026-12-31: the account shape is the real one, onboardingData.businessType. The old
// fixture put the type in `settings`, where nothing writes it, so the panel passed here
// while no wholesaler ever saw it.
const state = {
  businessType: "residential_wholesaler" as string | null,
  assignments: [] as any[],
  docStatus: "draft",
  /** The assignments read fails. */
  assignmentsFail: false,
  /** What PATCH answers: null applies the patch, as the server does. */
  patchRefusal: null as string | null,
  writes: [] as Array<{ method: string; url: string; body: any }>,
};

const LINKS = [{ signerId: "s-1", name: "Cash Buyer LLC", email: "b@example.com", role: "assignee", url: "https://app.test/sign/9?s=s-1&t=x" }];

function fetchMock(url: string, init?: RequestInit): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  const method = init?.method ?? "GET";
  if (method !== "GET") {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    state.writes.push({ method, url: url.replace(/^https?:\/\/[^/]+/, ""), body });
    if (url.endsWith("/signing-links")) return json({ signingLinks: LINKS });
    if (method === "PATCH") {
      if (state.patchRefusal) return json({ error: "CONFLICT", message: state.patchRefusal, statusCode: 409 }, 409);
      const id = Number(url.split("/").pop());
      state.assignments = state.assignments.map((a) => (a.id === id ? { ...a, ...body } : a));
      return json({ ...state.assignments.find((a) => a.id === id), documentOutcome: "withdrawn" });
    }
  }
  if (url.includes("/api/organization")) {
    return json({ id: 1, name: "Test Org", onboardingData: { businessType: state.businessType }, settings: {} });
  }
  if (url.includes("/assignments")) {
    return state.assignmentsFail ? json({ error: "INTERNAL", message: "Something broke", statusCode: 500 }, 500) : json(state.assignments);
  }
  if (url.includes("/api/generated-documents/")) return json({ id: 9, status: state.docStatus });
  return json([]);
}

function wrap(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client }, node);
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.businessType = "residential_wholesaler";
  state.assignments = [];
  state.assignmentsFail = false;
  state.docStatus = "draft";
  state.patchRefusal = null;
  state.writes = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetchMock(String(input), init)));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount(dealId = 5, deal: { dealStatus?: string; propertyStatus?: string } = {}) {
  await act(async () => {
    root.render(wrap(React.createElement(AssignmentPanel, { dealId, propertyId: 3, ...deal })));
  });
  await flush();
  await flush(); // the document is read only once its assignment is known
}

describe("AssignmentPanel — persona gate", () => {
  it("renders for a wholesaler org with no records (the create form)", async () => {
    await mount();
    expect(container.querySelector('[data-testid="assignment-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="input-assignment-buyer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="input-assignment-fee"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="button-create-assignment"]')).not.toBeNull();
  });

  it("is HIDDEN for a non-wholesaler org with no assignment records", async () => {
    state.businessType = "land_flipper";
    await mount();
    expect(container.querySelector('[data-testid="assignment-panel"]')).toBeNull();
  });

  it("stays VISIBLE for a non-wholesaler org when records exist — data is never persona-hidden", async () => {
    state.businessType = "land_flipper";
    state.assignments = [
      { id: 1, dealId: 5, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 750000, status: "draft", generatedDocumentId: null },
    ];
    await mount();
    expect(container.querySelector('[data-testid="assignment-panel"]')).not.toBeNull();
  });
});

describe("AssignmentPanel — a failed read is not an unassigned deal", () => {
  it("says it couldn't load, offers no form, and shows the assignment after a retry", async () => {
    state.assignmentsFail = true;
    await mount();
    expect(container.querySelector('[data-testid="error-state-assignment"]')).not.toBeNull();
    expect(container.textContent).toContain("Couldn't load this deal's assignment");
    expect(container.querySelector('[data-testid="button-create-assignment"]')).toBeNull();

    state.assignmentsFail = false;
    state.assignments = [
      { id: 1, dealId: 5, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 750000, status: "draft", generatedDocumentId: null },
    ];
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="error-state-assignment-retry-button"]')!.click();
    });
    await flush();
    await flush();
    expect(container.textContent).toContain("Cash Buyer LLC");
    expect(container.querySelector('[data-testid="error-state-assignment"]')).toBeNull();
  });
});

describe("AssignmentPanel — earnest money is one click from the deal (W-2)", () => {
  it("links THIS deal's earnest money, filtered to the deal", async () => {
    await mount(5);
    const link = container.querySelector('[data-testid="link-deal-earnest-money"]') as HTMLAnchorElement | null;
    expect(link, "no earnest-money link on the deal's assignment panel").not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/earnest-money?dealId=5");
    expect(link!.textContent).toContain("Earnest money");
  });
});

describe("AssignmentPanel — flow states", () => {
  it("an active draft shows the REAL fee in dollars and the generate action", async () => {
    state.assignments = [
      { id: 1, dealId: 5, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 750000, status: "draft", generatedDocumentId: null },
    ];
    await mount();
    expect(container.textContent).toContain("$7,500 fee");
    expect(container.textContent).toContain("Cash Buyer LLC");
    expect(container.querySelector('[data-testid="button-generate-assignment-doc"]')).not.toBeNull();
    // A draft can still be cancelled.
    expect(container.querySelector('[data-testid="button-cancel-assignment"]')).not.toBeNull();
  });

  // 2026-12-23: this pinned "no Cancel once signed", which left a wholesaler
  // whose signed buyer backed out unable to enter the next one. A signed
  // assignment now has nothing left to do except be cancelled, until the close.
  it("a signed assignment reads as executed revenue, with nothing left to generate", async () => {
    state.assignments = [
      { id: 1, dealId: 5, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 750000, status: "signed", generatedDocumentId: 9 },
    ];
    await mount();
    expect(container.textContent).toContain("Fully executed");
    expect(container.querySelector('[data-testid="button-generate-assignment-doc"]')).toBeNull();
    expect(container.querySelector('[data-testid="button-cancel-assignment"]')).not.toBeNull();
  });

  it("cancelled records don't count as the active assignment — the create form returns", async () => {
    state.assignments = [
      { id: 1, dealId: 5, endBuyerName: "Ghosted LLC", assignmentFeeCents: 100000, status: "cancelled", generatedDocumentId: null },
    ];
    await mount();
    // Panel visible (records exist) but the flow restarts.
    expect(container.querySelector('[data-testid="assignment-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="button-create-assignment"]')).not.toBeNull();
  });
});

const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
async function click(id: string) {
  const el = byId(id);
  expect(el, `no ${id}`).not.toBeNull();
  await act(async () => el!.click());
  await flush();
}
const assignment = (over: Record<string, unknown> = {}) => ({
  id: 1, dealId: 5, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 750000, status: "sent_for_signature", generatedDocumentId: 9, ...over,
});

describe("AssignmentPanel — a buyer who backs out", () => {
  it("cancels one out for signature after a confirm naming buyer and fee, then takes the next buyer and keeps the old one listed", async () => {
    state.assignments = [assignment()];
    state.docStatus = "pending_signature";
    await mount(5, { dealStatus: "in_escrow", propertyStatus: "under_contract" });
    await click("button-show-signing-links");
    expect(container.querySelector('[aria-label="Copy signing link for Cash Buyer LLC"]')).not.toBeNull();

    await click("button-cancel-assignment");
    expect(byId("confirm-dialog-title")!.textContent).toBe("Cancel the assignment to Cash Buyer LLC ($7,500 fee)?");
    const said = byId("confirm-dialog-description")!.textContent!;
    expect(said).toContain("The signing links stop working.");
    expect(said).toContain("RangeMeridian does not contact Cash Buyer LLC; tell them yourself.");
    expect(state.writes.filter((w) => w.method === "PATCH"), "nothing is written before the confirm").toEqual([]);

    await click("button-confirm-action");
    expect(state.writes.filter((w) => w.method === "PATCH")).toEqual([{ method: "PATCH", url: "/api/deals/5/assignments/1", body: { status: "cancelled" } }]);
    expect((byId("input-assignment-buyer") as HTMLInputElement).value).toBe("");
    expect(byId("cancelled-assignments")!.textContent).toContain("Cash Buyer LLC · $7,500 fee");

    // The next buyer is never shown the old buyer's links.
    state.assignments = [...state.assignments, assignment({ id: 2, endBuyerName: "Second Buyer", status: "doc_generated", generatedDocumentId: 10 })];
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(5, { dealStatus: "in_escrow" });
    expect(container.textContent).toContain("→ Second Buyer");
    expect(container.querySelector('[aria-label^="Copy signing link"]')).toBeNull();
  });

  it.each([
    ["signed", "signed", "cancelling here does not undo what was signed"],
    ["sent_for_signature", "partially_signed", "Someone has already signed, and what they signed stays on file"],
    ["sent_for_signature", "draft", "A document you sent or signed outside RangeMeridian is not withdrawn"],
  ])("assignment %s, document %s: the confirm says what becomes of the document", async (status, docStatus, words) => {
    state.assignments = [assignment({ status })];
    state.docStatus = docStatus;
    await mount(5, { dealStatus: "in_escrow" });
    await click("button-cancel-assignment");
    expect(byId("confirm-dialog-description")!.textContent).toContain(words);
  });

  it("a refused cancel leaves the assignment as it was, still cancellable", async () => {
    state.assignments = [assignment({ status: "signed" })];
    state.docStatus = "signed";
    state.patchRefusal = "This deal is closed, so its assignment can't be cancelled or changed.";
    await mount(5, { dealStatus: "in_escrow" });
    await click("button-cancel-assignment");
    await click("button-confirm-action");
    expect(container.textContent).toContain("→ Cash Buyer LLC");
    expect(byId("cancelled-assignments")).toBeNull();
    expect(byId("button-cancel-assignment")).not.toBeNull();
  });
});

describe("AssignmentPanel — signing links after leaving the page", () => {
  it("asks the server for the same links again, and only when asked", async () => {
    state.assignments = [assignment()];
    state.docStatus = "pending_signature";
    await mount();
    expect(state.writes).toEqual([]);
    await click("button-show-signing-links");
    expect(state.writes).toEqual([{ method: "POST", url: "/api/generated-documents/9/signing-links", body: undefined }]);
    expect(container.querySelector('[aria-label="Copy signing link for Cash Buyer LLC"]')).not.toBeNull();
    expect(byId("button-show-signing-links")).toBeNull();
  });

  it.each(["signed", "draft"])("offers none for a document that is %s", async (docStatus) => {
    state.assignments = [assignment()];
    state.docStatus = docStatus;
    await mount();
    expect(byId("button-show-signing-links")).toBeNull();
  });
});

describe("AssignmentPanel — once the deal is closed", () => {
  it.each(["draft", "sent_for_signature", "signed"])("a %s assignment has no Cancel", async (status) => {
    state.assignments = [assignment({ status })];
    await mount(5, { dealStatus: "closed", propertyStatus: "prospect" });
    expect(byId("assignment-panel")).not.toBeNull();
    expect(byId("button-cancel-assignment")).toBeNull();
  });

  it("says who took it, and never denies a title the parcel's record shows", async () => {
    state.assignments = [assignment({ status: "signed" })];
    await mount(5, { dealStatus: "closed", propertyStatus: "prospect" });
    expect(byId("assignment-closed-outcome")!.textContent).toBe("Assigned to Cash Buyer LLC; you did not take title.");
    await mount(5, { dealStatus: "closed", propertyStatus: "owned" });
    expect(byId("assignment-closed-outcome")!.textContent).toContain("the parcel is marked Owned");
    expect(byId("assignment-closed-outcome")!.textContent).not.toContain("did not take title");
    await mount(5, { dealStatus: "in_escrow", propertyStatus: "under_contract" });
    expect(byId("assignment-closed-outcome")).toBeNull();
  });
});
