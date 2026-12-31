// @vitest-environment jsdom
/**
 * A goal set on either screen is saved, and counts only what happened inside
 * its own dates (2026-12-30).
 *
 * /goals sent `name`, `category`, `unit` and `deadline`, which nothing stores,
 * so every goal set there was refused; and a goal for this quarter counted
 * every deal, payment and note the organization ever had. No test had sent the
 * route what a form sends, so here the real forms are filled in, what they send
 * goes to the real route and database, and the screen draws the route's answer.
 *
 * SYNTHETIC data only. The organization is in Chicago.
 */
import express from "express";
import request from "supertest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GOAL_TYPES, goalProblem, type GoalType } from "../../shared/goals/goalTypes";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("goalsSaveAndCount.realdb.test.tsx");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
// The same choices as a native select, which jsdom can operate.
vi.mock("@/components/ui/select", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children);
  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) =>
      React.createElement("select", { value, "data-testid": "goal-type", onChange: (e: { target: { value: string } }) => onValueChange(e.target.value) }, children),
    SelectContent: Pass,
    SelectTrigger: () => null,
    SelectValue: () => null,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => React.createElement("option", { value }, children),
  };
});

const GOOD = { label: "x", goalType: "deals_closed", targetValue: "10", periodStart: "2026-10-01", periodEnd: "2026-12-31" };

describe("what a goal must say", () => {
  it.each([
    [{}, null],
    [{ periodEnd: "2026-10-01" }, null],
    [{ goalType: "revenue_earned", targetValue: "2500.50" }, null],
    [{ label: "  " }, "Give the goal a name."],
    [{ goalType: "revenue" }, "Choose what the goal measures."],
    [{ goalType: "toString" }, "Choose what the goal measures."],
    [{ targetValue: "0" }, "Set a target above 0."],
    [{ goalType: "revenue_earned", targetValue: "0.00" }, "Set a target above 0."],
    [{ targetValue: "-5" }, "Enter the target as a whole number, like 10."],
    [{ targetValue: "2.5" }, "Enter the target as a whole number, like 10."],
    [{ goalType: "revenue_earned", targetValue: "lots" }, "Enter the target as a dollar amount, like 5000."],
    [{ periodStart: "" }, "Choose a start date and an end date."],
    [{ periodEnd: "2026-09-30" }, "The end date is before the start date."],
  ])("%j", (change, problem) => {
    expect(goalProblem({ ...GOOD, ...change })).toBe(problem);
  });
});

const tag = `goal${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("goals: the forms, the route and the database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let queryClient: typeof import("../../client/src/lib/queryClient").queryClient;
  let now = new Date("2026-12-20T18:00:00Z");
  const orgs: number[] = [];
  let user = "";
  let orgId = 0;
  let sent: Array<{ method: string; url: string; body: unknown }> = [];
  let root: Root | null = null;
  let host: HTMLElement | null = null;

  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 400)); });
  const field = (id: string) => document.getElementById(id) as HTMLInputElement;
  const byTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const type = (el: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  const close = () => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; };

  async function open(screen: "/goals" | "settings") {
    close();
    queryClient.clear();
    const Page = screen === "/goals"
      ? (await import("../../client/src/pages/goals")).default
      : (await import("../../client/src/pages/settings/organization-sections")).GoalsSettings;
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(<QueryClientProvider client={queryClient}><Page /></QueryClientProvider>));
    await settle();
    return host;
  }

  async function fillAndSave(goal: Partial<typeof GOOD>) {
    act(() => byTestId("button-toggle-new-goal").click());
    if (goal.label) type(field("input-goal-label"), goal.label);
    if (goal.goalType) type(byTestId("goal-type") as HTMLSelectElement, goal.goalType);
    if (goal.targetValue) type(field("input-goal-target"), goal.targetValue);
    if (goal.periodStart) type(field("input-goal-start"), goal.periodStart);
    if (goal.periodEnd) type(field("input-goal-end"), goal.periodEnd);
    act(() => byTestId("button-save-goal").click());
    await settle();
  }

  async function newOrg(timezone = "America/Chicago") {
    user = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user, timezone } as never).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, displayName: "Ann Owner", role: "owner" });
    orgs.push(org.id);
    orgId = org.id;
  }
  const api = (method: "get" | "post" | "delete", path: string, body?: object, as = user) => {
    const call = request(app)[method](path).set("x-test-user", as);
    return body ? call.send(body) : call;
  };
  /** What the route says a goal of this type has reached. */
  async function reached(goalType: GoalType, periodStart = "2026-10-01", periodEnd = "2026-12-31") {
    const made = await api("post", "/api/goals", { label: goalType, goalType, targetValue: "10", periodStart, periodEnd });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const list = await api("get", "/api/goals");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    return (list.body as Array<{ id: number; currentValue: number }>).find((g) => g.id === made.body.id)!.currentValue;
  }
  const parcel = async (apn = `${tag}-${Math.random()}`) =>
    (await db.insert(s.properties).values({ organizationId: orgId, apn, county: "Navajo", state: "AZ", sizeAcres: "10" } as never).returning())[0].id as number;
  const lead = async (values: object = {}) =>
    (await db.insert(s.leads).values({ organizationId: orgId, firstName: "Sam", lastName: "Seller", ...values } as never).returning())[0].id as number;
  const note = async (startDate: string, values: object = {}) =>
    (await db.insert(s.notes).values({
      organizationId: orgId, originalPrincipal: "10000", currentBalance: "9000", interestRate: "9", termMonths: 60, monthlyPayment: "200",
      status: "active", atrExemptionCode: "legacy", startDate: new Date(startDate), firstPaymentDate: new Date(startDate), ...values,
    } as never).returning())[0].id as number;

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    s = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ queryClient } = await import("../../client/src/lib/queryClient"));
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(now));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-dashboard")).registerDashboardRoutes(app);
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const res = await api(method.toLowerCase() as "get", url, init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(JSON.stringify(res.body), { status: res.status, headers: { "Content-Type": "application/json" } });
    });
  });
  beforeEach(async () => { sent = []; now = new Date("2026-12-20T18:00:00Z"); await newOrg(); });
  afterEach(close);
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (!db) return;
    // No organization column, so deleteOrgRows can't find these.
    const { inArray } = await import("drizzle-orm");
    const own = db.select({ id: s.leads.id }).from(s.leads).where(inArray(s.leads.organizationId, orgs));
    await db.delete(s.campaignDeliveryEvents).where(inArray(s.campaignDeliveryEvents.leadId, own));
    await deleteOrgRows(db as never, orgs);
  });

  it("each screen saves exactly what it asks for, and both then show both goals", async () => {
    await open("/goals");
    await fillAndSave({ label: "Close 10 deals", targetValue: "10", periodStart: "2026-10-01", periodEnd: "2026-12-31" });
    await open("settings");
    await fillAndSave({ label: "Collect 5000", goalType: "revenue_earned", targetValue: "5000", periodStart: "2026-12-01", periodEnd: "2027-01-31" });
    expect(sent).toEqual([
      { method: "POST", url: "/api/goals", body: { label: "Close 10 deals", goalType: "deals_closed", targetValue: "10", periodStart: "2026-10-01", periodEnd: "2026-12-31" } },
      { method: "POST", url: "/api/goals", body: { label: "Collect 5000", goalType: "revenue_earned", targetValue: "5000", periodStart: "2026-12-01", periodEnd: "2027-01-31" } },
    ]);
    const stored = await db.query.goals.findMany({ where: (g, { eq }) => eq(g.organizationId, orgId) });
    expect(stored.map((g) => [g.label, g.goalType, g.targetValue, g.periodStart.toISOString(), g.periodEnd.toISOString()]).sort()).toEqual([
      ["Close 10 deals", "deals_closed", "10.00", "2026-10-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z"],
      ["Collect 5000", "revenue_earned", "5000.00", "2026-12-01T00:00:00.000Z", "2027-01-31T00:00:00.000Z"],
    ]);
    for (const screen of ["/goals", "settings"] as const) {
      const text = (await open(screen)).textContent!;
      expect(text, screen).toContain("Close 10 deals");
      expect(text, screen).toContain("Deals closed (bought and sold) · Oct 1, 2026 – Dec 31, 2026");
      expect(text, screen).toContain("Note payments received ($) · Dec 1, 2026 – Jan 31, 2027");
      expect(text, screen).toContain("$0 / $5,000");
    }
  });

  it("the form as it opens needs only a name and a target", async () => {
    await open("/goals");
    await fillAndSave({ label: "Next 90 days", targetValue: "3" });
    expect((await open("settings")).textContent).toContain("Next 90 days");
  });

  it("offers the four measured types and says what each one counts", async () => {
    await open("/goals");
    act(() => byTestId("button-toggle-new-goal").click());
    const select = byTestId("goal-type") as HTMLSelectElement;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual(Object.entries(GOAL_TYPES).map(([k, t]) => [k, t.label]));
    for (const [key, t] of Object.entries(GOAL_TYPES)) {
      type(select, key);
      expect(document.getElementById("goal-type-counts")!.textContent).toBe(t.counts);
    }
  });

  it("a target of 0 or dates the wrong way round is refused in plain words, by the form and by the route", async () => {
    await open("/goals");
    await fillAndSave({ label: "Zero", targetValue: "0" });
    expect(byTestId("goal-problem").textContent).toBe("Set a target above 0.");
    type(field("input-goal-target"), "5");
    type(field("input-goal-end"), "2020-01-01");
    act(() => byTestId("button-save-goal").click());
    expect(byTestId("goal-problem").textContent).toBe("The end date is before the start date.");
    expect(sent).toEqual([]);

    for (const [change, says] of [
      [{ targetValue: "0" }, "Set a target above 0."],
      [{ periodEnd: "2026-09-30" }, "The end date is before the start date."],
      [{ goalType: "revenue" }, "Choose what the goal measures."],
    ] as const) {
      const res = await api("post", "/api/goals", { ...GOOD, ...change });
      expect([res.status, res.body.message]).toEqual([400, says]);
    }
    expect((await api("get", "/api/goals")).body).toEqual([]);
  });

  it("deletes from the screen after asking, and only the organization's own", async () => {
    const [mine, victim] = [await api("post", "/api/goals", GOOD), user];
    await newOrg();
    expect((await api("delete", `/api/goals/${mine.body.id}`)).status).toBe(404);
    expect((await api("delete", "/api/goals/abc")).status).toBe(404);
    expect((await api("get", "/api/goals")).body).toEqual([]);
    user = victim;
    await open("/goals");
    act(() => (document.querySelector('[aria-label="Delete goal: x"]') as HTMLElement).click());
    expect(sent).toEqual([]);
    act(() => ([...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Delete goal") as HTMLElement).click());
    await settle();
    expect(sent).toEqual([{ method: "DELETE", url: `/api/goals/${mine.body.id}`, body: undefined }]);
    expect((await api("get", "/api/goals")).body).toEqual([]);
  });

  it("the body can't choose the organization, the id or the stamps, and a viewer can't write", async () => {
    const mine = orgId;
    const other = orgs[0];
    const res = await api("post", "/api/goals", { ...GOOD, organizationId: other, id: 999_999_999, createdAt: "2001-01-01T00:00:00Z" });
    expect(res.status).toBe(201);
    expect(res.body.organizationId).toBe(mine);
    expect(res.body.id).not.toBe(999_999_999);
    expect(res.body.createdAt.startsWith("2001")).toBe(false);

    const viewer = `${user}-viewer`;
    await db.insert(s.teamMembers).values({ organizationId: mine, userId: viewer, displayName: "Vi", role: "viewer" });
    expect((await api("get", "/api/goals", undefined, viewer)).body).toHaveLength(1);
    expect((await api("post", "/api/goals", GOOD, viewer)).status).toBe(403);
    expect((await api("delete", `/api/goals/${res.body.id}`, undefined, viewer)).status).toBe(403);
    expect((await api("get", "/api/goals")).body).toHaveLength(1);
  });

  it("deals closed: purchases and sales, on the closing date, first and last day included", async () => {
    const deal = async (status: string, closingDate: string | null, values: object = {}) =>
      db.insert(s.deals).values({ organizationId: orgId, propertyId: await parcel(), type: "acquisition", status, closingDate: closingDate && new Date(closingDate), ...values } as never);
    await deal("closed", "2026-10-01T00:00:00Z");
    await deal("closed", "2026-12-31T00:00:00Z", { type: "disposition" });
    await deal("closed", null, { updatedAt: new Date("2027-01-01T03:00:00Z") }); // the evening of December 31
    await deal("closed", null, { updatedAt: new Date("2026-10-01T03:00:00Z") }); // the evening of September 30
    await deal("closed", "2026-09-30T00:00:00Z", { updatedAt: new Date("2026-11-15T00:00:00Z") });
    await deal("closed", "2027-01-01T00:00:00Z");
    await deal("in_escrow", "2026-11-01T00:00:00Z");
    await deal("deleted", "2026-11-01T00:00:00Z");
    await deal("closed", "2026-11-01T00:00:00Z", { propertyId: await parcel(`SAMPLE-${tag}`) });
    expect(await reached("deals_closed")).toBe(3);
    expect(await reached("deals_closed", "2026-01-01", "2026-09-30")).toBe(2);
  });

  it("notes deployed: started in the dates, whatever became of them since", async () => {
    await note("2026-10-01T00:00:00Z");
    await note("2026-12-31T00:00:00Z", { status: "paid_off" });
    await note("2026-09-30T00:00:00Z");
    await note("2027-01-01T00:00:00Z");
    await note("2026-11-01T00:00:00Z", { status: "pending" });
    await note("2026-11-01T00:00:00Z", { deletedAt: new Date() });
    await note("2026-11-01T00:00:00Z", { propertyId: await parcel(`SAMPLE-${tag}`) });
    expect(await reached("notes_deployed")).toBe(2);
  });

  it("note payments received: money that counts, on the organization's own day", async () => {
    const noteId = await note("2025-01-01T00:00:00Z");
    const sampleNote = await note("2025-01-01T00:00:00Z", { propertyId: await parcel(`SAMPLE-${tag}`) });
    const paid = (at: string, amount: string, values: object = {}) => db.insert(s.payments).values({
      organizationId: orgId, noteId, amount, principalAmount: "0", interestAmount: "0", paymentDate: new Date(at), dueDate: new Date(at), status: "completed", ...values,
    } as never);
    await paid("2026-10-01T06:00:00Z", "100.10"); // one in the morning on October 1
    await paid("2027-01-01T05:30:00Z", "200.20"); // half past eleven at night on December 31
    await paid("2026-10-01T03:00:00Z", "1000"); // the evening before
    await paid("2027-01-01T06:30:00Z", "2000"); // after midnight
    await paid("2026-11-01T18:00:00Z", "4000", { status: "failed" });
    await paid("2026-11-01T18:00:00Z", "8000", { paymentMethod: "ach_return" });
    await paid("2026-11-01T18:00:00Z", "16000", { noteId: sampleNote });
    expect(await reached("revenue_earned")).toBe(300.3);
  });

  it("leads contacted: each lead once, from every record that says so", async () => {
    const IN = new Date("2026-11-10T18:00:00Z");
    const LATER = new Date("2027-02-01T18:00:00Z");
    const did = (leadId: number, activity: string, createdAt = IN) =>
      db.insert(s.leadActivities).values({ organizationId: orgId, leadId, type: activity, createdAt });
    const counted: number[] = [];
    // Contacted in the dates and again since: the later one overwrites lastContactedAt.
    for (const activity of ["communication_sms", "communication_email", "communication_phone", "phone_attempt", "phone_outcome", "sms_attempt", "sms_outcome"]) {
      const id = await lead({ lastContactedAt: LATER });
      await did(id, activity);
      counted.push(id);
    }
    await did(counted[0], "communication_sms"); // the same lead twice
    counted.push(await lead({ lastContactedAt: IN }));
    const recorded = await lead();
    await db.insert(s.activityEvents).values({ organizationId: orgId, entityType: "lead", entityId: recorded, eventType: "contact_recorded", description: "Contact recorded via call", eventDate: IN });
    counted.push(recorded);
    const email = (leadId: number, direction: string) =>
      db.insert(s.leadEmails).values({ organizationId: orgId, leadId, direction, fromEmail: "a@example.test", toEmail: "b@example.test", receivedAt: IN });
    const emailed = await lead();
    await email(emailed, "outbound");
    counted.push(emailed);
    const [campaign] = await db.insert(s.campaigns).values({ organizationId: orgId, name: tag, type: "email" } as never).returning();
    const delivery = (leadId: number, status: string, channel = "email") =>
      db.insert(s.campaignDeliveryEvents).values({ campaignId: campaign.id, leadId, channel, status, sentAt: IN });
    const campaigned = await lead();
    await delivery(campaigned, "sent");
    counted.push(campaigned);

    // None of these is a lead contacted in the dates.
    await lead();
    await lead({ lastContactedAt: new Date("2026-10-01T03:00:00Z") });
    await lead({ lastContactedAt: IN, deletedAt: IN });
    await lead({ lastContactedAt: IN, source: "sample_data" });
    await did(await lead(), "communication_direct_mail");
    await did(await lead(), "score_updated");
    await did(await lead(), "sms_received");
    await email(await lead(), "inbound");
    await delivery(await lead(), "failed");
    await delivery(await lead(), "sent", "direct_mail");
    expect(await reached("leads_contacted")).toBe(counted.length);

    // Another organization sees none of it.
    await newOrg();
    for (const goalType of Object.keys(GOAL_TYPES) as GoalType[]) expect(await reached(goalType), goalType).toBe(0);
  });

  it("the Call and Text buttons on a lead count, and still do after a later contact", async () => {
    const [called, texted] = [await lead(), await lead()];
    expect((await api("post", `/api/leads/${called}/contact-event`, { channel: "phone" })).status).toBe(200);
    expect((await api("post", `/api/leads/${texted}/contact-event`, { channel: "sms", outcome: "warm" })).status).toBe(200);
    // Contacted again long after: only the timeline remembers the first time.
    const { eq } = await import("drizzle-orm");
    await db.update(s.leads).set({ lastContactedAt: new Date("2101-01-01") }).where(eq(s.leads.organizationId, orgId));
    expect(await reached("leads_contacted", "2026-01-01", "2100-12-31")).toBe(2);
  });

  it("says how far along, where in its dates it is, and never rounds up to done", async () => {
    const noteId = await note("2025-01-01T00:00:00Z");
    await db.insert(s.payments).values({
      organizationId: orgId, noteId, amount: "999", principalAmount: "0", interestAmount: "0", status: "completed",
      paymentDate: new Date("2026-12-10T18:00:00Z"), dueDate: new Date("2026-12-10T18:00:00Z"),
    } as never);
    await api("post", "/api/goals", { ...GOOD, goalType: "revenue_earned", targetValue: "1000" });
    const one = async () => (await api("get", "/api/goals")).body[0];
    expect(await one()).toMatchObject({ currentValue: 999, progressPct: 99, period: "running" });
    now = new Date("2027-01-01T05:30:00Z"); // still December 31 in Chicago
    expect((await one()).period).toBe("running");
    now = new Date("2027-01-01T06:30:00Z");
    expect((await one()).period).toBe("ended");
    const text = (await open("settings")).textContent!;
    expect(text).toContain("$999 / $1,000");
    expect(text).toContain("Ended");
    expect(text).not.toContain("Complete");
    now = new Date("2026-10-01T04:30:00Z"); // still September 30 in Chicago
    expect((await one()).period).toBe("upcoming");
  });

  it("a goal stored with a target of 0 or an unknown type is not shown as done", async () => {
    const row = { organizationId: orgId, label: "old", periodStart: new Date("2026-10-01"), periodEnd: new Date("2026-12-31") };
    await db.insert(s.goals).values([
      { ...row, goalType: "deals_closed", targetValue: "0" },
      { ...row, goalType: "acres_bought", targetValue: "5" },
    ]);
    const list = (await api("get", "/api/goals")).body;
    expect(list.map((g: Record<string, unknown>) => [g.goalType, g.currentValue, g.progressPct])).toEqual([["acres_bought", null, 0], ["deals_closed", 0, 0]]);
    expect((await open("/goals")).textContent).toContain("Not measured / 5");
  });
});
