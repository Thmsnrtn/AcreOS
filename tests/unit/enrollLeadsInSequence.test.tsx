// @vitest-environment jsdom
/**
 * Leads can be put into a drip sequence, and one that stopped can be seen and
 * resumed.
 *
 * Before 2026-12-21 nothing in the app called POST /api/sequences/:id/enroll:
 * a sequence said "Active" and "0 enrolled" for ever. The form offered "When
 * new lead is created" and "When lead stage changes", which nothing reads.
 *
 * The REAL SequencesContent is rendered over a stubbed fetch. The route, the
 * list query and the processor are covered in sequenceEnrollment.realdb.test.ts
 * and sequenceStepsSendWhatTheySay.test.ts. Nothing is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("../../client/src/hooks/use-toast", () => ({ toast: toastSpy, useToast: () => ({ toast: toastSpy, toasts: [], dismiss: vi.fn() }) }));

import { queryClient } from "../../client/src/lib/queryClient";
import { SequencesContent } from "../../client/src/components/sequences-content";

const SEQUENCES = [
  { id: 1, name: "Follow up", description: "", isActive: true, enrollmentTrigger: "manual" },
  { id: 2, name: "Welcome", description: "", isActive: true, enrollmentTrigger: "new_lead" },
  { id: 3, name: "Off", description: "", isActive: false, enrollmentTrigger: "stage_change" },
];
const STEPS = [
  { id: 1, sequenceId: 1, stepNumber: 1, delayDays: 0, channel: "email", content: "Hi", conditionType: "always" },
  { id: 2, sequenceId: 1, stepNumber: 2, delayDays: 3, channel: "direct_mail", content: "Hi", conditionType: "always" },
];
const LEADS = [
  { id: 11, firstName: "Ana", lastName: "Ruiz", email: "ana@example.test", doNotContact: false },
  { id: 12, firstName: "Bo", lastName: "Lee", email: "bo@example.test", doNotContact: false },
  { id: 13, firstName: "Cy", lastName: "Dunn", email: "cy@example.test", doNotContact: true },
];
const PAUSED = {
  id: 70, sequenceId: 1, leadId: 11, status: "paused", currentStep: 1, pauseReason: "Lead responded",
  enrolledAt: "2026-12-01T00:00:00Z", sequence: SEQUENCES[0], lead: LEADS[0],
};

let enrollPosts: number[];
let resumed: string[];
let enrollmentsStatus: number;
let enrollAnswer: (leadId: number) => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function fetchMock(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url === "/api/sequences" && method === "GET") return json(SEQUENCES);
  if (url === "/api/sequences/stats") return json([]);
  if (url === "/api/me/permissions") return json({ role: "owner", permissions: { canCreateCampaign: true, canDeleteCampaign: true } });
  if (url === "/api/enrollments/active") return enrollmentsStatus === 200 ? json([PAUSED]) : json({ error: "x", message: "Forbidden" }, enrollmentsStatus);
  if (url.startsWith("/api/leads?")) return json({ data: LEADS, total: 3, page: 1, pageSize: 50, totalPages: 1 });
  if (/^\/api\/sequences\/\d$/.test(url)) return json({ ...SEQUENCES.find((s) => url.endsWith(`/${s.id}`)), steps: STEPS });
  if (url === "/api/sequences/1/enroll" && method === "POST") {
    const { leadId } = JSON.parse(String(init!.body)) as { leadId: number };
    enrollPosts.push(leadId);
    return enrollAnswer(leadId);
  }
  if (/^\/api\/enrollments\/\d+\/resume$/.test(url)) return resumed.push(url), json({});
  throw new Error(`unexpected request ${method} ${url}`);
}

let container: HTMLDivElement;
let root: Root;
const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = (id: string) => el(id)?.textContent ?? null;
async function settle(until: () => boolean) {
  const end = Date.now() + 10_000;
  while (!until() && Date.now() < end) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(until(), document.body.textContent ?? "").toBe(true);
}
async function click(id: string) {
  expect(el(id), id).not.toBeNull();
  await act(async () => el(id)!.click());
}
async function openTab(id: string) {
  await act(async () => void el(id)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", fetchMock);
  enrollPosts = [];
  resumed = [];
  enrollmentsStatus = 200;
  enrollAnswer = (leadId) => json({ id: leadId * 10 }, 201);
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><SequencesContent /></QueryClientProvider>));
  await settle(() => el("card-sequence-1") !== null);
}
async function review() {
  await click("button-enroll-leads-1");
  await settle(() => el("list-recipients") !== null);
  await click("checkbox-recipient-all");
  await click("button-review-enroll");
  await settle(() => el("list-enroll-steps") !== null);
}

describe("Enroll leads", () => {
  it("shows the steps that will really go out, and enrolls each chosen lead only after confirming", async () => {
    await render();
    await review();
    expect(text("text-enroll-is-real")).toContain("This really sends");
    expect(text("list-enroll-steps")).toContain("Today: Email");
    expect(text("list-enroll-steps")).toContain("Day 3: Letter");
    expect(enrollPosts).toEqual([]);
    await click("button-confirm-enroll");
    await settle(() => el("enroll-result") !== null);
    // The do-not-contact lead could not be chosen.
    expect(enrollPosts).toEqual([11, 12]);
    expect(text("text-enrolled")).toBe("2 leads enrolled.");
  });

  it("a refused lead is named with the server's sentence, and the others still go in", async () => {
    enrollAnswer = (id) =>
      id === 11 ? json({ error: "BAD_REQUEST", message: "Lead is already enrolled in this sequence" }, 400) : json({ id }, 201);
    await render();
    await review();
    await click("button-confirm-enroll");
    await settle(() => el("enroll-result") !== null);
    expect(text("list-enroll-refused")).toContain("Ana Ruiz: Lead is already enrolled in this sequence");
    expect(text("text-enrolled")).toBe("1 lead enrolled.");
  });

  it("a server failure stops, says how many are not confirmed, and can be tried again", async () => {
    let down = true;
    enrollAnswer = (id) => (down ? json({ error: "INTERNAL", message: "x" }, 500) : json({ id }, 201));
    await render();
    await review();
    await click("button-confirm-enroll");
    await settle(() => el("text-enroll-stopped") !== null);
    expect(text("text-enroll-stopped")).toContain("2 leads not confirmed.");
    expect(enrollPosts).toEqual([11]);
    down = false;
    await click("button-enroll-remaining");
    await settle(() => text("text-enrolled") === "2 leads enrolled.");
  });

  it("a switched-off sequence cannot be enrolled into", async () => {
    await render();
    expect((el("button-enroll-leads-3") as HTMLButtonElement).disabled).toBe(true);
  });
});

// 2026-12-28 (founder decision): "each new seller lead" is real now, for leads
// added one at a time. "When a stage changes" is still read by nothing.
describe("who gets a sequence", () => {
  it("saved sequences say how their leads get in, and which way is not automatic", async () => {
    await render();
    expect(text("badge-trigger-1")).toBe("You enroll leads");
    expect(text("badge-trigger-2")).toBe("Each new seller lead");
    expect(text("badge-trigger-3")).toBe("When lead stage changes (not automatic)");
  });

  it("the form offers new seller leads and says a list never starts it; stage changes are not offered", async () => {
    await render();
    await click("button-create-sequence");
    expect(text("text-enrollment-how")).toBe("After saving, use Enroll leads on the sequence.");
    await click("radio-trigger-new-lead");
    expect(text("text-enrollment-how")).toContain("Starts for each seller lead you or a teammate adds by hand, or asks Pax to add");
    expect(text("text-enrollment-how")).toContain("really go out. An imported list never starts it.");
    expect(document.body.querySelectorAll('form [role="radio"]')).toHaveLength(2);
    expect(el("sequence-form") ?? document.getElementById("sequence-form")).not.toBeNull();
    expect(document.getElementById("sequence-form")!.textContent).not.toContain("stage changes");
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await settle(() => document.getElementById("sequence-form") === null);
    await click("button-edit-sequence-3");
    await settle(() => el("text-trigger-not-automatic") !== null);
    expect(text("text-trigger-not-automatic")).toContain("When lead stage changes (not automatic)");
  });
});

describe("the Enrollments tab", () => {
  it("keeps a paused enrollment, with why it paused, and resumes it", async () => {
    await render();
    await openTab("tab-enrollments");
    await settle(() => el("row-enrollment-70") !== null);
    expect(text("text-pause-reason-70")).toBe("Lead responded");
    await click("button-resume-enrollment-70");
    await settle(() => resumed.length === 1);
    expect(resumed).toEqual(["/api/enrollments/70/resume"]);
  });

  it("a failed read is an error, not an empty list", async () => {
    enrollmentsStatus = 403;
    await render();
    await openTab("tab-enrollments");
    await settle(() => (document.body.textContent ?? "").includes("Couldn't load enrollments"));
    expect(document.body.textContent).not.toContain("No active or paused enrollments");
  });
});
