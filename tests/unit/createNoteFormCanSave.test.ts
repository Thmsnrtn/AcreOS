/**
 * The Create Note modal must be able to save what it asks for.
 *
 * Found on staging 2026-12-04: every field filled in, "Create note" pressed,
 * nothing happened — no request, no message. The modal validated against the
 * note ROW schema, which requires `currentBalance`, `monthlyPayment` and
 * `firstPaymentDate`: fields with no input on the form, derived only after
 * validation passes. Validation therefore never passed, on fields the user
 * could not see. An empty submit printed raw schema text under each field.
 *
 * `clientFormSchemasMatchDrizzle.test.ts` was green throughout: it proves the
 * hand-written row schema matches the table. It never asked whether the FORM
 * could produce a row. This file asks that, three ways:
 *   1. a form may not require a field it does not render;
 *   2. the values a person can type validate, and the payload derived from
 *      them satisfies the real (drizzle) insert contract;
 *   3. every refusal is a sentence, never schema text.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { insertNoteSchema as drizzleNote } from "@shared/schema";
import {
  insertNoteSchema as clientNote,
  noteCreateFormSchema,
} from "@shared/forms/note";
import { buildNoteCreatePayload, previewMonthlyPayment } from "../../client/src/lib/note-create-form";
import { stripComments } from "../helpers/stripComments";

const FINANCE = stripComments(readFileSync(resolve(__dirname, "../../client/src/pages/finance.tsx"), "utf8"));

/** The source of the NoteForm component, from its declaration to the next top-level function. */
function noteFormSource(): string {
  const start = FINANCE.indexOf("function NoteForm(");
  expect(start, "NoteForm component located").toBeGreaterThan(-1);
  const next = FINANCE.indexOf("\nfunction ", start + 10);
  return FINANCE.slice(start, next === -1 ? undefined : next);
}

/** Field names the modal renders an input for. */
function renderedFieldNames(): Set<string> {
  const names = new Set<string>();
  for (const m of noteFormSource().matchAll(/<FormField\b[^>]*?\bname="([A-Za-z]+)"/g)) names.add(m[1]);
  return names;
}

/** Keys the schema rejects when absent — measured by parsing, not by reading the schema's shape. */
function requiredKeys(schema: z.ZodObject<z.ZodRawShape>, complete: Record<string, unknown>): string[] {
  expect(schema.safeParse(complete).success, "the complete value parses").toBe(true);
  return Object.keys(schema.shape).filter((key) => {
    const without = { ...complete };
    delete without[key];
    return !schema.safeParse(without).success;
  });
}

// Exactly what the modal holds after a person fills every visible field: the
// rendered inputs plus the defaults useForm carries.
const TYPED = {
  borrowerId: 230,
  propertyId: 12,
  originalPrincipal: "48000",
  interestRate: "9.5",
  termMonths: 120,
  downPayment: "2000",
  startDate: new Date("2026-12-05T00:00:00Z"),
  status: "active",
  gracePeriodDays: 10,
  serviceFee: "0",
  lateFee: "25",
};

describe("the Create Note form requires only what it renders", () => {
  it("the parser found the form's fields (vacuity)", () => {
    const rendered = renderedFieldNames();
    expect(rendered.size).toBeGreaterThanOrEqual(7);
    for (const f of ["borrowerId", "propertyId", "originalPrincipal", "interestRate", "termMonths", "startDate"]) {
      expect(rendered.has(f), `renders ${f}`).toBe(true);
    }
  });

  it("every field the form schema requires has an input on the form", () => {
    const rendered = renderedFieldNames();
    const required = requiredKeys(noteCreateFormSchema, TYPED);
    expect(required.length).toBeGreaterThanOrEqual(6);
    expect(required.filter((k) => !rendered.has(k))).toEqual([]);
  });

  it("the modal resolves against the form schema, not the row schema", () => {
    const src = noteFormSource();
    expect(src).toMatch(/zodResolver\(\s*noteCreateFormSchema\s*\)/);
    expect([...src.matchAll(/zodResolver\(/g)]).toHaveLength(1);
    expect(src).toContain("buildNoteCreatePayload(");
  });

  it("the row schema would have blocked the same typed values — the defect this pins", () => {
    const blocked = clientNote.omit({ organizationId: true }).safeParse(TYPED);
    expect(blocked.success).toBe(false);
  });
});

describe("what a person types becomes a note the API accepts", () => {
  it("typed values validate", () => {
    expect(noteCreateFormSchema.safeParse(TYPED).success).toBe(true);
  });

  it("a blank down payment and a 0% rate are valid", () => {
    expect(noteCreateFormSchema.safeParse({ ...TYPED, downPayment: "" }).success).toBe(true);
    expect(noteCreateFormSchema.safeParse({ ...TYPED, downPayment: undefined }).success).toBe(true);
    expect(noteCreateFormSchema.safeParse({ ...TYPED, interestRate: "0" }).success).toBe(true);
  });

  it("the derived payload satisfies both the client mirror and the real drizzle insert contract", () => {
    const values = noteCreateFormSchema.parse(TYPED);
    for (const payload of [
      buildNoteCreatePayload(values),
      buildNoteCreatePayload(noteCreateFormSchema.parse({ ...TYPED, downPayment: "" }), { saveAsPending: true }),
    ]) {
      expect(clientNote.omit({ organizationId: true }).safeParse(payload).success).toBe(true);
      const real = drizzleNote.safeParse({ ...payload, organizationId: 1 });
      expect(real.success ? [] : real.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([]);
    }
  });

  it("derives the row-only fields instead of asking for them", () => {
    const payload = buildNoteCreatePayload(noteCreateFormSchema.parse(TYPED));
    expect(payload.currentBalance).toBe("48000");
    expect(payload.monthlyPayment).toBe("621.11");
    expect(payload.firstPaymentDate.toISOString().slice(0, 10)).toBe("2027-01-05");
    expect(payload.nextPaymentDate).toEqual(payload.firstPaymentDate);
    expect(payload.status).toBe("active");
    expect(buildNoteCreatePayload(noteCreateFormSchema.parse(TYPED), { saveAsPending: true }).status).toBe("pending");
    expect(buildNoteCreatePayload(noteCreateFormSchema.parse({ ...TYPED, downPayment: " " })).downPayment).toBeNull();
  });

  it("previews a straight-line payment at 0% and nothing for unusable inputs", () => {
    expect(previewMonthlyPayment("12000", "0", 120)).toBe(100);
    expect(previewMonthlyPayment("", "9", 120)).toBe(0);
    expect(previewMonthlyPayment("48000", "9.5", 0)).toBe(0);
    expect(previewMonthlyPayment("48000", "-1", 120)).toBe(0);
  });
});

// The sentence each field refuses with. Written out here, not imported: the
// test pins the words a customer reads, so rewording one is a visible diff.
const NOTE_FORM_MESSAGES = {
  borrowerId: "Choose who is borrowing.",
  propertyId: "Choose the collateral for this note.",
  originalPrincipal: "Enter the amount financed — it must be more than $0.",
  interestRate: "Enter the yearly interest rate, from 0 to 100.",
  termMonths: "Enter the term in whole months — at least 1.",
  downPayment: "Enter the down payment as an amount of $0 or more, or leave it blank.",
  startDate: "Choose the date the note starts.",
};

describe("every refusal is a sentence", () => {
  const messagesFor = (value: Record<string, unknown>) => {
    const r = noteCreateFormSchema.safeParse(value);
    return r.success ? {} : Object.fromEntries(r.error.issues.map((i) => [String(i.path[0]), i.message]));
  };

  it("an empty form names each missing field in plain words", () => {
    // What useForm holds before anything is typed.
    const empty = messagesFor({ status: "active", startDate: new Date("2026-12-05"), gracePeriodDays: 10, serviceFee: "0", lateFee: "25" });
    expect(empty).toEqual({
      borrowerId: NOTE_FORM_MESSAGES.borrowerId,
      propertyId: NOTE_FORM_MESSAGES.propertyId,
      originalPrincipal: NOTE_FORM_MESSAGES.originalPrincipal,
      interestRate: NOTE_FORM_MESSAGES.interestRate,
      termMonths: NOTE_FORM_MESSAGES.termMonths,
    });
  });

  it("nonsense values are refused with the field's own sentence", () => {
    expect(messagesFor({ ...TYPED, originalPrincipal: "-5000" })).toEqual({ originalPrincipal: NOTE_FORM_MESSAGES.originalPrincipal });
    expect(messagesFor({ ...TYPED, originalPrincipal: "0" })).toEqual({ originalPrincipal: NOTE_FORM_MESSAGES.originalPrincipal });
    expect(messagesFor({ ...TYPED, interestRate: "400" })).toEqual({ interestRate: NOTE_FORM_MESSAGES.interestRate });
    expect(messagesFor({ ...TYPED, interestRate: "" })).toEqual({ interestRate: NOTE_FORM_MESSAGES.interestRate });
    expect(messagesFor({ ...TYPED, termMonths: 0 })).toEqual({ termMonths: NOTE_FORM_MESSAGES.termMonths });
    expect(messagesFor({ ...TYPED, termMonths: Number.NaN })).toEqual({ termMonths: NOTE_FORM_MESSAGES.termMonths });
    expect(messagesFor({ ...TYPED, termMonths: 12.5 })).toEqual({ termMonths: NOTE_FORM_MESSAGES.termMonths });
    expect(messagesFor({ ...TYPED, downPayment: "-1" })).toEqual({ downPayment: NOTE_FORM_MESSAGES.downPayment });
    expect(messagesFor({ ...TYPED, startDate: new Date("") })).toEqual({ startDate: NOTE_FORM_MESSAGES.startDate });
    expect(messagesFor({ ...TYPED, borrowerId: Number.NaN })).toEqual({ borrowerId: NOTE_FORM_MESSAGES.borrowerId });
  });

  it("no message is schema text", () => {
    const all = [
      ...Object.values(messagesFor({})),
      ...Object.values(messagesFor({ ...TYPED, originalPrincipal: {}, interestRate: [], termMonths: "x", borrowerId: "1", propertyId: null, downPayment: {}, startDate: "2026-12-05" })),
    ];
    expect(all.length).toBeGreaterThanOrEqual(12);
    for (const m of all) expect(m).not.toMatch(/Invalid input|expected |received |Required/i);
  });
});
