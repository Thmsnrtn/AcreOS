// @vitest-environment jsdom
/**
 * FAILED IS NOT EMPTY, second group: reads whose failure led somewhere worse
 * than a blank panel. "No checklist applied" offered a template that replaces
 * the open items; "Carry this note" offered a loan on a sale that may have one;
 * "Connect your business inbox" was said to people who had connected it.
 *
 * Every row runs three ways through the real screen and the app's own request
 * code: the read fails (it says so and makes no empty claim), the retry brings
 * the screen back, and a read that worked shows no error.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const none = vi.hoisted(() => () => null);
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isLoading: false }) }));
vi.mock("@/hooks/use-realtime", () => ({ useRealtime: () => ({ on: () => () => {}, connected: false, subscribe: () => {}, send: () => {} }) }));
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-push-notifications", () => ({ usePushNotifications: () => ({ isSupported: false, isSubscribed: false, isLoading: false, permission: "default" }) }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (key: string) => key }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children?: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/deals/DealNextAction", () => ({ DealNextAction: none }));
vi.mock("@/components/deals/AssignmentPanel", () => ({ AssignmentPanel: none }));
vi.mock("@/components/deals/DealPurchaseAgreementSection", () => ({ DealPurchaseAgreementSection: none }));
vi.mock("@/components/deals/SellerFollowUpsPanel", () => ({ SellerFollowUpsPanel: none }));
vi.mock("@/components/deals/CmaPanel", () => ({ CmaPanel: none }));
vi.mock("@/components/deals/AgencyDisclosurePanel", () => ({ AgencyDisclosurePanel: none }));
vi.mock("@/components/deals/FraudCheckPanel", () => ({ FraudCheckPanel: none }));
vi.mock("@/components/documents-panel", () => ({ DocumentsPanel: none }));
vi.mock("@/components/custom-fields", () => ({ CustomFieldValuesEditor: none }));
vi.mock("@/components/deal-calculator", () => ({ DealCalculator: none }));
vi.mock("@/components/activity-timeline", () => ({ ActivityTimeline: none }));
vi.mock("@/pages/deals", () => ({ default: none }));

import { queryClient } from "../../client/src/lib/queryClient";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { DealDetailContent } from "../../client/src/components/deal-detail-content";
import { DueDiligencePanel } from "../../client/src/components/due-diligence-panel";
import { NativeMailPanel } from "../../client/src/components/native-mail-panel";
import { NotificationPreferences } from "../../client/src/components/notification-preferences";
import { SequencesContent } from "../../client/src/components/sequences-content";
import { MailboxConnect } from "../../client/src/components/settings/mailbox-connect";
import { TeamInviteCard } from "../../client/src/components/settings/TeamInviteCard";
import { TeamChatPanel } from "../../client/src/components/team-chat-panel";
import MaintenancePage from "../../client/src/pages/maintenance";
import PipelinePage from "../../client/src/pages/pipeline";
import RedemptionClockPage from "../../client/src/pages/redemption-clock";
import SyndicationPage from "../../client/src/pages/syndication";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sale = {
  id: 41, organizationId: 1, type: "disposition", status: "closed", propertyId: 7, offerAmount: "19000", acceptedAmount: "20000",
  closingDate: "2026-11-30T12:00:00Z", createdAt: "2026-11-01T00:00:00Z", property: { id: 7, sellerId: 11, buyerId: null },
};
const deal = <DealDetailContent deal={sale as never} />;
const mailbox = { id: 5, provider: "gmail", emailAddress: "ada@example.test", status: "connected", mine: true };
const ticket = { id: "t1", title: "Leaking tap", propertyId: 3, severity: "routine", status: "open", reportedAt: "2026-12-01T00:00:00Z", invoiceCents: null };
const sequence = { id: 9, name: "Follow-up", description: null, isActive: true, enrollmentTrigger: "manual" };
const prefs = { overrides: {}, globalMute: false };
const summary = { activeCount: 4, overdueCount: 3, within30Count: 2, within90Count: 1, totalCapitalCents: 100000 };
const openDeal = { id: 1, status: "in_escrow", type: "acquisition", acceptedAmount: "40000", updatedAt: new Date().toISOString() };
const openLead = { id: 2, status: "new", firstName: "Ada", lastName: "B", score: null };

interface Screen {
  name: string;
  element: React.ReactElement;
  /** A tab opened first. */
  open?: string;
  url: RegExp;
  answer: unknown;
  others?: Array<[RegExp, unknown]>;
  errorId: string;
  /** On screen once the read works. */
  shows: string;
  /** What a failed read used to claim or offer. */
  never?: string;
}

const SCREENS: Screen[] = [
  { name: "a deal's checklist", element: deal, open: "tab-deal-checklist", url: /deals\/41\/checklist/, answer: null, errorId: "error-state-deal-checklist", shows: "No checklist applied", never: "No checklist applied" },
  { name: "checklist templates", element: deal, open: "tab-deal-checklist", url: /checklist-templates/, answer: [], others: [[/deals\/41\/checklist/, null]], errorId: "error-state-checklist-templates", shows: "No checklist applied" },
  { name: "the loan on a closed sale", element: deal, open: "tab-deal-details", url: /notes\/from-deal\/41/, answer: { note: null }, errorId: "error-state-carried-note", shows: "Carry this note", never: "Carry this note" },
  { name: "the due diligence checklist", element: <DueDiligencePanel propertyId={3} />, url: /due-diligence\/3$/, answer: { id: 1, propertyId: 3, items: [] }, errorId: "error-state-due-diligence", shows: "iligence" },
  { name: "the mail tab", element: <NativeMailPanel />, url: /\/api\/mailbox$/, answer: { mailboxes: [] }, errorId: "error-state-native-mail", shows: "Connect your business inbox", never: "Connect your business inbox" },
  { name: "connected inboxes", element: <MailboxConnect />, url: /\/api\/mailbox$/, answer: { mailboxes: [mailbox] }, errorId: "error-state-mailboxes", shows: "ada@example.test", never: "Connect Gmail" },
  { name: "pending invitations", element: <TeamInviteCard />, url: /organization\/invitations/, answer: { invitations: [{ id: 1, email: "bo@example.test", role: "member", status: "pending", createdAt: "2026-12-01T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z" }] }, errorId: "error-state-invitations", shows: "Pending invitations" },
  { name: "notification settings", element: <NotificationPreferences />, url: /notifications\/preferences$/, answer: prefs, errorId: "error-state-notification-preferences", shows: "Pause all notifications" },
  { name: "the list of notifications to choose from", element: <NotificationPreferences />, url: /notifications\/.*schema/, answer: [], others: [[/notifications\/preferences$/, prefs]], errorId: "error-state-notification-preferences", shows: "Pause all notifications", never: "Pause all notifications" },
  { name: "team channels", element: <TeamChatPanel />, url: /team-messaging\/channels/, answer: [{ id: 1, name: "closings", isDirect: false }], errorId: "error-state-channels", shows: "closings" },
  { name: "direct messages", element: <TeamChatPanel />, url: /team-messaging\/conversations$/, answer: [{ id: 2, name: null, isDirect: true, participantIds: ["u1", "u2"] }], errorId: "error-state-direct-messages", shows: "Direct message" },
  { name: "tax deadline counts", element: <RedemptionClockPage />, url: /tax-certificates\/dashboard\/summary/, answer: summary, others: [[/tax-certificates/, { certificates: [] }]], errorId: "error-state-redemption-summary", shows: "Overdue3" },
  { name: "contractors to dispatch", element: <MaintenancePage />, url: /\/api\/contractors/, answer: { contractors: [] }, others: [[/maintenance-tickets/, { tickets: [ticket] }]], errorId: "error-state-maintenance-contractors", shows: "Leaking tap" },
  { name: "listings to syndicate", element: <SyndicationPage />, url: /\/api\/listings/, answer: [], others: [[/\/api\/properties/, { data: [], total: 0 }]], errorId: "error-state-syndication-listings", shows: "Prepare for channels" },
  { name: "deals behind the pipeline figures", element: <PipelinePage />, url: /\/api\/deals/, answer: { data: [openDeal], total: 1 }, others: [[/\/api\/leads/, { data: [openLead], total: 1 }]], errorId: "pipeline-deals-error", shows: "1 active deal", never: "Bring in your first lead" },
];

/** Reads these screens make that no row is about. */
const ALWAYS: Array<[RegExp, unknown]> = [
  [/stage-gate/, { canAdvance: true, incompleteItems: [] }],
  [/deals\/41\/checklist$/, null],
  [/notes\/from-deal/, { note: null }],
  [/permissions/, { role: "owner", permissions: {} }],
];

let failing: RegExp | null = null;
let failWith = 500;
let answers: Array<[RegExp, unknown]> = [];
let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  failing = null;
  failWith = 500;
  answers = [];
  queryClient.clear();
  queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (media: string) => ({ matches: false, media, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (failing?.test(url)) return json({ error: "X", message: "Something broke", statusCode: failWith }, failWith);
    const hit = [...answers, ...ALWAYS].find(([test]) => test.test(url));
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

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const screenText = () => (document.body.textContent ?? "").replace(/\s+/g, " ");

async function show(s: Pick<Screen, "element" | "open">) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{s.element}</TooltipProvider></QueryClientProvider>));
  await settle();
  if (s.open) {
    expect(byId(s.open), `nothing opens ${s.open}`).not.toBeNull();
    await act(async () => { byId(s.open!)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await settle();
  }
}

async function retry(errorId: string) {
  const button = byId(errorId)!.querySelector<HTMLButtonElement>('[data-testid$="-retry-button"]');
  expect(button, `${errorId} offers no retry`).not.toBeNull();
  await act(async () => button!.click());
  await settle();
}

describe.each(SCREENS)("$name", (s) => {
  it("a failed read says so, and a retry brings the screen back", async () => {
    failing = s.url;
    answers = [[s.url, s.answer], ...(s.others ?? [])];
    await show(s);
    expect(byId(s.errorId)).not.toBeNull();
    if (s.never) expect(screenText()).not.toContain(s.never);

    failing = null;
    await retry(s.errorId);
    expect(byId(s.errorId)).toBeNull();
    expect(screenText()).toContain(s.shows);
  });

  it("a read that worked shows no error", async () => {
    answers = [[s.url, s.answer], ...(s.others ?? [])];
    await show(s);
    expect(byId(s.errorId)).toBeNull();
    expect(screenText()).toContain(s.shows);
  });
});

it("a teammate who may not set up the loan is told who can, not that something broke", async () => {
  failing = /notes\/from-deal/;
  failWith = 403;
  await show({ element: deal, open: "tab-deal-details" });
  expect(byId("text-carry-owner-only")).not.toBeNull();
  expect(byId("error-state-carried-note")).toBeNull();
  expect(screenText()).not.toContain("Carry this note");
});

it("the weekly digest switch can't be flipped from a setting that was never read", async () => {
  answers = [[/notifications\/preferences$/, prefs], [/schema/, []], [/digest/, { enabled: true }]];
  failing = /digest/;
  await show({ element: <NotificationPreferences /> });
  expect((byId("notification-weekly-digest") as HTMLButtonElement).disabled).toBe(true);
  expect(screenText()).toContain("Couldn't load this setting");
});

it("the short error says its whole sentence instead of cutting it off after one line", async () => {
  failing = /notes\/from-deal/;
  await show({ element: deal, open: "tab-deal-details" });
  const said = byId("error-state-carried-note-description")!;
  expect(said.textContent).toContain("setting one up is off until this loads");
  expect(said.className).not.toMatch(/truncate|line-clamp|whitespace-nowrap/);
});

it("a sequence whose count didn't load is not shown as 0 enrolled", async () => {
  answers = [[/sequences\/stats/, [{ sequenceId: 9, totalEnrollments: 12 }]], [/\/api\/sequences$/, [sequence]]];
  failing = /sequences\/stats/;
  await show({ element: <SequencesContent /> });
  expect(byId("text-enrolled-9")!.textContent).toBe("Enrolled count didn't load");

  failing = null;
  await act(async () => { await queryClient.refetchQueries({ queryKey: ["/api/sequences/stats"] }); });
  await settle();
  expect(byId("text-enrolled-9")!.textContent).toBe("12 enrolled");
});
