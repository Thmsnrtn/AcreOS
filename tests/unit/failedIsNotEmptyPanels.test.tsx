// @vitest-environment jsdom
/**
 * FAILED IS NOT EMPTY, for the smaller panels. When a read failed, each of
 * these told the customer there was nothing: "All leads have TCPA consent",
 * "All caught up!", "Purchase a number", every auto-delete switch off.
 *
 * Each one is checked three ways through the real component and the app's own
 * request code: the read fails (says so, no empty claim), the retry works (the
 * empty state comes back), and the read finds nothing (the empty state, no error).
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../client/src/lib/queryClient";
import { AbTestManager } from "../../client/src/components/ab-test-manager";
import { AbTestsContent } from "../../client/src/components/ab-tests-content";
import { ActivityContent } from "../../client/src/components/activity-content";
import { CampaignVariantsPanel } from "../../client/src/components/campaign-variants-panel";
import { ComplianceSettings } from "../../client/src/components/compliance-settings";
import { CustomFieldsManager, CustomFieldValuesEditor } from "../../client/src/components/custom-fields";
import { FocusList } from "../../client/src/components/focus-list";
import { MailSettingsContent } from "../../client/src/components/mail-settings-content";
import { NoteAssignmentsCard } from "../../client/src/components/note-assignments-card";
import { NotificationCenter } from "../../client/src/components/notification-center";
import { ArvCalculator } from "../../client/src/components/parcels/arv-calculator";
import { PaxMemoryPanel } from "../../client/src/components/pax-memory-panel";
import { PhoneNumbersSettings } from "../../client/src/components/phone-numbers-settings";
import { SkipTracePanel } from "../../client/src/components/skip-trace-panel";
import OffersPage from "../../client/src/pages/offers";
import { PrivacyDataRights } from "../../client/src/pages/privacy-settings";
import QuietTitlePage from "../../client/src/pages/quiet-title";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/components/notification-stack", () => ({ NotificationStack: () => null }));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Panel {
  name: string;
  element: React.ReactElement;
  /** The read that fails. */
  url: RegExp;
  /** What the server answers when there is nothing. */
  nothing: unknown;
  /** Other answers the panel needs. */
  others?: Array<[RegExp, unknown]>;
  errorId: string;
  /** Said only when the read worked and found nothing. */
  emptyText: string | RegExp;
  /** Clicked first to bring the panel on screen. */
  open?: string;
}

const campaign = { id: 4, name: "Spring", type: "email", status: "draft" } as never;
const lead = { id: 7, firstName: "Ada", lastName: "Byron" } as never;
const field = { id: 1, organizationId: 1, entityType: "lead", fieldName: "gate_code", fieldLabel: "Gate code", fieldType: "text", options: null, isRequired: false, displayOrder: 0 };
const noPolicies = Object.fromEntries(["leads", "closedDeals", "auditLogs", "communications"].map((k) => [k, { enabled: false, retentionDays: 365 }]));

const PANELS: Panel[] = [
  { name: "audit log", element: <ComplianceSettings />, url: /\/api\/audit-log/, nothing: { logs: [], total: 0 }, errorId: "error-state-audit-log", emptyText: "No audit log entries found" },
  { name: "leads that need consent", element: <ComplianceSettings />, open: "button-tab-tcpa", url: /tcpa\/no-consent/, nothing: [], others: [[/tcpa\/stats/, { total: 0, withConsent: 0, withoutConsent: 0, optedOut: 0 }]], errorId: "error-state-no-consent", emptyText: "All leads have TCPA consent" },
  { name: "consent counts", element: <ComplianceSettings />, open: "button-tab-tcpa", url: /tcpa\/stats/, nothing: { total: 0, withConsent: 0, withoutConsent: 0, optedOut: 0 }, others: [[/tcpa\/no-consent/, []]], errorId: "error-state-tcpa-stats", emptyText: /Total leads/i },
  { name: "what is set to be deleted", element: <ComplianceSettings />, open: "button-tab-retention", url: /retention-policies/, nothing: noPolicies, errorId: "error-state-retention", emptyText: "Auto-delete dead leads" },
  { name: "skip trace", element: <SkipTracePanel lead={lead} />, url: /\/api\/skip-traces\/lead\/7/, nothing: null, errorId: "error-state-skip-trace", emptyText: "Run Skip Trace" },
  { name: "today's follow-ups", element: <FocusList />, url: /\/api\/leads\/focus/, nothing: [], errorId: "error-state-focus-list", emptyText: "All caught up" },
  { name: "note assignments", element: <NoteAssignmentsCard noteId="n1" noteNumber="N-1" />, url: /\/api\/notes\/n1\/assignments/, nothing: { assignments: [] }, errorId: "error-state-note-assignments", emptyText: "No assignments issued" },
  { name: "notifications", element: <NotificationCenter />, open: "button-notifications", url: /\/api\/notifications$/, nothing: [], others: [[/notifications\/count/, { count: 0 }]], errorId: "error-state-notifications", emptyText: "all caught up" },
  { name: "saved ARV", element: <ArvCalculator propertyId={3} />, url: /\/api\/parcels\/3\/arv/, nothing: { arv: null }, errorId: "error-state-arv", emptyText: /No ARV|yet/ },
  { name: "activity feed", element: <ActivityContent />, url: /\/api\/activity-feed/, nothing: [], errorId: "error-state-activity", emptyText: /No activity/i },
  { name: "custom field list", element: <CustomFieldsManager />, url: /custom-fields\/definitions/, nothing: [], errorId: "error-state-custom-fields", emptyText: /No custom fields/i },
  { name: "return addresses", element: <MailSettingsContent />, url: /\/api\/mail-identities/, nothing: [], errorId: "error-state-mail-identities", emptyText: /No .*(address|sender|identit)/i },
  { name: "phone numbers", element: <PhoneNumbersSettings />, url: /\/api\/phone-numbers$/, nothing: [], errorId: "error-state-phone-numbers", emptyText: /No phone numbers/i },
  { name: "what Pax remembers", element: <PaxMemoryPanel isOpen onClose={() => {}} orgId={1} />, url: /\/api\/ai\/memory/, nothing: { memories: [], total: 0 }, errorId: "error-state-pax-memory", emptyText: /yet/ },
  { name: "A/B tests page", element: <AbTestsContent />, url: /\/api\/ab-tests$/, nothing: [], errorId: "error-state-ab-tests", emptyText: /No A\/B tests/i },
  // Rewritten 2026-12-31: these two pinned "Create A/B test" and "Add variant",
  // which offered a split no send makes. A campaign with no saved records draws
  // nothing, so the answered read here is one saved record with no sends. The
  // third panel (AbTestHistoryList) was on no page and is gone.
  { name: "a campaign's A/B tests", element: <AbTestManager campaign={campaign} />, url: /\/api\/ab-tests$/, nothing: [{ id: 9, campaignId: 4, name: "Old subject test", variants: [] }], errorId: "error-state-ab-tests", emptyText: "Old subject test" },
  { name: "campaign variants", element: <CampaignVariantsPanel campaign={campaign} />, url: /\/api\/campaigns\/4\/variants/, nothing: [{ id: 3, name: "Version from May", subject: null, body: null }], errorId: "error-state-campaign-variants", emptyText: "Version from May" },
  { name: "quiet-title cases", element: <QuietTitlePage />, url: /\/api\/quiet-title(?!.*(states|counties))/, nothing: { cases: [] }, errorId: "error-state-quiet-title-cases", emptyText: "No quiet-title cases" },
  { name: "offer letters", element: <OffersPage />, url: /\/api\/offer-letters$/, nothing: [], errorId: "error-state-offer-letters", emptyText: "No offer letters" },
  { name: "offer templates", element: <OffersPage />, open: "tab-templates", url: /\/api\/offer-templates$/, nothing: [], errorId: "error-state-offer-templates", emptyText: "No offer templates" },
  { name: "data sharing", element: <PrivacyDataRights variant="section" />, url: /organization\/data-sharing/, nothing: { enabled: false }, others: [[/privacy\/status/, { pendingRequests: [] }]], errorId: "error-state-data-sharing", emptyText: "Contribute my anonymized data" },
];

let failing: RegExp | null = null;
let answers: Array<[RegExp, unknown]> = [];
let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  failing = null;
  answers = [];
  queryClient.clear();
  queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (media: string) => ({ matches: false, media, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (failing?.test(url)) return json({ error: "INTERNAL", message: "Something broke", statusCode: 500 }, 500);
    const hit = answers.find(([test]) => test.test(url));
    return hit ? json(hit[1]) : json([]);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const screenText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

async function show(p: Pick<Panel, "element" | "open">) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{p.element}</QueryClientProvider>));
  await settle();
  if (p.open) {
    const opener = byId(p.open);
    expect(opener, `nothing opens ${p.open}`).not.toBeNull();
    // Tabs open on mouse down, buttons on click.
    await act(async () => {
      opener!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      opener!.click();
    });
    await settle();
  }
}

async function click(id: string) {
  const el = byId(id);
  expect(el, `${id} is not on screen`).not.toBeNull();
  await act(async () => el!.click());
  await settle();
}

describe.each(PANELS)("$name", (p) => {
  const says = typeof p.emptyText === "string" ? expect.stringContaining(p.emptyText) : expect.stringMatching(p.emptyText);

  it("a failed read says so, and a retry brings the panel back", async () => {
    failing = p.url;
    answers = [[p.url, p.nothing], ...(p.others ?? [])];
    await show(p);
    expect(byId(p.errorId)).not.toBeNull();
    expect(screenText().replace(byId(p.errorId)!.textContent!.replace(/\s+/g, " "), "")).not.toEqual(says);

    failing = null;
    await click(`${p.errorId}-retry-button`);
    expect(byId(p.errorId)).toBeNull();
    expect(screenText()).toEqual(says);
  });

  it("a read that finds nothing still shows the empty state", async () => {
    answers = [[p.url, p.nothing], ...(p.others ?? [])];
    await show(p);
    expect(byId(p.errorId)).toBeNull();
    expect(screenText()).toEqual(says);
  });
});

describe("custom fields on a record", () => {
  const editor = { element: <CustomFieldValuesEditor entityType="lead" entityId={7} /> };
  const loaded: Array<[RegExp, unknown]> = [
    [/custom-fields\/definitions/, [field]],
    [/custom-fields\/values\/lead\/7/, [{ definitionId: 1, value: "4411" }]],
  ];

  it.each([["the values", /custom-fields\/values/], ["the fields", /custom-fields\/definitions/]])(
    "no blank boxes to type over when %s couldn't be read",
    async (_what, url) => {
      answers = loaded;
      failing = url;
      await show(editor);
      expect(byId("error-state-custom-field-values")).not.toBeNull();
      expect(document.body.querySelector("input")).toBeNull();

      failing = null;
      await click("error-state-custom-field-values-retry-button");
      expect(document.body.querySelector("input")!.value).toBe("4411");
    },
  );
});

it("open privacy requests that couldn't be read are not shown as none", async () => {
  answers = [[/data-sharing/, { enabled: true }]];
  failing = /privacy\/status/;
  await show({ element: <PrivacyDataRights variant="section" /> });
  expect(byId("error-state-privacy-status")).not.toBeNull();
  expect(byId("switch-data-sharing")!.getAttribute("aria-checked")).toBe("true");
});
