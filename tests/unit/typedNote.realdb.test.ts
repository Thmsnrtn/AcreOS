// @vitest-environment jsdom
/**
 * One bought note typed in, from the real form to a real database.
 *
 * The form's two requests go to the real validator and the real commit, so what
 * is proved is what an investor gets: the fields the form asks for are enough,
 * a wrong value is refused under its own field and nothing is written, and the
 * stored note is recorded as typed in, never as read from a file.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import express from "express";
import request from "supertest";
import { NOTE_TAPE_FIELDS } from "@shared/notes/noteTapeFields";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("typedNote.realdb.test.ts");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ orgId: 0, calls: [] as Array<{ url: string; status: number; body: any }>, invalidated: [] as unknown[], app: null as unknown }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: unknown, next: () => void) => { req.user = { id: "typed-note-user" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => { req.organization = { id: h.orgId }; req.organizationId = h.orgId; next(); },
}));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("@/lib/note-tape-fields", () => ({ useNoteTapeFields: () => ({ data: NOTE_TAPE_FIELDS, error: false }) }));
vi.mock("@/lib/queryClient", () => ({
  queryClient: { invalidateQueries: async ({ queryKey }: { queryKey: unknown }) => { h.invalidated.push(queryKey); } },
  apiRequest: async (_method: string, url: string, body: unknown) => {
    const res = await request(h.app as never).post(url).send(body as object);
    h.calls.push({ url, status: res.status, body: res.body });
    if (res.status >= 400) throw new Error(res.body.message);
    return { json: async () => res.body };
  },
}));

const tag = `tn${Date.now().toString(36)}`;
const NOTE: Record<string, string> = {
  noteNumber: `${tag}-1`, payerName: 'Ann "Annie" Ito, Jr.', originalPrincipal: "100,000", currentBalance: "$84,250.00", interestRate: "8.5", termMonths: "360",
  paymentAmount: "768.91", paymentDueDay: "1", originationDate: "2020-01-01", maturityDate: "2050-01-01", acquisitionDate: "2026-12-01", acquisitionPrice: "70000",
};

describe.runIf(realDbAvailable)("one bought note, typed in", () => {
  let host: HTMLDivElement;
  let root: Root;
  const byId = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
  const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).click(); }); };
  const type = async (key: string, value: string) => {
    const el = document.getElementById(`typed-note-${key}`) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const choose = async (key: string, value: string) => {
    const el = host.querySelector(`select[name="${key}"]`) as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const add = async () => {
    const before = h.calls.length;
    await click(byId("typed-note-submit"));
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      expect(h.calls.length).toBeGreaterThan(before);
      expect(byId("note-tape-committed") ?? (byId<HTMLButtonElement>("typed-note-submit")!.disabled ? null : host)).not.toBeNull();
    }, 10_000);
  };
  const rows = async () => {
    const { db } = await import("../../server/db");
    const { acquiredNotes } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    return db.select().from(acquiredNotes).where(eq(acquiredNotes.organizationId, h.orgId));
  };
  const fill = async (values: Record<string, string>) => {
    for (const [k, v] of Object.entries(values)) await type(k, v);
    await choose("status", "performing");
    for (const k of ["docNote", "docSecurityInstrument", "docAssignmentChain"]) await choose(k, "present");
    await click(document.getElementById("typed-note-servicing-self") ?? host.querySelector('[data-testid^="typed-note-servicing"] [role="radio"]'));
    for (const q of host.querySelectorAll('[data-testid^="typed-note-scope-"][data-testid$="Purpose"], [data-testid$="Dwelling"]')) await click(q.querySelectorAll('[role="radio"]')[1]);
  };

  beforeEach(async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    h.calls.length = 0;
    h.invalidated.length = 0;
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    if (!h.orgId) h.orgId = (await db.insert(organizations).values({ name: tag, slug: tag, ownerId: tag } as never).returning())[0].id;
    const { registerNoteTapeRoutes } = await import("../../server/routes-note-tape");
    const app = express();
    app.use(express.json());
    registerNoteTapeRoutes(app);
    h.app = app;
    const { NoteTapeImport } = await import("../../client/src/components/notes/NoteTapeImport");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(React.createElement(NoteTapeImport)));
    await click(byId("note-tape-type-one"));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { acquiredNotes } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.delete(acquiredNotes).where(eq(acquiredNotes.organizationId, h.orgId));
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, [h.orgId]);
  });

  it("names a wrong value under its own field, saves nothing, then adds the note once it is right", async () => {
    // Who services it and the two questions come first: they are never assumed.
    expect(byId<HTMLButtonElement>("typed-note-submit")!.disabled).toBe(true);
    await fill({ ...NOTE, interestRate: "85", maturityDate: "" });
    await add();
    expect(byId("typed-note-interestRate-problem")!.textContent).toMatch(/85% is outside/);
    expect(byId("typed-note-maturityDate-problem")!.textContent).toMatch(/Maturity date is blank/);
    expect(document.getElementById("typed-note-interestRate")!.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement!.id).toBe("typed-note-interestRate");
    expect(h.calls.map((c) => c.url)).toEqual(["/api/note-tape/preview"]);
    expect(await rows()).toEqual([]);

    await type("interestRate", NOTE.interestRate);
    await type("maturityDate", NOTE.maturityDate);
    await type("asof", "2026-12-15");
    await add();
    expect(byId("note-tape-committed")!.textContent).toContain("1 note added");
    expect(byId("note-tape-committed")!.textContent).toContain("recorded as typed in by you");
    expect(byId("note-tape-committed")!.textContent).not.toContain("tape");
    expect(h.invalidated).toEqual([["/api/notes"], ["/api/money/notes"]]);

    const [note] = await rows();
    expect(note).toMatchObject({ noteNumber: NOTE.noteNumber, payerName: NOTE.payerName, interestRateBps: 850, termMonths: 360, paymentDueDay: 1, maturityDate: "2050-01-01", status: "performing", isConsumerPurpose: false, collateralIsDwelling: false });
    expect([note.originalPrincipalCents, note.currentBalanceCents, note.paymentAmountCents, note.acquisitionPriceCents].map(Number)).toEqual([10_000_000, 8_425_000, 76_891, 7_000_000]);
    // What was not answered is not on record, and is not recorded as asked for.
    expect([note.balloonDate, note.nextPaymentDate, note.paymentEscrowCents]).toEqual([null, null, null]);

    const { db } = await import("../../server/db");
    const { noteEvents, noteFieldObservations } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const seen = await db.select().from(noteFieldObservations).where(and(eq(noteFieldObservations.organizationId, h.orgId), eq(noteFieldObservations.noteId, note.id)));
    expect(seen.find((o) => o.field === "currentBalance")).toMatchObject({ source: "operator_correction", value: 8_425_000, asOf: "2026-12-15", sourceRef: { via: "typed in", raw: "$84,250.00" }, confidenceBasis: "typed in when the note was added; not checked against the signed note", recordedBy: "typed-note-user" });
    expect(seen.every((o) => o.kind === "value")).toBe(true);
    const events = await db.select().from(noteEvents).where(and(eq(noteEvents.organizationId, h.orgId), eq(noteEvents.noteId, note.id)));
    expect(events.map((e) => [e.eventType, e.source, e.eventDate]).sort()).toEqual([["maturity", "operator_correction", "2050-01-01"], ["performance_reported", "operator_correction", "2026-12-15"]]);
    for (const text of [JSON.stringify(seen), JSON.stringify(events)]) expect(text).not.toMatch(/tape|fileName|fileRow/);
  });

  it("does not touch a note already in the book that has the same number", async () => {
    const before = await rows();
    await fill({ ...NOTE, currentBalance: "1" });
    await add();
    expect(host.textContent).toContain(`You already have a note numbered ${NOTE.noteNumber}. Open it to change it, or give this one its own number.`);
    expect(byId("note-tape-committed")).toBeNull();
    expect(await rows()).toEqual(before);
    const { db } = await import("../../server/db");
    const { noteFieldObservations } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    expect(await db.select().from(noteFieldObservations).where(and(eq(noteFieldObservations.organizationId, h.orgId), eq(noteFieldObservations.field, "currentBalance")))).toHaveLength(1);
  });

  it("asks what is wrong with a document only when one has a problem", async () => {
    expect(document.getElementById("typed-note-docExceptionNote")!.closest("details")).not.toBeNull();
    await fill({ ...NOTE, noteNumber: `${tag}-2` });
    await choose("docNote", "exception");
    expect(document.getElementById("typed-note-docExceptionNote")!.closest("details")).toBeNull();
    await add();
    expect(byId("typed-note-docNote-problem")!.textContent).toBe('Original note has a problem that is not recorded: say what it is in "Document exception note"');
    await type("docExceptionNote", "Lost, affidavit on file");
    await add();
    expect(byId("note-tape-committed")!.textContent).toContain("documents incomplete");
  });

  it("the server takes one typed note at a time", async () => {
    const res = await request(h.app as never).post("/api/note-tape/commit").send({
      csv: '"Loan / note number"\n"a"\n"b"', fileName: "Typed in", typed: true, mapping: { noteNumber: 0 }, servicingArrangement: "passive_holder", isConsumerPurpose: false, collateralIsDwelling: false,
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Type one note at a time, or import a file.");
  });
});
