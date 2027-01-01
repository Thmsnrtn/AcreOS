/**
 * DEFECT-0171: both MCP servers read the WHOLE book.
 *
 * `server/mcp/index.ts` (/mcp) and `server/mcp-server.ts` (the legacy JSON
 * runner) loaded the capped getters (the newest 5000 leads, properties,
 * deals and notes), filtered and counted in JS, and answered an external
 * caller as if that slice were the book.
 *
 * This seeds 5000 FRESH rows of each kind in front of a few OLD ones, and
 * drives the real tool handlers: the /mcp tools through `createMcpServer`,
 * and the legacy runner through `mcpHandler` with a real API key on a real
 * integration row. Every expected id and number below is counted by hand
 * from the seed.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("mcpReadsWholeBook");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;
const API_KEY = `mcp_test_${suffix}`;

describeReal("the MCP servers read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  const id: Record<string, number> = {};

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const mkOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `MCP ${tag} ${suffix}`, slug: `mcp-${tag}-${suffix}`, ownerId: `mcp-${tag}-owner-${suffix}` })
          .returning()
      )[0].id as number;
    orgId = await mkOrg("book");
    otherOrgId = await mkOrg("other");

    await db
      .insert(schema.organizationIntegrations)
      .values({ organizationId: orgId, provider: "mcp_api_key", isEnabled: true, credentials: { apiKey: API_KEY } });

    const old = new Date("2020-01-15T12:00:00Z");
    const later = (days: number) => new Date(old.getTime() + days * 86_400_000);

    // ── OLD properties ──
    const prop = async (key: string, v: Record<string, unknown>, org = orgId) => {
      const [p] = await db
        .insert(schema.properties)
        .values({ organizationId: org, apn: `MCP-${suffix}-${key}`, sizeAcres: "1", createdAt: old, ...v } as any)
        .returning();
      id[key] = p.id;
    };
    await prop("P1", { status: "owned", state: "AZ", county: "Cochise", createdAt: later(1) });
    await prop("P2", { status: "owned", state: "az", county: "COCHISE County", createdAt: later(2) });
    await prop("P3", { status: "sold", state: "AZ", county: "Cochise", createdAt: later(3) });
    await prop("P4", { status: "deleted", state: "AZ", county: "Cochise", createdAt: later(4) });
    await prop("P5", { status: "owned", state: "NM", county: "Cochise", createdAt: later(5) });
    // JS upper-cases "ß" to "SS"; Postgres leaves it "ß". Only the JS rule
    // matches it to state "ss": a SQL-only filter would drop it.
    await prop("P6", { status: "owned", state: "ß", county: "Sharp", createdAt: later(6) });
    // Another org's parcel, which matches every filter.
    await prop("PX", { status: "owned", state: "AZ", county: "Cochise", createdAt: later(7) }, otherOrgId);

    // ── OLD leads ──
    const lead = async (key: string, v: Record<string, unknown>, org = orgId) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: org, firstName: "Old", lastName: key, status: "new", createdAt: old, ...v })
        .returning();
      id[key] = l.id;
    };
    await lead("L1", { state: "AZ", address: "1 Ranch Rd, Cochise County", score: 80, createdAt: later(1) });
    await lead("L2", { state: "az", address: "COCHISE", score: null, createdAt: later(2) });
    await lead("L3", { state: "AZ", address: "Cochise", score: 90, status: "dead", createdAt: later(3) });
    await lead("L4", { state: "AZ", address: "Cochise", score: 99, deletedAt: new Date(), createdAt: later(4) });
    await lead("L5", { state: "AZ", address: "Pima", score: 99, createdAt: later(5) });
    await lead("LX", { state: "AZ", address: "Cochise", score: 99, createdAt: later(6) }, otherOrgId);

    // ── OLD deals (on P1) ──
    const deal = async (key: string, v: Record<string, unknown>, org = orgId) => {
      const [d] = await db
        .insert(schema.deals)
        .values({ organizationId: org, propertyId: id.P1, type: "acquisition", createdAt: old, ...v } as any)
        .returning();
      id[key] = d.id;
    };
    await deal("D1", { status: "closed", offerAmount: "100", acceptedAmount: "150", createdAt: later(1) });
    await deal("D2", { status: "closed", offerAmount: "200", createdAt: later(2) });
    await deal("D3", { status: "cancelled", offerAmount: "50", createdAt: later(3) });
    await deal("D4", { status: "deleted", offerAmount: "7777", acceptedAmount: "7777", createdAt: later(4) });

    // ── OLD notes: one active, one defaulted ──
    const noteBase = {
      organizationId: orgId,
      interestRate: "6.00",
      termMonths: 120,
      startDate: old,
      firstPaymentDate: new Date("2020-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      createdAt: old,
    };
    await db.insert(schema.notes).values({ ...noteBase, status: "active", originalPrincipal: "1200", currentBalance: "1000", monthlyPayment: "100" } as any);
    await db.insert(schema.notes).values({ ...noteBase, status: "defaulted", originalPrincipal: "500", currentBalance: "300", monthlyPayment: "50" } as any);

    // ── 5000 FRESH rows of each, newer than everything above, matching no filter ──
    const t0 = Date.now();
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.properties).values(
        gs.map((g) => ({ organizationId: orgId, apn: `MCP-${suffix}-F${g}`, sizeAcres: "1", state: "TX", county: "Travis", status: "prospect", createdAt: at(g) })) as any,
      );
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `L${g}`, state: "TX", address: "Austin", score: 10, status: "contacted", createdAt: at(g) })),
      );
      await db.insert(schema.deals).values(
        gs.map((g) => ({ organizationId: orgId, propertyId: id.P1, type: "acquisition", status: "negotiating", offerAmount: "1", createdAt: at(g) })) as any,
      );
      await db.insert(schema.notes).values(
        gs.map((g) => ({ ...noteBase, status: "paid_off", originalPrincipal: "10", currentBalance: "0", monthlyPayment: "1", createdAt: at(g) })) as any,
      );
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq, inArray } = drizzle;
    const orgs = [orgId, otherOrgId].filter(Boolean);
    await db.delete(schema.organizationIntegrations).where(inArray(schema.organizationIntegrations.organizationId, orgs));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgs));
    await db.delete(schema.deals).where(inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.activityLog).where(inArray(schema.activityLog.organizationId, orgs)).catch(() => undefined);
    for (const o of orgs) await db.delete(schema.organizations).where(eq(schema.organizations.id, o));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const props = await storage.getProperties(orgId);
    expect(props.some((p: { state: string | null }) => p.state !== "TX")).toBe(false);
    const leads = await storage.getLeads(orgId);
    expect(leads.some((l: { state: string | null }) => l.state !== "TX")).toBe(false);
    const deals = await storage.getDeals(orgId);
    expect(deals.some((d: { status: string }) => d.status === "closed")).toBe(false);
    const notes = await storage.getNotes(orgId);
    expect(notes.some((n: { status: string }) => n.status === "active")).toBe(false);
  }, 60_000);

  // ── /mcp ────────────────────────────────────────────────────────────────
  const mcpTool = async (name: string, args: Record<string, unknown>) => {
    const { createMcpServer } = await import("../../server/mcp/index");
    const server = createMcpServer({ organizationId: orgId, scopes: "all" });
    const reg = (server as any)._registeredTools[name];
    const out = await reg.handler(args, {});
    expect(out.isError, JSON.stringify(out)).toBeFalsy();
    const text: string = out.content[0].text;
    const nl = text.indexOf("\n");
    return { header: text.slice(0, nl), data: JSON.parse(text.slice(nl + 1)) };
  };

  it("/mcp search_properties finds and counts old parcels, with the JS case rule, in this org only", async () => {
    const r = await mcpTool("search_properties", { state: "AZ", county: "cochise", limit: 20 });
    expect(r.header).toBe("Found 3 of 3 matching properties:");
    expect(r.data.map((p: { id: number }) => p.id)).toEqual([id.P3, id.P2, id.P1]);

    const owned = await mcpTool("search_properties", { state: "AZ", county: "cochise", status: "owned", limit: 1 });
    expect(owned.header).toBe("Found 1 of 2 matching properties:");
    expect(owned.data.map((p: { id: number }) => p.id)).toEqual([id.P2]);

    const sharp = await mcpTool("search_properties", { state: "ss" });
    expect(sharp.data.map((p: { id: number }) => p.id)).toEqual([id.P6]);

    const sold = await mcpTool("search_properties", { status: "sold" });
    expect(sold.header).toBe("Found 1 of 1 matching properties:");

    // A filtered search wider than one page: every page is read, and counted.
    const tx = await mcpTool("search_properties", { state: "tx", county: "TRAV", limit: 1 });
    expect(tx.header).toBe(`Found 1 of ${FRESH} matching properties:`);
    expect(tx.data.map((p: { apn: string }) => p.apn)).toEqual([`MCP-${suffix}-F${FRESH}`]);
  }, 60_000);

  it("/mcp search_leads finds and counts old leads (address match, score floor, status), live and in this org only", async () => {
    const r = await mcpTool("search_leads", { state: "AZ", county: "cochise" });
    expect(r.header).toBe("Found 3 of 3 matching leads:");
    expect(r.data.map((l: { id: number }) => l.id)).toEqual([id.L3, id.L2, id.L1]);

    const scored = await mcpTool("search_leads", { state: "AZ", county: "cochise", minScore: 50 });
    expect(scored.data.map((l: { id: number }) => l.id)).toEqual([id.L3, id.L1]);

    const tx = await mcpTool("search_leads", { state: "tx", county: "AUSTIN", limit: 1 });
    expect(tx.header).toBe(`Found 1 of ${FRESH} matching leads:`);
    expect(tx.data.map((l: { lastName: string }) => l.lastName)).toEqual([`L${FRESH}`]);

    const floorOnly = await mcpTool("search_leads", { minScore: 50 });
    expect(floorOnly.header).toBe("Found 3 of 3 matching leads:");
    expect(floorOnly.data.map((l: { id: number }) => l.id)).toEqual([id.L5, id.L3, id.L1]);

    const dead = await mcpTool("search_leads", { status: "dead" });
    expect(dead.data.map((l: { id: number }) => l.id)).toEqual([id.L3]);
  }, 60_000);

  it("/mcp get_deals counts every deal of the stage, newest first, never an administrative one", async () => {
    const r = await mcpTool("get_deals", { stage: "closed", limit: 1 });
    expect(r.header).toBe("Found 1 of 2 deals:");
    expect(r.data.map((d: { id: number }) => d.id)).toEqual([id.D2]);
    const all = await mcpTool("get_deals", { limit: 1 });
    expect(all.header).toBe(`Found 1 of ${FRESH + 3} deals:`);
  }, 60_000);

  it("/mcp get_portfolio_summary counts and sums the whole book", async () => {
    const r = await mcpTool("get_portfolio_summary", {});
    expect(r.data.leads).toEqual({ total: FRESH + 4, byStatus: { contacted: FRESH, new: 3, dead: 1 } });
    expect(r.data.properties).toEqual({ total: FRESH + 5, byStatus: { prospect: FRESH, owned: 4, sold: 1 } });
    expect(r.data.deals.total).toBe(FRESH + 3);
    expect(r.data.deals.byStatus).toEqual({ negotiating: FRESH, closed: 2, cancelled: 1 });
    // (2027-01-01) The open deals only, as Today and the Deals page say it: 5000 × $1.
    // It used to add the closed deals' $300 and the cancelled one's $50.
    expect(r.data.deals.pipelineValue).toBe(FRESH);
    // The one active note; the 5000 fresh notes are paid off.
    expect(r.data.finance).toEqual({ activeNotes: 1, monthlyCashflow: 100, totalOutstanding: 1000 });
  }, 60_000);

  // ── legacy runner ───────────────────────────────────────────────────────
  const legacy = async (tool: string, params: Record<string, unknown> = {}) => {
    const { mcpHandler } = await import("../../server/mcp-server");
    const res: any = {
      statusCode: 200,
      body: undefined as any,
      status(c: number) {
        this.statusCode = c;
        return this;
      },
      json(b: unknown) {
        this.body = b;
        return this;
      },
      setHeader() {},
    };
    await mcpHandler({ headers: { authorization: `Bearer ${API_KEY}` }, body: { tool, params } } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    return res.body.result;
  };

  it("legacy get_leads / get_properties / get_deals find old rows by status", async () => {
    expect((await legacy("get_leads", { status: "dead" })).map((l: { id: number }) => l.id)).toEqual([id.L3]);
    expect((await legacy("get_properties", { status: "sold" })).map((p: { id: number }) => p.id)).toEqual([id.P3]);
    expect((await legacy("get_deals", { stage: "closed" })).map((d: { id: number }) => d.id)).toEqual([id.D2, id.D1]);
    // Unfiltered, the list is still the newest, at most 200.
    expect(await legacy("get_leads", { limit: 500 })).toHaveLength(200);
  }, 60_000);

  it("legacy get_portfolio_summary counts and sums the whole book", async () => {
    expect(await legacy("get_portfolio_summary")).toEqual({
      totalLeads: FRESH + 4,
      activeLeads: FRESH + 3,
      totalProperties: FRESH + 5,
      ownedProperties: 4,
      totalDeals: FRESH + 3,
      openDeals: FRESH,
      closedDeals: 2,
      // Σ (accepted, else offer) over closed deals: 150 + 200.
      totalRevenueUsd: 350,
    });
  }, 60_000);
});
