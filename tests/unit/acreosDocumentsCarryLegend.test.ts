/**
 * Bar (f), liability pass: every document whose body RangeMeridian authors carries
 * RangeMeridian's standing document legend, and a contract for deed is never handed
 * to the operator without the statutory disclosure its state requires.
 *
 * The PDF generators (note, deeds, offer letter, deed of trust, land contract)
 * and the contract-chain renderer already printed DISCLAIMER_DOCUMENT_TEMPLATE.
 * Four paths that emit RangeMeridian-authored legal text did not:
 *
 *   1. POST /api/generated-documents from a SYSTEM template (Purchase
 *      Agreement, Quit Claim Deed, Assignment Contract, …);
 *   2. POST /api/document-packages/:id/generate-all, the same templates in bulk;
 *   3. POST /api/documents/generate, the plain-text note / deed / offer bodies;
 *   4. the residential lease signing packet (buildLeasePacket).
 *
 * A fifth was found by the bar (f) re-pass (gap B-G4, 2026-12-21): the
 * itemised security-deposit disposition letter (buildDispositionLetter),
 * which a tenant receives, ended only with "Prepared from the lease ledger …".
 *
 * And POST /api/documents/land-contract rendered a Texas contract for deed
 * with none of the Tex. Prop. Code § 5.069 language the disclosure registry
 * says it must carry. The generator now refuses wherever the registry names a
 * requirement for a contract for deed; RangeMeridian does not author statutory text.
 *
 * Each path is DRIVEN (real routes over supertest, real seeder, real packet
 * builder, real generator) and every seeded system template is walked, not a
 * named few — a template added to the seed is covered by default. An org's
 * own template is its own text: the control proves no legend is stamped on it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { getTableName } from "drizzle-orm";

const H = vi.hoisted(() => {
  const inserted: any[] = [];
  const rows: Record<string, any[]> = {};
  let tableName: (t: any) => string = () => "";
  const chain = (table: any): any => {
    const c: any = {};
    for (const m of ["where", "limit", "orderBy", "innerJoin", "leftJoin"]) c[m] = () => c;
    c.then = (f: any, r: any) => {
      let name = "";
      try { name = tableName(table); } catch { /* not a table */ }
      return Promise.resolve(rows[name] ?? []).then(f, r);
    };
    return c;
  };
  const dbMock: any = {
    select: () => ({ from: (t: any) => chain(t) }),
    insert: () => ({
      values: (v: any) => {
        inserted.push(...(Array.isArray(v) ? v : [v]));
        const p: any = Promise.resolve([]);
        p.returning = async () => [];
        return p;
      },
    }),
    execute: async () => ({ rows: [] }),
  };
  const state = {
    templates: new Map<number, any>(),
    created: [] as any[],
    pkg: null as any,
    pkgUpdate: null as any,
  };
  const storageMock: any = {
    getDocumentTemplate: async (_org: number, id: number) => state.templates.get(Number(id)),
    createGeneratedDocument: async (doc: any) => {
      state.created.push(doc);
      return { id: state.created.length, ...doc };
    },
    getDocumentPackage: async () => state.pkg,
    updateDocumentPackage: async (_id: number, upd: any) => {
      state.pkgUpdate = upd;
      return { ...state.pkg, ...upd };
    },
    getDeal: async () => undefined,
    getProperty: async (_org: number, id: number) =>
      id === 9
        ? { id: 9, organizationId: 42, county: "Maury", state: "TN", apn: "071-012.00", legalDescription: "Lot 4", address: "1 County Rd" }
        : undefined,
    getNote: async (_org: number, id: number) =>
      id === 3
        ? { id: 3, organizationId: 42, borrowerId: 11, propertyId: 9, originalPrincipal: "40000", interestRate: "9", monthlyPayment: "500", termMonths: 120, startDate: "2026-01-01", firstPaymentDate: "2026-02-01", lateFeeAmount: null, lateFeePercent: null, gracePeriodDays: 10 }
        : undefined,
    getLead: async (_org: number, id: number) =>
      id === 11 ? { id: 11, organizationId: 42, firstName: "Ada", lastName: "Seller", address: "2 Elm", city: "Columbia", state: "TN", zip: "38401" } : undefined,
  };
  return {
    inserted, rows, dbMock, storageMock, state,
    setTableName: (f: (t: any) => string) => { tableName = f; },
  };
});

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: H.dbMock }));
vi.mock("../../server/storage", () => ({ storage: H.storageMock, db: H.dbMock }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "7" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 42, name: "Acre Holdings", legalEntityName: "Acre Holdings LLC" };
    next();
  },
}));
vi.mock("../../server/middleware/idempotency", () => ({
  idempotencyMiddleware: (_req: any, _res: any, next: any) => next(),
}));

import { documentsRepo } from "../../server/storage/documentsRepo";
import { registerDocSystemRoutes } from "../../server/routes-doc-system";
import { registerDocumentRoutes } from "../../server/routes-documents";
import { DISCLAIMER_DOCUMENT_TEMPLATE } from "../../server/services/legalDisclaimers";
import { buildLeasePacket } from "../../server/services/rental/leaseSigningPacket";
import { buildDispositionLetter } from "../../server/services/rental/depositDisposition";
import { generateLandContract } from "../../server/services/documents";
import { DisclosureRequiredError, DISCLOSURE_REQUIREMENTS } from "../../server/services/disclosureRegistry";

H.setTableName(getTableName);

const app = express();
app.use(express.json());
registerDocSystemRoutes(app);
registerDocumentRoutes(app);

let seeded: any[] = [];

/**
 * 2026-12-31: a template is made whole or refused, so what these fixtures' deal
 * and property don't say is typed in, as a person would.
 */
const TYPED = Object.fromEntries([
  "seller_name", "seller_address", "buyer_address", "buyer_phone", "buyer_email", "closing_date", "legal_description",
  "offer_date", "offer_expiration_date", "borrower_name", "borrower_address", "lender_name", "lender_address",
  "principal_amount", "interest_rate", "monthly_payment", "term_months", "first_payment_date", "maturity_date", "note_date",
  "deed_date", "consideration_amount",
].map((name) => [name, "typed"]));

beforeEach(async () => {
  H.inserted.length = 0;
  await (documentsRepo.seedSystemTemplates as any).call({});
  seeded = [...H.inserted];
  H.state.templates.clear();
  seeded.forEach((t, i) => H.state.templates.set(i + 1, { id: i + 1, organizationId: null, ...t }));
  H.state.created.length = 0;
  H.state.pkg = null;
  H.state.pkgUpdate = null;
  for (const k of Object.keys(H.rows)) delete H.rows[k];
  // Unrestricted state + resolvable parties, so neither the wholesaler gate
  // nor the party check is what decides the outcome.
  H.rows.wholesaler_state_rules = [{ state: "TN", status: "unrestricted", recommendation: "assignment_ok", citation: null, summary: null, attorneyReviewedAt: new Date("2026-12-01T00:00:00Z") }];
  H.rows.organizations = [{ legalEntityName: "Acre Holdings LLC" }];
  H.rows.deals = [{ id: 5, organizationId: 42, propertyId: 9, type: "acquisition", status: "under_contract", acceptedAmount: "40000" }];
  H.rows.properties = [{ id: 9, organizationId: 42, address: "1 County Rd", city: "Columbia", state: "TN", zip: "38401", county: "Maury", apn: "071-012.00", sizeAcres: "10", sellerId: null, buyerId: null }];
  H.rows.contract_assignments = [{ id: 1, organizationId: 42, dealId: 5, endBuyerName: "Riverbend Land Co", assignmentFeeCents: 500000, originalContractDate: "2026-09-01", status: "draft" }];
});

describe("system templates carry the document legend", () => {
  it("the seed is the population (vacuity floor)", () => {
    expect(seeded.length).toBeGreaterThanOrEqual(3);
    expect(seeded.every((t) => t.isSystemTemplate === true)).toBe(true);
    // Not already in the template text — the writer must add it.
    expect(seeded.some((t) => String(t.content).includes(DISCLAIMER_DOCUMENT_TEMPLATE))).toBe(false);
  });

  it("POST /api/generated-documents: every seeded system template yields a body ending in the legend", async () => {
    for (let id = 1; id <= seeded.length; id++) {
      H.state.created.length = 0;
      const res = await request(app).post("/api/generated-documents").send({ templateId: id, dealId: 5, propertyId: 9, variables: TYPED });
      expect(res.status, `${seeded[id - 1].name}: ${JSON.stringify(res.body)}`).toBe(201);
      const content: string = H.state.created[0].content;
      expect(content, seeded[id - 1].name).toContain(DISCLAIMER_DOCUMENT_TEMPLATE);
      expect(content.trimEnd().endsWith("</em></p>"), seeded[id - 1].name).toBe(true);
      // Exactly once.
      expect(content.split(DISCLAIMER_DOCUMENT_TEMPLATE).length - 1).toBe(1);
    }
  });

  it("POST /api/document-packages/:id/generate-all: every seeded system template, in one package", async () => {
    H.state.pkg = {
      id: 3, organizationId: 42, dealId: 5, propertyId: 9,
      documents: seeded.map((t, i) => ({ templateId: i + 1, name: t.name })),
    };
    // 2026-12-31: what is typed belongs to one template, so each is given its own.
    const answers = Object.fromEntries(seeded.map((_t, i) => [i + 1, TYPED]));
    const res = await request(app).post("/api/document-packages/3/generate-all").send({ answers });
    expect(res.status).toBe(200);
    expect(H.state.created).toHaveLength(seeded.length);
    for (const doc of H.state.created) {
      expect(doc.content, doc.name).toContain(DISCLAIMER_DOCUMENT_TEMPLATE);
    }
  });

  it("control: an organization's own template is its own text — no legend stamped on it", async () => {
    H.state.templates.set(99, {
      id: 99, organizationId: 42, isSystemTemplate: false, name: "Our attorney's PSA", type: "purchase_agreement",
      content: "<h1>PSA</h1><p>{{property_address}}</p>",
    });
    const res = await request(app).post("/api/generated-documents").send({ templateId: 99, propertyId: 9 });
    expect(res.status).toBe(201);
    expect(H.state.created[0].content).not.toContain(DISCLAIMER_DOCUMENT_TEMPLATE);
  });
});

describe("POST /api/documents/generate: the plain-text bodies carry the legend", () => {
  for (const [type, entityType, entityId] of [
    ["promissory_note", "note", 3],
    ["deed", "property", 9],
    ["offer_letter", "lead", 11],
  ] as const) {
    it(type, async () => {
      const res = await request(app).post("/api/documents/generate").send({ type, entityType, entityId });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.content).toContain(DISCLAIMER_DOCUMENT_TEMPLATE);
    });
  }
});

describe("the lease signing packet carries the legend", () => {
  it("buildLeasePacket body ends with it", () => {
    const packet = buildLeasePacket({
      lease: {
        id: 1, propertyId: 9, unitLabel: null, status: "draft", startDate: "2027-01-01", endDate: "2027-12-31",
        monthlyRentCents: 150000, rentDueDayOfMonth: 1, securityDepositCents: 150000, petDepositCents: 0,
        isSection8: false, hapPortionCents: null, tenantPortionCents: null, state: "TN",
        liabilityModel: "joint_and_several", versionNumber: 1, notes: null, leadPaintDisclosureAttachedAt: null,
      } as any,
      tenants: [{ id: 1, firstName: "Ada", lastName: "Tenant", email: "ada@example.com" } as any],
      addendums: [],
      landlordName: "Acre Holdings LLC",
      landlordEmail: "owner@example.com",
      propertyAddress: "1 County Rd",
      requiresLeadPaintDisclosure: false,
      signerIdSeed: "lease-1",
    });
    expect(packet.bodyMarkdown).toContain(DISCLAIMER_DOCUMENT_TEMPLATE);
    expect(packet.bodyMarkdown.trimEnd().endsWith(`${DISCLAIMER_DOCUMENT_TEMPLATE}_`)).toBe(true);
  });
});

describe("the security-deposit disposition letter carries the legend (B-G4)", () => {
  const base = {
    landlordName: "Acre Holdings LLC",
    landlordContact: "owner@example.com",
    propertyAddress: "1 County Rd",
    unitLabel: null,
    tenantNames: ["Ada Tenant"],
    forwardingAddress: "9 New St, Columbia TN",
    heldCents: 150000,
    moveOutDate: "2027-01-31",
    deadline: { known: false, unknownReason: "No encoded deadline." } as any,
    letterDate: "2027-02-05",
    state: "TN",
  };
  it.each([
    ["full refund, no deductions", []],
    ["itemised deductions", [{ description: "Carpet cleaning, bedroom 2", amountCents: 20000 }]],
    ["deductions beyond the deposit", [{ description: "Replace broken patio door", amountCents: 200000 }]],
  ])("buildDispositionLetter ends with it exactly once: %s", (_label, deductions) => {
    const letter = buildDispositionLetter({ ...base, deductions });
    expect(letter.markdown.split(DISCLAIMER_DOCUMENT_TEMPLATE).length - 1).toBe(1);
    expect(letter.markdown.trimEnd().endsWith(`_${DISCLAIMER_DOCUMENT_TEMPLATE}_`)).toBe(true);
    // The provenance line stays; the legend follows it rather than replacing it.
    expect(letter.markdown).toContain("Prepared from the lease ledger and the move-out inspection of record.");
  });
});

describe("a contract for deed is refused where its state requires a disclosure RangeMeridian cannot author", () => {
  const base = {
    vendorName: "Acre Holdings LLC", vendorAddress: "1 Main", vendeeName: "Ada Buyer", vendeeAddress: "2 Elm",
    propertyAddress: "1 County Rd", propertyDescription: "Lot 4", purchasePrice: 40000, downPayment: 4000,
    monthlyPayment: 500, interestRate: 9, firstPaymentDate: "2027-02-01", county: "Hays", executionDate: "2027-01-01",
    orgName: "Acre Holdings",
  };

  // Population: every registry row for a contract for deed, not a named state.
  const cfdStates = DISCLOSURE_REQUIREMENTS.filter((r) => r.docType === "contract_for_deed").map((r) => r.state);

  it("the registry names at least one (vacuity floor)", () => {
    expect(cfdStates.length).toBeGreaterThanOrEqual(1);
  });

  for (const st of ["TX", "tx", " Tx "]) {
    it(`generator refuses state ${JSON.stringify(st)}`, async () => {
      await expect(generateLandContract({ ...base, state: st })).rejects.toBeInstanceOf(DisclosureRequiredError);
    });
  }

  it("every registered contract-for-deed state is refused by the generator", async () => {
    for (const st of cfdStates) {
      await expect(generateLandContract({ ...base, state: st }), st).rejects.toBeInstanceOf(DisclosureRequiredError);
    }
  });

  it("the route answers 422 DISCLOSURE_MISSING naming the statute, and sends no PDF", async () => {
    const res = await request(app).post("/api/documents/land-contract").send({ ...base, state: "TX" });
    expect(res.status).toBe(422);
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(res.body.details.code).toBe("DISCLOSURE_MISSING");
    expect(res.body.details.state).toBe("TX");
    expect(res.body.details.statute).toMatch(/5\.069/);
  });

  it("control: a state with no registered requirement still renders the PDF", async () => {
    const buf = await generateLandContract({ ...base, state: "AZ", county: "Mohave" });
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    const res = await request(app).post("/api/documents/land-contract").send({ ...base, state: "AZ", county: "Mohave" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/pdf/);
  });
});
