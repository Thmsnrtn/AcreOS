/**
 * A tax list uploaded again, for owners who are already leads: fill what is
 * blank on the lead and change nothing else, so nobody's own edits are lost
 * (founder decision 2026-12-28).
 *
 * The owner's name, address and the parcel's facts are separate questions. A
 * parcel can change hands between two lists, so a mailing address is taken
 * only when the list names the same owner: otherwise a letter addressed to the
 * old owner would go to the new one's house. Deleted and opted-out leads are
 * left alone.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { activityEvents, leads, type InsertActivityEvent, type InsertLead, type Lead } from "@shared/schema";
import { parcelStateOfLead, propertyStateNote, stateAtEndOfAddress, stateCodeOf } from "@shared/leads/parcelState";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { leadNotOptedOutSql } from "../leadContactability";

const PARCEL_FIELDS = [
  "propertyAddress", "acreage", "assessedValue", "estimatedValue", "taxDelinquent", "taxDelinquentAmount", "taxDelinquentYears",
] as const;
const MAILING_FIELDS = ["address", "city", "state", "zip"] as const;

export type ListedLead = Pick<InsertLead, "firstName" | "lastName" | (typeof PARCEL_FIELDS)[number] | (typeof MAILING_FIELDS)[number]>;

const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && !v.trim());
const plain = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9 ]/g, "").replace(/\s+/g, " ").trim();
/** "SMITH, JOHN" and "John Smith" are one owner. */
const nameOf = (l: Pick<ListedLead, "firstName" | "lastName">) => plain(`${l.firstName ?? ""} ${l.lastName ?? ""}`).split(" ").sort().join(" ");
/** What the importer writes when the list had no owner's name. */
const NO_NAME = nameOf({ firstName: "Unknown", lastName: "Owner" });
const sameZip = (a: unknown, b: unknown) => plain(a).slice(0, 5) === plain(b).slice(0, 5);

/** The blank fields of `lead` that `row` can fill, with what to put in them. */
function blanksToFill(lead: Lead, row: ListedLead): Partial<Lead> {
  const fill: Record<string, unknown> = {};
  for (const field of PARCEL_FIELDS) if (blank(lead[field]) && !blank(row[field])) fill[field] = row[field];

  const listed = nameOf(row);
  const unnamed = nameOf(lead) === NO_NAME;
  if (listed !== NO_NAME && unnamed) Object.assign(fill, { firstName: row.firstName, lastName: row.lastName });
  if (listed === NO_NAME || (!unnamed && listed !== nameOf(lead)) || blank(row.address)) return fill as Partial<Lead>;
  // The list gives a street but no state: the state on the lead may not complete it.
  if (blank(row.state)) return fill as Partial<Lead>;

  const parcelState = parcelStateOfLead(lead);
  if (blank(lead.address) && blank(lead.city) && blank(lead.zip) && (blank(lead.state) || lead.state === parcelState)) {
    // No mailing address yet. A state on its own is the parcel's, put there by
    // the first import; the parcel keeps it in the notes when mail goes elsewhere.
    for (const field of MAILING_FIELDS) if (!blank(row[field])) fill[field] = row[field];
    const stillSaid = stateAtEndOfAddress(String(fill.propertyAddress ?? lead.propertyAddress ?? ""));
    const code = stateCodeOf(parcelState);
    if (fill.state && fill.state !== lead.state && !stillSaid && code && !(lead.notes ?? "").includes(propertyStateNote(code))) {
      fill.notes = [lead.notes, propertyStateNote(code)].filter(Boolean).join("\n");
    }
  } else if (MAILING_FIELDS.every((f) => blank(lead[f]) || blank(row[f]) || (f === "zip" ? sameZip(lead.zip, row.zip) : plain(lead[f]) === plain(row[f])))) {
    // Part of the same address: complete it. A different address is an edit or a move, and stays.
    for (const field of MAILING_FIELDS) if (blank(lead[field]) && !blank(row[field])) fill[field] = row[field];
  }
  return fill as Partial<Lead>;
}

const WORDS: Partial<Record<keyof Lead, string>> = {
  firstName: "owner's name", address: "mailing address", city: "mailing address", state: "mailing address", zip: "mailing address",
  propertyAddress: "property address", acreage: "acreage", assessedValue: "assessed value", estimatedValue: "market value",
  taxDelinquent: "tax status", taxDelinquentAmount: "taxes owed", taxDelinquentYears: "years delinquent",
};

/** Returns how many leads had something filled in. */
export async function fillBlankLeadFields(organizationId: number, listed: Map<number, ListedLead>): Promise<number> {
  if (listed.size === 0) return 0;
  return db.transaction(async (tx) => {
    // Locked, so an edit made while the list uploads is seen and kept.
    const theirs = await tx.select().from(leads).where(and(
      eq(leads.organizationId, organizationId),
      inArray(leads.id, Array.from(listed.keys())),
      isNull(leads.deletedAt),
      leadNotOptedOutSql(),
    )).orderBy(leads.id).for("update");
    const lines: InsertActivityEvent[] = [];
    for (const lead of theirs) {
      const fill = blanksToFill(lead, listed.get(lead.id)!);
      if (Object.keys(fill).length === 0) continue;
      await tx.update(leads).set({ ...fill, updatedAt: clock.now() })
        .where(and(eq(leads.id, lead.id), eq(leads.organizationId, organizationId)));
      const filled = new Set((Object.keys(fill) as Array<keyof Lead>).map((k) => WORDS[k]).filter(Boolean));
      lines.push({
        organizationId,
        entityType: "lead",
        entityId: lead.id,
        eventType: "list_blanks_filled",
        description: `A tax list uploaded again filled in what was blank: ${Array.from(filled).join(", ")}. Nothing already entered was changed.`,
        eventDate: clock.now(),
      });
    }
    if (lines.length > 0) await tx.insert(activityEvents).values(lines);
    return lines.length;
  });
}
