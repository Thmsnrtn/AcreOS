/**
 * A contract assignment follows its document's signing state — against a real
 * database, because what matters is a WHERE clause: the organization scope, the
 * document link, and the compare-and-set on the status read.
 *
 * Reproduces the wholesale walk of 2026-12-03, step 8: an assignment linked to
 * a document that is dispatched and then fully signed must read
 * `sent_for_signature` and then `signed`, with no operator PATCH. Around it:
 * another organization's call moves nothing; a cancelled assignment on the same
 * document is never resurrected; an assignment on a different document is not
 * touched; and the call is idempotent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("assignmentFollowsItsDocument.db");

describe.runIf(realDbAvailable)("contract assignments follow their document on the signing rail", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let eq: typeof import("drizzle-orm").eq;
  let inArray: typeof import("drizzle-orm").inArray;
  let mirror: typeof import("../../server/services/wholesale/assignmentSigningMirror").mirrorAssignmentsForDocument;

  const tag = `asgmirror-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let A = 0;
  let B = 0;
  let doc = 0;
  let otherDoc = 0;
  let live = 0;
  let cancelled = 0;
  let elsewhere = 0;
  let raced = 0;
  let racedDoc = 0;

  const statusOf = async (id: number) => {
    const [row] = await db
      .select({ status: s.contractAssignments.status })
      .from(s.contractAssignments)
      .where(eq(s.contractAssignments.id, id));
    return row?.status;
  };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ mirrorAssignmentsForDocument: mirror } = await import("../../server/services/wholesale/assignmentSigningMirror"));

    const [a] = await db.insert(s.organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-owner-a` }).returning();
    const [b] = await db.insert(s.organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-owner-b` }).returning();
    A = a.id;
    B = b.id;

    const [prop] = await db.insert(s.properties).values({
      organizationId: A, apn: `${tag}-apn`, county: "Harris", state: "TX", sizeAcres: "0.5",
    } as never).returning();
    const [deal] = await db.insert(s.deals).values({ organizationId: A, propertyId: prop.id, type: "acquisition" } as never).returning();
    const [d1] = await db.insert(s.generatedDocuments).values({
      organizationId: A, dealId: deal.id, name: `${tag}-assignment`, type: "assignment_of_contract", status: "draft",
    }).returning();
    const [d2] = await db.insert(s.generatedDocuments).values({
      organizationId: A, dealId: deal.id, name: `${tag}-other`, type: "assignment_of_contract", status: "draft",
    }).returning();
    doc = d1.id;
    otherDoc = d2.id;

    const insert = async (status: string, generatedDocumentId: number) => {
      const [row] = await db.insert(s.contractAssignments).values({
        organizationId: A, dealId: deal.id, endBuyerName: `${tag}-buyer`, assignmentFeeCents: 1_100_000,
        generatedDocumentId, status: status as never,
      }).returning();
      return row.id;
    };
    live = await insert("doc_generated", doc);
    cancelled = await insert("cancelled", doc);
    elsewhere = await insert("doc_generated", otherDoc);

    const [d3] = await db.insert(s.generatedDocuments).values({
      organizationId: A, dealId: deal.id, name: `${tag}-raced`, type: "assignment_of_contract", status: "draft",
    }).returning();
    racedDoc = d3.id;
    // Cancelled by the operator AFTER the mirror read it as doc_generated.
    raced = await insert("cancelled", racedDoc);
  });

  afterAll(async () => {
    if (!A) return;
    await db.delete(s.contractAssignments).where(inArray(s.contractAssignments.organizationId, [A, B]));
    await db.delete(s.generatedDocuments).where(inArray(s.generatedDocuments.organizationId, [A, B]));
    await db.delete(s.deals).where(inArray(s.deals.organizationId, [A, B]));
    await db.delete(s.properties).where(inArray(s.properties.organizationId, [A, B]));
    await db.delete(s.organizations).where(inArray(s.organizations.id, [A, B]));
  });

  it("another organization's dispatch moves nothing", async () => {
    expect(await mirror(B, doc, "dispatched")).toEqual([]);
    expect(await statusOf(live)).toBe("doc_generated");
  });

  it("dispatch moves the live assignment to sent_for_signature, and only it", async () => {
    expect(await mirror(A, doc, "dispatched")).toEqual([live]);
    expect(await statusOf(live)).toBe("sent_for_signature");
    expect(await statusOf(cancelled)).toBe("cancelled");
    expect(await statusOf(elsewhere)).toBe("doc_generated");
  });

  it("a repeated dispatch is a no-op", async () => {
    expect(await mirror(A, doc, "dispatched")).toEqual([]);
  });

  it("another organization's completion moves nothing", async () => {
    expect(await mirror(B, doc, "completed")).toEqual([]);
    expect(await statusOf(live)).toBe("sent_for_signature");
  });

  it("completion moves it to signed; cancelled and other documents stay put", async () => {
    expect(await mirror(A, doc, "completed")).toEqual([live]);
    expect(await statusOf(live)).toBe("signed");
    expect(await statusOf(cancelled)).toBe("cancelled");
    expect(await statusOf(elsewhere)).toBe("doc_generated");
  });

  it("an operator change that lands between the read and the write wins (compare-and-set)", async () => {
    // The mirror reads the row, then writes it. Simulate the operator PATCH
    // landing in between: the read returns the stale `doc_generated`, while
    // the row in the database is already `cancelled`. Without the status
    // compare in the UPDATE, completion would overwrite the cancellation.
    const stale = [{ id: raced, status: "doc_generated" }];
    const spy = vi.spyOn(db, "select").mockReturnValueOnce({
      from: () => ({ where: async () => stale }),
    } as never);
    try {
      expect(await mirror(A, racedDoc, "completed")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(raced)).toBe("cancelled");
  });

  it("a repeated completion is a no-op", async () => {
    expect(await mirror(A, doc, "completed")).toEqual([]);
    expect(await statusOf(live)).toBe("signed");
  });
});
