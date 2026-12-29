/**
 * Who may spend the org's money on physical mail, and who may make the org
 * send — the REAL routes, the REAL role lookup (team_members rows) and a real
 * database.
 *
 * Auth audit (#1099), "outside the audit's scope": a member could queue a
 * house-mail send from the outreach composer — spending the org's purchased
 * credits on a mailing to its list — though a member may not create a
 * campaign, and the campaign's own send-direct-mail is gated (AUTH-5). A
 * member, admin or VA could also start a credit-pack purchase on the org's
 * card from the mail credits tab, though Billing lets only the owner buy.
 *
 * A member could also build a drip sequence — whose steps go out as email,
 * SMS and physical mail (sequenceProcessor) — and enroll the org's leads in it.
 *
 * Now:
 *   - queue, cancel and the EDDM queue need canCreateCampaign (owner, admin);
 *   - building or editing a sequence, enrolling a lead and resuming an
 *     enrollment need canCreateCampaign; deleting a sequence needs
 *     canDeleteCampaign, as deleting a campaign does; pausing and cancelling
 *     an enrollment stay open to every role (stopping a send is always
 *     allowed);
 *   - a sequence set to start for each new seller lead starts for whoever adds
 *     the lead (founder decision 2026-12-28): the owner or admin who set it
 *     gave the go-ahead, and nobody else can set it;
 *   - a credit-pack purchase needs canManageBilling (owner), as
 *     POST /api/credits/purchase does;
 *   - quote and preview stay open to every role: they send and spend nothing.
 *
 * Nothing is sent or charged: every request that gets past the gate carries a
 * body the handler refuses before any outside call (validation), or names a
 * shipment that does not exist.
 *
 * Population: a parse of server/ finds every non-GET route under
 * /api/outreach/mail, /api/sequences and /api/enrollments, every route whose
 * handler inserts a mail shipment, starts a credit purchase or writes a
 * sequence, step or enrollment; each must carry the gate its class needs.
 * Routes left open are named, with the reason, below.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";

useRealDb("membersCannotSpendMail.realdb.test.ts");

// The population tests parse every route registration in server/.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@mail-authority.test` };
      next();
    },
  };
});

const ROOT = path.resolve(__dirname, "../..");

// ── The population, by parse ────────────────────────────────────────────────

interface Registration {
  file: string;
  method: string;
  path: string;
  permissions: string[];
  insertsMailShipment: boolean;
  startsCreditPurchase: boolean;
  /** Sequence writes the handler calls: storage.*, or startEnrollment. */
  sequenceWrites: string[];
  /** Adds one lead, and starts the sequences an owner or admin set to take it. */
  startsNewLeadSequences: boolean;
}

/** Writes that make a sequence send, or change what it sends. */
const SEQUENCE_SEND_WRITES = new Set([
  "createSequence",
  "updateSequence",
  "createSequenceStep",
  "updateSequenceStep",
  "reorderSequenceSteps",
  "deleteSequenceStep",
  // Since 2026-12-28 the one caller of storage.createSequenceEnrollment
  // (services/sequenceEnrollment.ts).
  "startEnrollment",
  "resumeEnrollment",
]);

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      out.push(...listTs(p));
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") && !e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

function registrationsIn(abs: string): Registration[] {
  const text = fs.readFileSync(abs, "utf8");
  if (!/\.(get|post|put|patch|delete)\(/.test(text)) return [];
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
  const found: Registration[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      METHODS.has(n.expression.name.text) &&
      n.arguments.length >= 2 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text.startsWith("/")
    ) {
      const permissions: string[] = [];
      let insertsMailShipment = false;
      let startsCreditPurchase = false;
      const sequenceWrites: string[] = [];
      let startsNewLeadSequences = false;
      // The registration's own arguments are the unit: its middleware and
      // its handler, however the handler is written (inline, wrapped, sync).
      const inner = (m: ts.Node) => {
        if (ts.isCallExpression(m)) {
          const callee = m.expression;
          if (ts.isIdentifier(callee) && callee.text === "requirePermission" && m.arguments[0] && ts.isStringLiteralLike(m.arguments[0])) {
            permissions.push(m.arguments[0].text);
          }
          const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
          if (name === "createCreditPurchaseCheckout") startsCreditPurchase = true;
          if (
            (name === "startEnrollment" ||
              (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "storage")) &&
            (SEQUENCE_SEND_WRITES.has(name) || name === "deleteSequence")
          ) {
            sequenceWrites.push(name);
          }
          if (name === "enrollNewLead") startsNewLeadSequences = true;
          if (name === "insert" && m.arguments[0] && ts.isIdentifier(m.arguments[0]) && m.arguments[0].text === "mailShipments") {
            insertsMailShipment = true;
          }
        }
        ts.forEachChild(m, inner);
      };
      for (const a of n.arguments.slice(1)) inner(a);
      found.push({
        file: path.relative(ROOT, abs).split(path.sep).join("/"),
        method: n.expression.name.text.toUpperCase(),
        path: n.arguments[0].text,
        permissions,
        insertsMailShipment,
        startsCreditPurchase,
        sequenceWrites,
        startsNewLeadSequences,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** Non-GET routes in the gated namespaces left open to every role, with the reason. */
const OPEN_TO_EVERY_ROLE: Record<string, string> = {
  "POST /api/outreach/mail/quote": "prices an audience; writes and sends nothing",
  "POST /api/outreach/mail/preview": "renders sample pieces; writes and sends nothing",
  "POST /api/enrollments/:id/pause": "stops sends; stopping is always allowed",
  "POST /api/enrollments/:id/cancel": "stops sends; stopping is always allowed",
};
const GATED_NAMESPACES = ["/api/outreach/mail", "/api/sequences", "/api/enrollments"];

describe("the population of mail-spending routes", () => {
  const all = listTs(path.join(ROOT, "server")).flatMap(registrationsIn);
  const key = (r: Registration) => `${r.method} ${r.path}`;

  it("reads the whole server (vacuity floors)", () => {
    expect(all.length, "route registrations found").toBeGreaterThan(1500);
    const mail = all.filter((r) => r.path.startsWith("/api/outreach/mail"));
    expect(mail.length, "mail routes found").toBeGreaterThan(15);
    // The two acts the rule exists for were each found in a handler body.
    expect(all.filter((r) => r.insertsMailShipment).map(key)).toContain("POST /api/outreach/mail/queue");
    expect(all.filter((r) => r.startsCreditPurchase).map(key)).toEqual(
      expect.arrayContaining(["POST /api/outreach/mail/credits/recharge", "POST /api/credits/purchase"]),
    );
    // Every sequence write the rule names was found in some handler.
    const seen = new Set(all.flatMap((r) => r.sequenceWrites));
    for (const w of [...SEQUENCE_SEND_WRITES, "deleteSequence"]) expect(seen, `no handler calls storage.${w}`).toContain(w);
  });

  it("every route that makes a sequence send, or changes what it sends, needs canCreateCampaign", () => {
    const open = all
      .filter((r) => r.sequenceWrites.some((w) => SEQUENCE_SEND_WRITES.has(w)) && !r.permissions.includes("canCreateCampaign"))
      .map(key);
    expect(open).toEqual([]);
  });

  it("one route starts the sequences set for new leads, and one place writes an enrollment", () => {
    // POST /api/leads is open to every role; the sequence's own setting is not.
    expect(all.filter((r) => r.startsNewLeadSequences).map(key)).toEqual(["POST /api/leads"]);
    const writers = listTs(path.join(ROOT, "server"))
      .filter((f) => /\bstorage\.createSequenceEnrollment\(/.test(stripComments(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(ROOT, f).split(path.sep).join("/"));
    expect(writers).toEqual(["server/services/sequenceEnrollment.ts"]);
  });

  it("every route that deletes a sequence needs canDeleteCampaign", () => {
    const open = all.filter((r) => r.sequenceWrites.includes("deleteSequence") && !r.permissions.includes("canDeleteCampaign")).map(key);
    expect(open).toEqual([]);
  });

  it("every route that inserts a mail shipment needs canCreateCampaign", () => {
    const open = all.filter((r) => r.insertsMailShipment && !r.permissions.includes("canCreateCampaign")).map(key);
    expect(open, "routes that mail without the campaign role").toEqual([]);
  });

  it("every route that starts a credit purchase needs canManageBilling", () => {
    const open = all.filter((r) => r.startsCreditPurchase && !r.permissions.includes("canManageBilling")).map(key);
    expect(open, "routes that buy credits without the billing role").toEqual([]);
  });

  it("every non-GET mail, sequence and enrollment route is gated, or named here as open", () => {
    const ungated = all
      .filter((r) => GATED_NAMESPACES.some((ns) => r.path.startsWith(ns)) && r.method !== "GET")
      .filter((r) => r.permissions.length === 0 && !(key(r) in OPEN_TO_EVERY_ROLE))
      .map(key);
    expect(ungated).toEqual([]);
    // The named exemptions still exist, ungated (a stale entry is a hole waiting).
    for (const k of Object.keys(OPEN_TO_EVERY_ROLE)) expect(all.map(key)).toContain(k);
  });
});

// ── The behaviour, on the real routes ───────────────────────────────────────

describe.runIf(realDbAvailable)("members cannot spend the org's money on mail", () => {
  const tag = `ma${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const adminId = `${tag}-admin`;
  const memberId = `${tag}-member`;
  const vaId = `${tag}-va`;
  const as = (user: string) => ({ "x-test-user": user });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");

    app = express();
    app.use(express.json());
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
    (await import("../../server/routes-eddm")).registerEddmRoutes(app);
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, subscriptionTier: "scale", seatCount: 10 } as never)
      .returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: ownerId, role: "owner", isActive: true },
      { organizationId: orgId, userId: adminId, role: "admin", isActive: true },
      { organizationId: orgId, userId: memberId, role: "member", isActive: true },
      { organizationId: orgId, userId: vaId, role: "va", isActive: true },
    ] as never);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await db.delete(schema.teamMembers).where(orm.eq(schema.teamMembers.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  const post = (p: string, user: string) => request(app).post(p).set(as(user)).send({});

  const SENDS = ["/api/outreach/mail/queue", "/api/outreach/mail/cancel/999999999", "/api/outreach/mail/eddm/queue"];

  it.each(SENDS)("a member and a VA are refused %s; an owner and an admin get past the gate", async (p) => {
    for (const u of [memberId, vaId]) {
      const r = await post(p, u);
      expect(r.status, `${u}: ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.requiredPermission).toBe("canCreateCampaign");
    }
    for (const u of [ownerId, adminId]) {
      const r = await post(p, u);
      expect(r.status, `${u}: ${JSON.stringify(r.body)}`).not.toBe(403);
    }
  });

  it("only the owner may start a credit-pack purchase", async () => {
    for (const u of [adminId, memberId, vaId]) {
      const r = await post("/api/outreach/mail/credits/recharge", u);
      expect(r.status, `${u}: ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.requiredPermission).toBe("canManageBilling");
    }
    const byOwner = await post("/api/outreach/mail/credits/recharge", ownerId);
    // Past the gate, refused by validation: no Stripe call was made.
    expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(422);
  });

  it.each(["/api/outreach/mail/quote", "/api/outreach/mail/preview"])("a member may still %s (it spends nothing)", async (p) => {
    const r = await post(p, memberId);
    expect(r.status, JSON.stringify(r.body)).not.toBe(403);
  });

  const SEQUENCE_WRITES: Array<[string, string]> = [
    ["POST", "/api/sequences"],
    ["PUT", "/api/sequences/999999999"],
    ["POST", "/api/sequences/999999999/steps"],
    ["PUT", "/api/sequences/999999999/steps/reorder"],
    ["PUT", "/api/sequences/999999999/steps/1"],
    ["DELETE", "/api/sequences/999999999/steps/1"],
    ["POST", "/api/sequences/999999999/enroll"],
    ["POST", "/api/enrollments/999999999/resume"],
  ];
  const call = (method: string, p: string, user: string) => {
    const r = request(app)[method.toLowerCase() as "post" | "put" | "delete"](p).set(as(user));
    return method === "DELETE" ? r : r.send({});
  };

  it.each(SEQUENCE_WRITES)("a member and a VA are refused %s %s; an admin gets past the gate", async (method, p) => {
    for (const u of [memberId, vaId]) {
      const r = await call(method, p, u);
      expect(r.status, `${u}: ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.requiredPermission).toBe("canCreateCampaign");
    }
    const byAdmin = await call(method, p, adminId);
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).not.toBe(403);
  });

  it("deleting a sequence needs canDeleteCampaign; an admin has it", async () => {
    const byMember = await call("DELETE", "/api/sequences/999999999", memberId);
    expect(byMember.status, JSON.stringify(byMember.body)).toBe(403);
    expect(byMember.body.requiredPermission).toBe("canDeleteCampaign");
    const byAdmin = await call("DELETE", "/api/sequences/999999999", adminId);
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).not.toBe(403);
  });

  it.each(["pause", "cancel"])("a member may still %s an enrollment (stopping is always allowed)", async (action) => {
    const r = await call("POST", `/api/enrollments/999999999/${action}`, memberId);
    expect(r.status, JSON.stringify(r.body)).not.toBe(403);
  });

  it("the refused requests wrote no sequence", async () => {
    const rows = await db.select().from(schema.campaignSequences).where(orm.eq(schema.campaignSequences.organizationId, orgId));
    expect(rows).toHaveLength(0);
  });

  it("the refused requests wrote no shipment", async () => {
    const rows = await db.select().from(schema.mailShipments).where(orm.eq(schema.mailShipments.organizationId, orgId));
    expect(rows).toHaveLength(0);
  });
});
