// @vitest-environment jsdom
/**
 * A contract that no longer says what its deal says: the mark where documents
 * are listed, the offer to withdraw one that is out after the deal or the
 * seller is corrected, and the question before old details are sent. Real
 * pages; the server's half is contractMatchesDeal.realdb.test.ts.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { navigate } from "wouter/use-browser-location";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => [] as { title?: string }[]);
vi.mock("@/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); return { id: "1", dismiss() {}, update() {} }; };
  return { toast, useToast: () => ({ toast, toasts: [], dismiss() {} }) };
});
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true, isFounder: false }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
const none = vi.hoisted(() => () => null);
vi.mock("@/components/pax-context-button", () => ({ PaxContextButton: none }));
vi.mock("@/components/leads/LeadQualityDistribution", () => ({ LeadQualityDistribution: none }));
vi.mock("@/components/deals/DealNextAction", () => ({ DealNextAction: none }));
vi.mock("@/components/deals/SellerFollowUpsPanel", () => ({ SellerFollowUpsPanel: none }));
vi.mock("@/components/deals/CmaPanel", () => ({ CmaPanel: none }));
vi.mock("@/components/deals/AgencyDisclosurePanel", () => ({ AgencyDisclosurePanel: none }));
vi.mock("@/components/deals/FraudCheckPanel", () => ({ FraudCheckPanel: none }));
vi.mock("@/components/documents-panel", () => ({ DocumentsPanel: none }));
vi.mock("@/components/leads/LeadPhotos", () => ({ LeadPhotos: none }));
vi.mock("@/components/leads/LeadDocuments", () => ({ LeadDocuments: none }));
vi.mock("@/components/custom-fields", () => ({ CustomFieldValuesEditor: none }));
vi.mock("@/components/deal-calculator", () => ({ DealCalculator: none }));
vi.mock("@/components/activity-timeline", () => ({ ActivityTimeline: none }));
vi.mock("@/components/carry-note-dialog", () => ({ CarryNoteDialog: none }));
// jsdom can't open a Radix menu; its items are drawn in place.
vi.mock("@/components/ui/dropdown-menu", () => {
  const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Item = ({ children, onClick, "data-testid": id }: { children?: React.ReactNode; onClick?: () => void; "data-testid"?: string }) => (
    <button type="button" onClick={onClick} data-testid={id}>{children}</button>
  );
  return {
    DropdownMenu: Plain, DropdownMenuTrigger: Plain, DropdownMenuContent: Plain, DropdownMenuLabel: Plain, DropdownMenuGroup: Plain,
    DropdownMenuPortal: Plain, DropdownMenuSub: Plain, DropdownMenuSubTrigger: Plain, DropdownMenuSubContent: Plain, DropdownMenuRadioGroup: Plain,
    DropdownMenuSeparator: none, DropdownMenuShortcut: Plain, DropdownMenuItem: Item, DropdownMenuCheckboxItem: Item, DropdownMenuRadioItem: Item,
  };
});

import { AssignmentPanel } from "@/components/deals/AssignmentPanel";
import { ContractReviewDialog } from "@/components/deals/ContractReviewDialog";
import { DealDetailContent } from "@/components/deal-detail-content";
import { LeadDetailContent } from "@/components/lead-detail-content";
import { RequestSignaturesDialog } from "@/components/request-signatures-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryClient } from "@/lib/queryClient";
import DocumentsPage from "@/pages/documents";
import LeadsPage from "@/pages/leads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PRICE = "This contract says $50,000. The deal now says $45,000.";
const NAME = "This contract names John Smth as the seller. The deal now says John Smith.";
const doc = (id: number, status: string, changedTerms?: string[]) => ({
  id, organizationId: 1, dealId: 41, name: `Agreement ${id}`, type: "purchase_agreement", status, content: "x", changedTerms,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: "2026-12-01T00:00:00Z", signers: [],
});
const deal = { id: 41, organizationId: 1, type: "acquisition", status: "in_escrow", propertyId: 7, offerAmount: "50000", acceptedAmount: "50000", closingDate: null, createdAt: "2026-12-01T00:00:00Z", property: { id: 7, status: "under_contract" } };
const lead = { id: 1, organizationId: 1, type: "seller", firstName: "John", lastName: "Smth", email: "john@example.test", phone: "(512) 555-0100", status: "new", tcpaConsent: false, doNotContact: false, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };

let root: Root;
let documents: ReturnType<typeof doc>[];
let sent: { method: string; url: string; body: Record<string, unknown> }[];
/** What the server does on a write, besides answering. */
let onWrite: (url: string) => void;
/** The server asks first, unless it is told to send it as written. */
let changedTerms: string[] | null;
let calledOff: boolean;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flush = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const tid = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const until = async (ready: () => unknown, what: string) => {
  for (let i = 0; i < 200 && !ready(); i++) await flush(25);
  expect(ready(), what).toBeTruthy();
};
const click = async (id: string) => {
  await until(() => tid(id), `${id} on the page`);
  await act(async () => { tid(id)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); tid(id)!.click(); });
  await flush();
};
const type = async (box: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const show = async (ui: React.ReactElement) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>));
  await flush();
};

beforeEach(() => {
  toasts.length = 0;
  sent = [];
  documents = [];
  onWrite = () => {};
  changedTerms = null;
  calledOff = false;
  queryClient.clear();
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sent.push({ method, url, body });
      if (url.endsWith("/request-signature")) {
        if (changedTerms && !body.sendAsWritten) return json({ error: "CONFLICT", message: "Nothing was sent.", statusCode: 409, details: { code: "CONTRACT_DIFFERS_FROM_DEAL", changedTerms, ...(calledOff && { calledOff }) } }, 409);
        return json({ signingLinks: [{ signerId: "s1", name: "John", email: "john@example.test", role: "seller", url: "https://example.test/s1" }] });
      }
      onWrite(url);
      if (url.endsWith("/contract")) return json({ document: doc(7, "draft"), sent: false, signerRoles: [], nextStep: { note: "Saved." } }, 201);
      return json(url.includes("/api/leads") ? lead : deal);
    }
    if (url.startsWith("/api/me/permissions")) return json({ role: "owner", permissions: {} });
    if (url.startsWith("/api/documents/overview")) return json({ templates: [], documents, packages: [], generatedAt: "2026-12-31T00:00:00Z" });
    if (url.startsWith("/api/generated-documents?")) return json(documents);
    if (url.startsWith("/api/generated-documents/")) return json(documents[0]);
    if (url.includes("/contract-preview")) {
      return json({
        kind: "purchase_agreement", documentType: "purchase_agreement", name: "Agreement", state: "TX", stateName: "Texas", content: "<p>words</p>", contentHash: "abc", advisories: [], disclaimer: "", sent: false, hardStop: "legal_signing",
        stateRequirements: { deedType: "", notaryRequired: false, witnessCount: 0, recordingOffice: "", transferTaxNotes: "", attorneyStateForClosing: false, practiceNotes: "" },
        signerRoles: [{ role: "seller", name: "John Smth", email: "john@example.test" }],
      });
    }
    if (url.endsWith("/assignments")) return json([{ id: 3, dealId: 41, status: "doc_generated", endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, generatedDocumentId: 7 }]);
    if (url.startsWith("/api/deals/41/")) return json({ message: "off the subject" }, 500);
    if (url.startsWith("/api/organization")) return json({ id: 1, name: "Org", onboardingData: { businessType: "residential_wholesaler" }, settings: {} });
    if (/^\/api\/leads(\/paginated)?(\?|$)/.test(url)) return json({ data: [lead], total: 1, hasMore: false, nextCursor: null });
    return json([]);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  navigate("/");
});

describe("the mark", () => {
  it("is on the Documents page, on the document it is about", async () => {
    documents = [doc(7, "draft", [PRICE, NAME]), doc(8, "signed")];
    navigate("/documents");
    await show(<DocumentsPage />);
    await click("tab-documents");
    await until(() => tid("document-changed-terms-7"), "the mark");
    expect(tid("document-changed-terms-7")!.textContent).toBe(`${PRICE} ${NAME}`);
    expect(tid("document-changed-terms-8")).toBeNull();
  });

  it("is on the deal's Documents tab, for its agreements and its assignment", async () => {
    documents = [doc(7, "draft", [PRICE])];
    await show(<DealDetailContent deal={deal as never} />);
    await click("tab-deal-documents");
    await until(() => tid("deal-purchase-agreement-7"), "the agreement");
    expect(tid("deal-purchase-agreement-7")!.textContent).toContain(PRICE);
    await until(() => tid("assignment-panel")?.textContent?.includes(PRICE), "the mark on the assignment");
  });
});

describe("after a correction", () => {
  it("a new price on the deal offers to withdraw the contract that is out, and withdraws nothing", async () => {
    documents = [doc(7, "pending_signature"), doc(8, "draft")];
    onWrite = () => { documents = [doc(7, "pending_signature", [PRICE]), doc(8, "draft", [PRICE])]; };
    await show(<DealDetailContent deal={deal as never} />);
    await click("tab-deal-details");
    expect(tid("contracts-to-withdraw")).toBeNull();
    await type(tid<HTMLInputElement>("input-deal-acceptedAmount")!, "45000");
    await click("button-save-deal-terms");
    await until(() => tid("contracts-to-withdraw"), "the offer");
    const offer = tid("contracts-to-withdraw")!;
    expect(offer.textContent).toContain(PRICE);
    expect(offer.textContent).toContain("Agreement 7");
    expect(offer.textContent).not.toContain("Agreement 8");
    expect(offer.querySelector('[data-testid="button-withdraw-document-7"]')).not.toBeNull();
    expect(sent.map((s) => s.method)).toEqual(["PUT"]);
  });

  it("a corrected seller name on the leads page offers the same", async () => {
    documents = [doc(7, "pending_signature")];
    navigate("/leads");
    await show(<LeadsPage />);
    const rename = async (name: string) => {
      await click(tid("button-edit-lead-mobile-1") ? "button-edit-lead-mobile-1" : "button-edit-lead-1");
      await until(() => tid("input-last-name"), "the name box");
      await type(tid<HTMLInputElement>("input-last-name")!, name);
      await click("button-submit-lead");
      await until(() => !tid("input-last-name"), "the form closed");
    };
    await rename("Smyth");
    expect(tid("contracts-to-withdraw")).toBeNull();
    // Corrected again: the answer from a moment ago is not kept.
    onWrite = () => { documents = [doc(7, "pending_signature", [NAME])]; };
    await rename("Smith");
    await until(() => tid("contracts-to-withdraw"), "the offer");
    expect(tid("contracts-to-withdraw")!.textContent).toContain(NAME);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/api/generated-documents?sellerId=1"))).toBe(true);
    expect(sent.filter((s) => s.url.includes("withdraw"))).toEqual([]);
  });

  it("the lead's own page shows it, and says when it couldn't check", async () => {
    documents = [doc(7, "partially_signed", [NAME])];
    await show(<LeadDetailContent lead={lead as never} />);
    await until(() => tid("contracts-to-withdraw"), "the offer");
    queryClient.clear();
    act(() => root.unmount());
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => (String(url).includes("generated-documents") ? json({ message: "no" }, 403) : answer(url, init)));
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await show(<LeadDetailContent lead={lead as never} />);
    await until(() => tid("contracts-to-withdraw-error"), "the error");
  });
});

describe("sending a draft with old details", () => {
  const screens: [string, () => Promise<void>][] = [
    ["the Documents page's dialog", async () => {
      await show(<RequestSignaturesDialog open onOpenChange={() => {}} documentId={7} documentName="Agreement 7" defaultSigners={[{ name: "John", email: "john@example.test", role: "seller" }]} />);
      await act(async () => [...document.querySelectorAll("button")].find((b) => /signing links|request signatures|send/i.test(b.textContent ?? ""))!.click());
    }],
    ["the contract review", async () => {
      await show(<ContractReviewDialog dealId={41} dealLabel="Lot" onClose={() => {}} />);
      await click("checkbox-confirm-review");
      await click("button-create-contract");
      await click("button-send-for-signature");
    }],
    ["the assignment panel", async () => {
      documents = [doc(7, "draft")];
      await show(<AssignmentPanel dealId={41} propertyId={7} />);
      await until(() => tid("input-assignment-buyer-email"), "the email box");
      await type(tid<HTMLInputElement>("input-assignment-buyer-email")!, "buyer@example.test");
      await click("button-send-assignment-signature");
    }],
  ];
  const sends = () => sent.filter((s) => s.url.endsWith("/request-signature")).map((s) => s.body.sendAsWritten);

  it.each(screens)("%s asks, and sends it as written only on a yes", async (_name, open) => {
    changedTerms = [PRICE];
    await open();
    await until(() => tid("confirm-dialog-description"), "the question");
    expect(tid("confirm-dialog-description")!.textContent).toContain(PRICE);
    expect(tid("confirm-dialog-description")!.textContent).toContain("Nothing was sent.");
    expect(sends()).toEqual([undefined]);
    expect(toasts.filter((t) => /couldn't/i.test(t.title ?? ""))).toEqual([]);
    await click("button-confirm-action");
    await until(() => sends().length === 2, "the second send");
    expect(sends()).toEqual([undefined, true]);
    expect(tid("confirm-dialog-description")).toBeNull();
  });

  it("says the deal was called off, and doesn't say to make a new one from it", async () => {
    changedTerms = ["This deal was called off."];
    calledOff = true;
    await screens[0][1]();
    await until(() => tid("confirm-dialog-description"), "the question");
    expect(tid("confirm-dialog-title")!.textContent).toBe("Send it even though the deal was called off?");
    expect(tid("confirm-dialog-description")!.textContent).toBe("This deal was called off. Nothing was sent. Send it only if it still needs to be signed.");
    await click("button-confirm-action");
    await until(() => sends().length === 2, "the second send");
    expect(sends()).toEqual([undefined, true]);
  });

  it("No sends nothing", async () => {
    changedTerms = [PRICE];
    await screens[0][1]();
    await click("button-confirm-cancel");
    expect(tid("confirm-dialog-description")).toBeNull();
    expect(sends()).toEqual([undefined]);
  });
});
