// @vitest-environment jsdom
/**
 * The maintenance page shows who has each job, lets it be changed or cleared,
 * says RangeMeridian contacted nobody, and opens the person's own phone or mail
 * with the job written out (2026-12-31). It used to say "Dispatched", tell the
 * contractor nothing and never show who was picked. Real page; the dropdown's
 * pop-up, the page frame and the toast are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("@/hooks/use-toast", () => ({ toast: () => undefined, useToast: () => ({ toast: (t: { title?: string }) => { toasts.push(t); } }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("@/components/ui/select", async () => {
  const R = await import("react");
  const Ctx = R.createContext<{ value?: string; pick: (v: string) => void }>({ pick: () => undefined });
  return {
    Select: ({ value, onValueChange, children }: { value?: string; onValueChange: (v: string) => void; children: React.ReactNode }) =>
      R.createElement(Ctx.Provider, { value: { value, pick: onValueChange } }, R.createElement("div", null, children)),
    SelectTrigger: ({ children, className: _c, ...rest }: { children?: React.ReactNode; className?: string }) => {
      const { value } = R.useContext(Ctx);
      return R.createElement("span", { ...rest, "data-value": value }, children);
    },
    SelectValue: ({ placeholder }: { placeholder?: string }) => R.createElement("i", null, placeholder),
    SelectContent: ({ children }: { children?: React.ReactNode }) => R.createElement(R.Fragment, null, children),
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const { pick } = R.useContext(Ctx);
      return R.createElement("button", { type: "button", "data-option": value, onClick: () => pick(value) }, children);
    },
  };
});

import MaintenancePage from "../../client/src/pages/maintenance";
import { contractorLinks, jobPlace, type RepairJob } from "../../client/src/lib/contractor-message";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROBERTO = { id: "c1", name: "Roberto Diaz", businessName: "Diaz Plumbing", phone: "(512) 555-0100", email: "roberto@example.test" };
const ANA = { id: "c2", name: "Ana Ruiz", businessName: null, phone: null, email: null };
const PROPERTY = { address: "12 Oak St", city: "Austin", state: "TX", zip: "78701", county: "Travis", apn: "1-2" };
const JOB: RepairJob = { title: "No hot water", description: "Pilot light is out & leaking", property: PROPERTY, unitLabel: "3B" };
const ticket = (over: Record<string, unknown> = {}) => ({
  ...JOB, id: "t1", propertyId: 42, category: null, severity: "standard", status: "open", submittedAt: "2026-12-30T00:00:00Z",
  dispatchedAt: null, completedAt: null, assignedContractorId: null, assignedContractor: null, invoiceCents: null, ...over,
});
const given = (c: typeof ROBERTO | typeof ANA, over = {}) => ticket({ status: "dispatched", assignedContractorId: c.id, assignedContractor: c, ...over });

let tickets: unknown[];
let contractors: unknown[];
let answer: () => Response;
let writes: Array<{ url: string; body: unknown }>;
let container: HTMLDivElement;
let root: Root;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  contractors = [ROBERTO, ANA];
  writes = [];
  toasts.length = 0;
  answer = () => json({ ticket: {} });
  queryClient.clear();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") !== "GET") { writes.push({ url, body: JSON.parse(String(init!.body)) }); return answer(); }
    if (url.startsWith("/api/maintenance-tickets")) return json({ tickets });
    if (url.startsWith("/api/contractors")) return json({ contractors });
    return json({ data: [], total: 0 });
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

async function flush() { for (let i = 0; i < 8; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 0)))); }
async function show(...list: unknown[]) {
  tickets = list;
  await act(async () => root.render(<QueryClientProvider client={queryClient}><MaintenancePage /></QueryClientProvider>));
  await flush();
}
const box = () => container.querySelector('[data-testid="select-ticket-contractor-t1"]');
const cell = () => box()!.closest("td")!;
async function pick(id: string) {
  const option = cell().querySelector<HTMLElement>(`[data-option="${id}"]`);
  expect(option, `option ${id}`).not.toBeNull();
  await act(async () => option!.click());
  await flush();
}
const link = (label: RegExp) => [...cell().querySelectorAll("a")].find((a) => label.test(a.getAttribute("aria-label") ?? ""))?.getAttribute("href") ?? null;

describe("who has the job", () => {
  it("giving it to somebody says it was recorded and that they were not contacted", async () => {
    await show(ticket());
    expect(cell().querySelector('[data-option="nobody"]')).toBeNull();
    await pick("c1");
    expect(writes).toEqual([{ url: "/api/maintenance-tickets/t1/dispatch", body: { contractorId: "c1" } }]);
    expect(toasts).toEqual([{ title: "Diaz Plumbing has this job", description: "RangeMeridian did not contact them. Call, text or email them yourself." }]);
    expect(container.textContent).not.toMatch(/dispatch/i);
  });

  it("shows who has it, and it can be changed or cleared", async () => {
    await show(given(ROBERTO));
    expect(box()!.getAttribute("data-value")).toBe("c1");
    expect(box()!.getAttribute("aria-label")).toBe("Who has the job: No hot water");
    await pick("c2");
    await pick("nobody");
    expect(writes.map((w) => w.body)).toEqual([{ contractorId: "c2" }, { contractorId: null }]);
    expect(toasts.at(-1)!.title).toBe("Nobody has this job now");
  });

  it("a refusal shows the server's sentence", async () => {
    answer = () => json({ error: "CONFLICT", message: "This ticket is already finished, so who has the job can't be changed.", statusCode: 409 }, 409);
    await show(ticket());
    await pick("c1");
    expect(toasts.at(-1)).toMatchObject({ description: "This ticket is already finished, so who has the job can't be changed." });
  });

  it("a finished ticket names who did it and offers no change", async () => {
    await show(given(ROBERTO, { status: "completed" }));
    expect(box()).toBeNull();
    expect(container.querySelector('[data-testid="text-ticket-contractor-t1"]')!.textContent).toBe("Diaz Plumbing");
  });

  it("somebody deleted from the list says so and can be cleared", async () => {
    await show(ticket({ status: "dispatched", assignedContractorId: "gone" }));
    expect(box()!.textContent).toBe("No longer on your list");
    await pick("nobody");
    expect(writes[0].body).toEqual({ contractorId: null });
  });

  it("with no contractors, says where to add one", async () => {
    contractors = [];
    await show(ticket());
    expect([...container.querySelectorAll("a")].find((a) => a.textContent === "Add a contractor first")!.getAttribute("href")).toBe("/contractors");
  });
});

describe("reaching them", () => {
  it("call, text and email open the person's own programs with the job written out", async () => {
    await show(given(ROBERTO));
    const body = "Property: 12 Oak St, Unit 3B, Austin, TX 78701\nProblem: No hot water\nDetails: Pilot light is out & leaking";
    expect(link(/^Call Diaz Plumbing/)).toBe("tel:5125550100");
    expect(link(/^Text/)).toBe(`sms:5125550100?&body=${encodeURIComponent(body)}`);
    const mail = new URL(link(/^Email/)!);
    expect(mail.pathname).toBe("roberto@example.test");
    expect(mail.searchParams.get("subject")).toBe("Repair: No hot water");
    expect(mail.searchParams.get("body")).toBe(body.replace(/\n/g, "\r\n"));
  });

  it("with no phone or email, says so instead of offering a dead link", async () => {
    await show(given(ANA));
    expect(link(/./)).toBeNull();
    expect(cell().textContent).toContain("No phone or email saved.");
  });

  it("an extension is not dialled as part of the number, and a scrap is not a number", () => {
    const call = (phone: string) => contractorLinks({ phone, email: null }, JOB).call;
    expect(call("+1 (512) 555-0100 x12")).toBe("tel:+15125550100");
    expect(call("512.555.0100 ext. 7")).toBe("tel:5125550100");
    // 2026-12-31: two numbers in the box ran together into one link.
    expect(call("512-555-0100 / 512-555-0199")).toBe("tel:5125550100");
    expect(call("555-0100 or 555-0199")).toBe("tel:5550100");
    expect(call("512/555-0100")).toBe("tel:5125550100");
    expect(call("512-555-0100 512-555-0199")).toBeNull();
    expect(call("n/a")).toBeNull();
  });

  it("an address cannot add recipients or headers to the email", () => {
    const { email } = contractorLinks({ phone: null, email: "a@b.test?bcc=x@y.test" }, JOB);
    expect(new URL(email!).searchParams.get("bcc")).toBeNull();
  });

  it("a stay's cleaning does not carry the guest's name", () => {
    const { text } = contractorLinks(ROBERTO, { ...JOB, title: "Turnover cleaning", description: "guest Pat Smith", reservationId: "r1" });
    expect(decodeURIComponent(text!)).not.toContain("Pat Smith");
  });

  it.each([
    [{ ...JOB, unitLabel: "Lot 14" }, "12 Oak St, Lot 14, Austin, TX 78701"],
    [{ ...JOB, unitLabel: "Whole property" }, "12 Oak St, Austin, TX 78701"],
    [{ ...JOB, unitLabel: null, property: { ...PROPERTY, address: " " } }, "Parcel 1-2, Travis County, TX"],
    [{ ...JOB, unitLabel: null, property: { ...PROPERTY, address: null, county: "Travis County" } }, "Parcel 1-2, Travis County, TX"],
    [{ ...JOB, unitLabel: null, property: null }, null],
  ])("names the place %#", (job, want) => { expect(jobPlace(job as RepairJob)).toBe(want); });
});
