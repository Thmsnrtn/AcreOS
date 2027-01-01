/**
 * The nightly purge, run on a real database over an activity log that is 200
 * days old: what the customer can still open, what was said to opt out, and
 * what does go.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("retentionKeepsRecords.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));

const tag = `keep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const OLD = new Date(Date.now() - 200 * 86_400_000);

describe.runIf(realDbAvailable)("the nightly purge over an old activity log — real database", () => {
  let orgId = 0;
  let leadId = 0;
  let jobId = 0;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { activityLog, importJobs, leads, organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning({ id: organizations.id });
    orgId = org.id;
    const [lead] = await db.insert(leads).values({ organizationId: orgId, firstName: "Ada", lastName: "Owner" }).returning({ id: leads.id });
    leadId = lead.id;
    const [job] = await db
      .insert(importJobs)
      .values({ organizationId: orgId, userId: `${tag}-o`, kind: "documents", status: "done" })
      .returning({ id: importJobs.id });
    jobId = job.id;
    const row = { organizationId: orgId, entityType: "lead", entityId: leadId, createdAt: OLD };
    await db.insert(activityLog).values([
      { ...row, action: "document_imported", description: "Imported document: deed.pdf", metadata: { filename: "deed.pdf", sizeBytes: 12, ref: `org/${orgId}/imports/${jobId}/0-deed.pdf` } },
      { ...row, action: "tcpa_opt_out", metadata: { inboundText: "please stop", phone: "+15125550100" } },
      { ...row, entityType: "deal", entityId: 1, action: "wire_change_reported", description: "New bank details by email" },
      { ...row, agentType: "pax", action: "update_lead" },
      { ...row, action: "updated", description: "Lead updated" },
      { ...row, action: "created", description: "Lead created" },
    ]);
    const { runDataRetention } = await import("../../server/jobs/dataRetention");
    const { failures } = await runDataRetention();
    expect(failures).toEqual([]);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    if (orgId) await deleteOrgRows(db, [orgId]);
    await pool.end();
  });

  it("the imported file is still on the lead, and its import can still be undone", async () => {
    const { listLeadDocuments, undoDocumentImport } = await import("../../server/services/importedDocuments");
    expect((await listLeadDocuments(orgId, leadId))?.map((d) => d.fileName)).toEqual(["deed.pdf"]);
    expect(await undoDocumentImport(orgId, jobId)).toEqual({ ok: true, removed: 1, keptOnHold: 0 });
    expect(await listLeadDocuments(orgId, leadId)).toEqual([]);
  });

  it("the opt-out text, the wire-change report and the Pax receipt stay; ordinary history goes", async () => {
    const { db } = await import("../../server/db");
    const { activityLog } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const left = await db.select({ action: activityLog.action, metadata: activityLog.metadata }).from(activityLog).where(eq(activityLog.organizationId, orgId));
    expect(left.map((r) => r.action).sort()).toEqual(["document_imported", "tcpa_opt_out", "update_lead", "wire_change_reported"]);
    expect(left.find((r) => r.action === "tcpa_opt_out")?.metadata).toMatchObject({ inboundText: "please stop" });
  });
});
