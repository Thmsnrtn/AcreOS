/**
 * Pax adds a note to a record; it never replaces what a person wrote.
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
  const data = sql`(case when jsonb_typeof(${properties.dueDiligenceData}) = 'object' then ${properties.dueDiligenceData} else '{}'::jsonb end)`;
  const existing = sql`coalesce(${properties.dueDiligenceData} ->> 'researchNotes', '')`;
  const [updated] = await db
    .update(properties)
    .set({
      dueDiligenceData: sql`${data} || jsonb_build_object(
        'researchNotes', case when btrim(${existing}) = '' then ${entry}::text else ${existing} || E'\n\n' || ${entry}::text end,
        'researchNotesUpdatedAt', ${clock.now().toISOString()}::text
      )`,
      updatedAt: clock.now(),
    })
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId), ne(properties.status, "deleted")))
    .returning();
  return updated;
}
