/**
 * Notes that several hands write. Pax adds a note to a record; it never
 * replaces what a person wrote. A person saving the Research Notes box never
 * drops what was added while they typed (`saveResearchNotes`).
 *
 * The append is computed by Postgres inside one UPDATE, from the row as it is
 * at that moment. Reading the notes, joining them in JS and writing the result
 * back would drop anything saved between the read and the write.
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { leads, properties, type Lead, type Property } from "@shared/schema";
import { clock } from "../utils/clock";

/** "[Pax 12/21/2026]" on its own line, then the note. The date is the org's. */
function datedNote(text: string, timeZone: string | null | undefined): string {
  return `[Pax ${clock.now().toLocaleDateString("en-US", { timeZone: timeZone || "UTC" })}]\n${text}`;
}

/** Appends to `leads.notes`, the notes on the lead page. */
export async function appendLeadNote(
  organizationId: number,
  leadId: number,
  text: string,
  timeZone?: string | null,
): Promise<Lead | undefined> {
  const entry = datedNote(text, timeZone);
  const [updated] = await db
    .update(leads)
    .set({
      notes: sql`case when btrim(coalesce(${leads.notes}, '')) = '' then ${entry}::text else ${leads.notes} || E'\n\n' || ${entry}::text end`,
      updatedAt: clock.now(),
    })
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .returning();
  return updated;
}

/** `dueDiligenceData` as it is in the row at that moment, or an empty object. One column, several things in it. */
export const savedData = sql`(case when jsonb_typeof(${properties.dueDiligenceData}) = 'object' then ${properties.dueDiligenceData} else '{}'::jsonb end)`;

/**
 * Appends to `dueDiligenceData.researchNotes`, the Research Notes box on the
 * property page (client/src/components/research-summary-panel.tsx). Properties
 * have no notes column, and `description` is listing copy buyers can see.
 */
export async function appendPropertyResearchNote(
  organizationId: number,
  propertyId: number,
  text: string,
  timeZone?: string | null,
): Promise<Property | undefined> {
  const entry = datedNote(text, timeZone);
  const existing = sql`coalesce(${properties.dueDiligenceData} ->> 'researchNotes', '')`;
  const [updated] = await db
    .update(properties)
    .set({
      dueDiligenceData: sql`${savedData} || jsonb_build_object(
        'researchNotes', case when btrim(${existing}) = '' then ${entry}::text else ${existing} || E'\n\n' || ${entry}::text end,
        'researchNotesUpdatedAt', ${clock.now().toISOString()}::text
      )`,
      updatedAt: clock.now(),
    })
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId), ne(properties.status, "deleted")))
    .returning();
  return updated;
}

/** Where `part` stands in `whole` as whole lines, or -1. */
function wholeLinesAt(whole: string, part: string): number {
  for (let at = whole.indexOf(part); at !== -1; at = whole.indexOf(part, at + 1)) {
    const end = at + part.length;
    if ((at === 0 || whole[at - 1] === "\n") && (end === whole.length || whole[end] === "\n")) return at;
  }
  return -1;
}

/**
 * The notes to keep when a box that started from `basedOn` is saved as `text`
 * over `saved`. What was added around `basedOn` meanwhile stays where it is.
 * If those words are no longer there, someone else rewrote them, so both
 * versions are kept, theirs first.
 */
function mergeNotes(saved: string, basedOn: string, text: string): string {
  if (saved === basedOn || saved === text || saved.trim() === "") return text;
  const at = basedOn.trim() === "" ? -1 : wholeLinesAt(saved, basedOn);
  if (at !== -1) return (saved.slice(0, at) + text + saved.slice(at + basedOn.length)).trim();
  return text.trim() === "" ? saved : `${saved}\n\n${text}`;
}

/** Saves the Research Notes box. The answer's `researchNotes` is what is kept, which may be more than was sent. */
export async function saveResearchNotes(
  organizationId: number,
  propertyId: number,
  box: { text: string; basedOn: string },
): Promise<{ before: Property; after: Property } | undefined> {
  const here = and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId), ne(properties.status, "deleted"));
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(properties).where(here).for("update");
    if (!before) return undefined;
    const { researchNotes } = (before.dueDiligenceData ?? {}) as { researchNotes?: unknown };
    const kept = {
      researchNotes: mergeNotes(typeof researchNotes === "string" ? researchNotes : "", box.basedOn, box.text),
      researchNotesUpdatedAt: clock.now().toISOString(),
    };
    const [after] = await tx
      .update(properties)
      .set({ dueDiligenceData: sql`${savedData} || ${JSON.stringify(kept)}::jsonb`, updatedAt: clock.now() })
      .where(here)
      .returning();
    return { before, after };
  });
}
