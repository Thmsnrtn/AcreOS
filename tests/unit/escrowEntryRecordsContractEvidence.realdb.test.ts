/**
 * DEFECT-0276 (7), against a REAL database built from this repository: a deal
 * entering escrow emits `deal.contract_signed` on every path when, and only
 * when, the purchase agreement is evidenced.
 *
 * Before the fix the event fired from `PUT /api/deals/:id` alone. The mobile
 * swipe (`POST /api/deals/:id/advance-stage`), the bulk move and every other
 * caller of the repository's `updateDeal` (workflows, Pax, voice-call CRM
 * updates) moved a deal into escrow with no event, even with a signed
 * document on the deal.
 *
 * The evidence rule is unchanged: a signed document on the deal (signedAt set,
 * or status "signed"; "final" is not signed), else the operator's attestation
 * on that write, else nothing — the stage moves and the event does not fire.
 *
 * The workflow engine's emitter is captured, never run: no workflow executes.
 * SYNTHETIC data only; every run uses its own tagged orgs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("escrowEntryRecordsContractEvidence.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const EV = vi.hoisted(() => ({
  emitted: [] as Array<{ event: string; organizationId: number; entityId: number; data: Record<string, unknown> }>,
}));
vi.mock("../../server/services/workflow-engine", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    emitWholesaleDealEvent: (event: string, organizationId: number, entityId: number, data: Record<string, unknown>) =>
      void EV.emitted.push({ event, organizationId, entityId, data }),
  };
});

const tag = `esc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
const dealIds: Record<string, number> = {};
const docIds: Record<string, number> = {};

function signedFor(dealId: number) {
  return EV.emitted.filter((e) => e.event === "deal.contract_signed" && e.entityId === dealId);
}

// The hook is fire-and-forget behind a dynamic import, so a positive read waits
// for it; a negative one gives a leaked emit the same window, then counts.
async function emittedFor(dealId: number, ms = 40_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = signedFor(dealId);
    if (got.length || Date.now() > end) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 1500));

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function routes(): Promise<Record<string, Handler>> {
  const out: Record<string, Handler> = {};
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...args: unknown[]) => {
      if (typeof path === "string") out[`${m.toUpperCase()} ${path}`] = args[args.length - 1] as Handler;
    };
  }
  (await import("../../server/routes-deals")).registerDealRoutes(app as never);
  return out;
}
function res() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  r.send = (b: unknown) => ((r.body = b), r);
  return r;
}
const req = (id: number, body: Record<string, unknown>) => ({
  params: { id: String(id) },
  body,
  organization: { id: orgId, settings: {} },
  organizationId: orgId,
  user: { id: `${tag}-owner` },
  headers: {},
  ip: "127.0.0.1",
  socket: {},
});

describe.runIf(realDbAvailable)("entering escrow records the contract evidence on every path (DEFECT-0276 (7))", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    await import("../../server/services/dealContractEvidence"); // warm the lazy import
    const { db } = await import("../../server/db");
    const { organizations, properties, deals, generatedDocuments } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never).returning();
    const [other] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = org.id;
    otherOrgId = other.id;
    const deal = async (key: string, inOrg = orgId) => {
      const [p] = await db
        .insert(properties)
        .values({ organizationId: inOrg, apn: `${tag}-${key}`, address: `${key} Ranch Rd`, county: "Llano", state: "TX", sizeAcres: "10" } as never)
        .returning();
      const [d] = await db
        .insert(deals)
        .values({ organizationId: inOrg, propertyId: p.id, type: "acquisition", status: "accepted", acceptedAmount: "42000" } as never)
        .returning();
      dealIds[key] = d.id;
    };
    const doc = async (key: string, dealKey: string, values: Record<string, unknown>, inOrg = orgId) => {
      const [g] = await db
        .insert(generatedDocuments)
        .values({ organizationId: inOrg, dealId: dealIds[dealKey], name: `${tag} PSA ${key}`, type: "purchase_agreement", ...values } as never)
        .returning();
      docIds[key] = g.id;
    };
    for (const k of ["swipeSigned", "swipeBare", "swipeFinal", "putAttested", "bulkSigned", "repoStatusSigned", "foreignDoc"]) await deal(k);
    await doc("swipeSigned", "swipeSigned", { status: "signed", signedAt: new Date("2026-12-01T15:00:00Z") });
    // Finalized for sending, never signed: not evidence (audit of e3debe0).
    await doc("swipeFinal", "swipeFinal", { status: "final" });
    await doc("bulkSigned", "bulkSigned", { status: "signed", signedAt: new Date("2026-12-02T15:00:00Z") });
    // Status "signed" with no date is still a signature.
    await doc("repoStatusSigned", "repoStatusSigned", { status: "signed" });
    // A signed document in ANOTHER org that names this org's deal id must not
    // evidence it.
    await doc("foreignDoc", "foreignDoc", { status: "signed", signedAt: new Date("2026-12-03T15:00:00Z") }, otherOrgId);
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      // Children first, each by the key it really has. No .catch: a cleanup
      // that fails must fail the run, not leave rows behind unseen.
      // The foreign-org canary is a document in the OTHER org naming this org's
      // deal, so documents go by deal as well as by org.
      await db.execute(sql`DELETE FROM generated_documents WHERE organization_id = ${id} OR deal_id IN (SELECT id FROM deals WHERE organization_id = ${id})`);
      await db.execute(sql`DELETE FROM deal_checklists WHERE deal_id IN (SELECT id FROM deals WHERE organization_id = ${id})`);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`);
      // audit_log rows are hash-chained and cannot be deleted (the
      // audit_log_chain_block trigger), so an org that wrote one stays as an empty shell.
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${id})`);
    }
  });

  it("the mobile swipe (advance-stage) emits contract_signed when a signed document is on the deal", async () => {
    const handler = (await routes())["POST /api/deals/:id/advance-stage"];
    expect(handler, "advance-stage is registered").toBeDefined();
    const r = res();
    await handler(req(dealIds.swipeSigned, {}), r);
    expect(r.statusCode).toBe(200);
    expect(r.body.nextStatus).toBe("in_escrow");
    const got = await emittedFor(dealIds.swipeSigned);
    expect(got).toHaveLength(1);
    expect(got[0].organizationId).toBe(orgId);
    expect(got[0].data.evidence).toEqual({ kind: "signed_document", documentId: docIds.swipeSigned });
    expect(got[0].data.contractDate).toBe("2026-12-01");
    expect(got[0].data.propertyAddress).toBe("swipeSigned Ranch Rd");
    expect(got[0].data.contractPrice).toBe(42000);
  });

  it("the swipe with no evidence moves the stage and emits nothing", async () => {
    const handler = (await routes())["POST /api/deals/:id/advance-stage"];
    const r = res();
    await handler(req(dealIds.swipeBare, {}), r);
    expect(r.body.nextStatus).toBe("in_escrow");
    await settle();
    expect(signedFor(dealIds.swipeBare)).toHaveLength(0);
  });

  it("a finalized-but-unsigned document is not evidence", async () => {
    const handler = (await routes())["POST /api/deals/:id/advance-stage"];
    const r = res();
    await handler(req(dealIds.swipeFinal, {}), r);
    expect(r.body.nextStatus).toBe("in_escrow");
    await settle();
    expect(signedFor(dealIds.swipeFinal)).toHaveLength(0);
  });

  it("PUT carries the operator's attestation through the write", async () => {
    const handler = (await routes())["PUT /api/deals/:id"];
    expect(handler, "PUT is registered").toBeDefined();
    const r = res();
    await handler(req(dealIds.putAttested, { status: "in_escrow", contractSignedAttested: true }), r);
    expect(r.statusCode).toBe(200);
    const got = await emittedFor(dealIds.putAttested);
    expect(got).toHaveLength(1);
    expect(got[0].data.evidence).toEqual({ kind: "operator_attested", attestedBy: `${tag}-owner` });
  });

  it("a bulk move into escrow emits contract_signed for the evidenced deal", async () => {
    const { storage } = await import("../../server/storage");
    await storage.bulkUpdateDeals(orgId, [dealIds.bulkSigned], { status: "in_escrow" });
    const got = await emittedFor(dealIds.bulkSigned);
    expect(got).toHaveLength(1);
    expect(got[0].data.evidence).toEqual({ kind: "signed_document", documentId: docIds.bulkSigned });
    expect(got[0].data.contractDate).toBe("2026-12-02");
  });

  it("the repository's updateDeal (workflows, Pax) emits on a status-signed document", async () => {
    const { storage } = await import("../../server/storage");
    await storage.updateDeal(dealIds.repoStatusSigned, { status: "in_escrow" }, undefined, orgId);
    const got = await emittedFor(dealIds.repoStatusSigned);
    expect(got).toHaveLength(1);
    expect(got[0].data.evidence).toEqual({ kind: "signed_document", documentId: docIds.repoStatusSigned });
  });

  it("re-entering escrow is not a transition: no second event", async () => {
    const { storage } = await import("../../server/storage");
    await storage.updateDeal(dealIds.repoStatusSigned, { status: "in_escrow" }, undefined, orgId);
    await settle();
    expect(signedFor(dealIds.repoStatusSigned)).toHaveLength(1);
  });

  it("another org's signed document does not evidence this org's deal", async () => {
    const { storage } = await import("../../server/storage");
    await storage.updateDeal(dealIds.foreignDoc, { status: "in_escrow" }, undefined, orgId);
    await settle();
    expect(signedFor(dealIds.foreignDoc)).toHaveLength(0);
  });

  it("the hook reads the deal in its own org only", async () => {
    const { recordContractSignedOnEscrowEntry } = await import("../../server/services/dealContractEvidence");
    // bulkSigned is in escrow. The other org names its id WITH an attestation,
    // so the document read's own org filter cannot be what stops it: only the
    // deal read's org scope can. It must emit nothing.
    const before = signedFor(dealIds.bulkSigned).length;
    await recordContractSignedOnEscrowEntry(otherOrgId, "accepted", dealIds.bulkSigned, `${tag}-intruder`);
    expect(signedFor(dealIds.bulkSigned)).toHaveLength(before);
    // Control: the owning org does emit, so the zero above is a refusal.
    await recordContractSignedOnEscrowEntry(orgId, "accepted", dealIds.bulkSigned, null);
    expect(signedFor(dealIds.bulkSigned)).toHaveLength(before + 1);
  });
});
