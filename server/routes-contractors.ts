/**
 * Fix-and-flip vertical FF-3 — contractor management + 1099-NEC.
 *
 * Devon §4: "1099-NEC for every sub I paid >$600 — Fail. No contractor
 * entity, no W-9 storage, no YTD totals, no form generator. This is my
 * single biggest tax workflow and it's missing."
 *
 *   GET    /api/contractors                              — list w/ YTD
 *   GET    /api/contractors/:id                          — single + recent payments
 *   POST   /api/contractors                              — create
 *   PATCH  /api/contractors/:id                          — update
 *   DELETE /api/contractors/:id                          — delete
 *   POST   /api/contractors/:id/payments                 — record payment
 *   GET    /api/contractors/:id/payments?taxYear=        — list payments
 *   DELETE /api/contractors/:id/payments/:paymentId      — take back a payment entered by mistake
 *   GET    /api/contractors/1099-nec-batch?taxYear=YYYY  — preview batch (gated like generation, Tap #10)
 *   POST   /api/contractors/1099-nec-batch?taxYear=YYYY  — generate PDFs
 */

import { randomUUID } from "node:crypto";
import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, desc, sql } from "drizzle-orm";
import { db, withTransaction } from "./db";
import {
  contractors,
  contractorPayments,
  organizations,
  rehabs,
} from "@shared/schema";
import { CONTRACTOR_PAYMENT_METHODS, countsToward1099Nec } from "@shared/contractors/payments";
import { isCalendarDate } from "@shared/dates/calendar";
import { formatCents } from "@shared/finance/cents";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { assertEntityBelongsToOrg } from "./utils/orgScope";
import { generate1099NecPdf, type Nec1099Form } from "./services/form1099NecPdf";
import { NEC_THRESHOLD_CENTS, NEC_THRESHOLD_REVIEW_NOTE, resolve1099Payer } from "./services/form1099NecPayer";
import { requireQualified1099Output } from "./services/form1099Refusal";
import { clock } from "./utils/clock";
import { chainAndInsertAuditLog } from "./utils/auditLogChain";
import { zoneTodayIso } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";
import { encrypt, decrypt, isEncrypted, isAnyEncryptedEnvelope } from "./services/fieldEncryption";

// The 1099-NEC threshold and its review note live in
// services/form1099NecPayer.ts: the K13 tax reviewer must confirm the 2026 figure.

const createContractorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  businessName: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  address: z.object({
    line1: z.string().optional(),
    line2: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
  }).optional(),
  licenseNumber: z.string().optional(),
  insuranceExpiresAt: z.string().optional(),
  trades: z.array(z.string()).optional(),
  taxIdEncrypted: z.string().optional(),  // operator types raw, server encrypts before storage
  taxIdType: z.enum(["ein", "ssn"]).optional(),
  legalEntityName: z.string().optional(),
  notes: z.string().optional(),
});

const updateContractorSchema = createContractorSchema.partial();

// Each message is what the person recording the payment reads.
const paymentSchema = z.object({
  /**
   * The id to save the payment under. The form makes one when it opens, so
   * pressing Record twice, or retrying after a lost connection, saves one
   * payment.
   */
  id: z.string().uuid().optional(),
  amountCents: z.number({ error: "Enter the amount you paid." })
    .int("Enter the amount in dollars and cents.")
    .positive("Enter an amount more than $0.")
    .max(1_000_000_000_00, "That amount is too large. Check it and try again."),
  paidAt: z.string({ error: "Enter the date you paid." })
    .regex(/^20\d{2}-\d{2}-\d{2}$/, "Enter the date you paid, with a four-digit year.")
    .refine((d) => isCalendarDate(d), "That date isn't on the calendar. Check it and try again."),
  method: z.enum(CONTRACTOR_PAYMENT_METHODS, { error: "Choose how it was paid." }),
  referenceNumber: z.string().trim().max(200).optional(),
  memo: z.string().trim().max(2000, "Keep the note under 2,000 characters.").optional(),
  rehabId: z.string().uuid().optional(),
  rehabLineItemId: z.string().uuid().optional(),
  excludedFrom1099: z.boolean().default(false),
});

/**
 * Encrypt a raw contractor tax ID for storage, via the canonical
 * fieldEncryption module — the same cure the org tax identity applies
 * (routes-organization.ts: ein = encrypt(taxId)). Idempotent guard:
 * never double-encrypt an already-enveloped value.
 */
function encryptTaxId(raw: string): string {
  return isEncrypted(raw) ? raw : encrypt(raw);
}

/**
 * Resolve a stored tax ID to plaintext for masking. Mirrors
 * orgTaxIdentity.decryptTin: legacy rows stored before encryption was
 * wired pass through as-is (fieldEncryption's gradual-migration
 * convention); an undecryptable envelope resolves to "" (treated as
 * missing) so neither ciphertext nor plaintext can leak into a mask
 * or an error.
 */
function plainTaxId(stored: string | null | undefined): string {
  if (!stored) return "";
  if (!isAnyEncryptedEnvelope(stored)) return stored;
  try {
    return decrypt(stored);
  } catch {
    return "";
  }
}

function maskTaxId(raw: string | null | undefined, type: string | null | undefined): string {
  const plain = plainTaxId(raw);
  if (!plain) return "—";
  // Show last 4 only.
  const last4 = plain.replace(/[^0-9]/g, "").slice(-4);
  if (type === "ein") return `XX-XXX${last4}`;
  return `XXX-XX-${last4}`;
}

/** The calendar year it is where the organization is. */
function orgYear(req: AuthenticatedRequest): number {
  return Number(zoneTodayIso(req.organization?.timezone).slice(0, 4));
}

interface PaidTotals {
  /** Everything paid this calendar year, by date paid. */
  ytdPaidCents: number;
  /** The part of it that is added to a 1099-NEC (not card, not payment app). */
  ytdCountedCents: number;
  lifetimePaidCents: number;
  /** Everything paid in each calendar year that has a payment. A record, not a 1099 figure. */
  paidByYear: Record<string, number>;
}

/**
 * What each contractor has been paid, added up from the payments when read. A
 * stored total goes stale by itself on January 1. `taxYear` is always the year
 * of the date paid, and the 1099-NEC batch adds up the same two columns.
 */
async function paidTotals(orgId: number, year: number, contractorId?: string): Promise<(id: unknown) => PaidTotals> {
  const inYear = sql`${contractorPayments.taxYear} = ${year}`;
  const rows = await db.select({
    contractorId: contractorPayments.contractorId,
    taxYear: contractorPayments.taxYear,
    counted: sql<string>`COALESCE(SUM(${contractorPayments.amountCents}) FILTER (WHERE ${inYear} AND ${contractorPayments.excludedFrom1099} = false), 0)`,
    paid: sql<string>`COALESCE(SUM(${contractorPayments.amountCents}), 0)`,
  }).from(contractorPayments)
    .where(and(
      eq(contractorPayments.organizationId, orgId),
      contractorId ? eq(contractorPayments.contractorId, contractorId) : undefined,
    ))
    .groupBy(contractorPayments.contractorId, contractorPayments.taxYear);
  const none = (): PaidTotals => ({ ytdPaidCents: 0, ytdCountedCents: 0, lifetimePaidCents: 0, paidByYear: {} });
  const byId = new Map<string, PaidTotals>();
  for (const r of rows) {
    const t = byId.get(String(r.contractorId)) ?? none();
    const paid = Number(r.paid);
    if (r.taxYear === year) t.ytdPaidCents = paid;
    t.ytdCountedCents += Number(r.counted);
    t.lifetimePaidCents += paid;
    t.paidByYear[r.taxYear] = paid;
    byId.set(String(r.contractorId), t);
  }
  return (id) => byId.get(String(id)) ?? none();
}

/** A cleared box means "not known", so it is stored as nothing and never as "". */
function blankToNull(v: unknown): unknown {
  return v === "" ? null : v;
}

export function registerContractorRoutes(app: Express): void {
  // List
  app.get("/api/contractors", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const rows = await db.select().from(contractors)
        .where(eq(contractors.organizationId, orgId))
        .orderBy(contractors.name);
      const year = orgYear(req);
      const totals = await paidTotals(orgId, year);
      return res.json({
        year,
        today: zoneTodayIso(req.organization?.timezone),
        necThresholdCents: NEC_THRESHOLD_CENTS,
        contractors: rows.map((r) => ({
          ...r,
          ...totals(r.id),
          taxIdMasked: maskTaxId(r.taxIdEncrypted, r.taxIdType),
          taxIdEncrypted: undefined,
        })).sort((a, b) => b.ytdPaidCents - a.ytdPaidCents),
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // 1099-NEC batch routes — registered BEFORE /api/contractors/:id so the
  // literal path wins; the :id matcher was capturing "1099-nec-batch" and
  // 404ing the whole 1099 surface (2026-07-11 full-app sweep).
  // 1099-NEC batch preview — list contractors over the reporting threshold
  // for the year. Gated by the same refusal discipline as generation
  // (founder decision 2026-11-10, Tap #10): the preview applies the
  // unconfirmed threshold and names who is over it, so it is withheld until
  // the NEC determination exists — the gate runs in the same position as on
  // the POST route, before the handler computes anything.
  app.get("/api/contractors/1099-nec-batch", isAuthenticated, getOrCreateOrg, requireQualified1099Output("1099-NEC"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsedYear = parseInt(String(req.query.taxYear ?? orgYear(req)), 10);
      const taxYear = Number.isFinite(parsedYear) ? parsedYear : orgYear(req);

      const rows = await db.execute(sql`
        SELECT c.id, c.name, c.business_name, c.legal_entity_name, c.email, c.address, c.tax_id_encrypted, c.tax_id_type,
               COALESCE(SUM(p.amount_cents), 0) AS total_cents
        FROM contractors c
        LEFT JOIN contractor_payments p
          ON p.contractor_id = c.id
         AND p.organization_id = c.organization_id
         AND p.tax_year = ${taxYear}
         AND p.excluded_from_1099 = false
        WHERE c.organization_id = ${orgId}
        GROUP BY c.id, c.name, c.business_name, c.legal_entity_name, c.email, c.address, c.tax_id_encrypted, c.tax_id_type
        HAVING COALESCE(SUM(p.amount_cents), 0) >= ${NEC_THRESHOLD_CENTS}
        ORDER BY total_cents DESC
      `);

      const contractorList = ((rows as any).rows ?? []).map((r: any) => {
        const issues: string[] = [];
        if (!r.tax_id_encrypted) issues.push("missing tax ID");
        if (!r.legal_entity_name && !r.name) issues.push("missing legal name");
        if (!r.address || !r.address.line1) issues.push("missing address");
        return {
          id: r.id,
          name: r.legal_entity_name ?? r.business_name ?? r.name,
          totalCents: Number(r.total_cents) || 0,
          taxIdMasked: maskTaxId(r.tax_id_encrypted, r.tax_id_type),
          email: r.email,
          issues,
          ready: issues.length === 0,
        };
      });

      return res.json({
        taxYear,
        thresholdCents: NEC_THRESHOLD_CENTS,
        contractorCount: contractorList.length,
        readyCount: contractorList.filter((c: any) => c.ready).length,
        blockedCount: contractorList.filter((c: any) => !c.ready).length,
        contractors: contractorList,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // 1099-NEC batch generate — emit one PDF per ready contractor, base64-encoded.
  // Withheld until a qualified tax reviewer confirms the reporting threshold
  // (founder decision 2026-11-05): the same gate as 1099-INT, reading the NEC
  // determination's own flag. It runs BEFORE the role gate, as on the INT
  // routes, so a refused caller learns why the form is withheld.
  app.post("/api/contractors/1099-nec-batch", isAuthenticated, getOrCreateOrg, requireQualified1099Output("1099-NEC"), requireRole(["owner", "admin"]), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const taxYear = parseInt(String(req.query.taxYear ?? req.body?.taxYear ?? orgYear(req)), 10);

      const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId));
      if (!org) return Errors.notFound(res, "Organization");

      // Never print a placeholder payer on a tax form: refuse until the
      // payer's legal name, full tax address and a real TIN are on file.
      // organizations.ein is ciphertext; the shared resolver decrypts it
      // (the same one the Form 1098 lender block uses).
      const payerResolution = resolve1099Payer(org);
      if (!payerResolution.ok) {
        return Errors.badRequest(
          res,
          `No 1099-NEC was generated: the payer's ${payerResolution.missing.join(", ")} ${payerResolution.missing.length === 1 ? "is" : "are"} not on file. A 1099-NEC cannot be issued with placeholder payer details.`,
          { reason: "payer_details_missing", missing: payerResolution.missing },
        );
      }
      const payer = payerResolution.payer;

      const rows = await db.execute(sql`
        SELECT c.id, c.name, c.business_name, c.legal_entity_name, c.email, c.address, c.tax_id_encrypted, c.tax_id_type,
               COALESCE(SUM(p.amount_cents), 0) AS total_cents
        FROM contractors c
        LEFT JOIN contractor_payments p
          ON p.contractor_id = c.id
         AND p.organization_id = c.organization_id
         AND p.tax_year = ${taxYear}
         AND p.excluded_from_1099 = false
        WHERE c.organization_id = ${orgId}
        GROUP BY c.id, c.name, c.business_name, c.legal_entity_name, c.email, c.address, c.tax_id_encrypted, c.tax_id_type
        HAVING COALESCE(SUM(p.amount_cents), 0) >= ${NEC_THRESHOLD_CENTS}
      `);

      const eligible = ((rows as any).rows ?? []).filter((r: any) =>
        r.tax_id_encrypted && r.address?.line1 && (r.legal_entity_name || r.name)
      );

      const forms: Array<{ contractorId: string; name: string; pdfBase64: string }> = [];
      for (const r of eligible) {
        const form: Nec1099Form = {
          taxYear,
          payer,
          recipient: {
            name: r.name,
            legalEntityName: r.legal_entity_name ?? r.business_name ?? undefined,
            address: r.address,
            taxIdMasked: maskTaxId(r.tax_id_encrypted, r.tax_id_type),
          },
          nonemployeeCompensationCents: Number(r.total_cents) || 0,
        };
        const pdf = generate1099NecPdf(form);
        forms.push({
          contractorId: r.id,
          name: form.recipient.legalEntityName ?? form.recipient.name,
          pdfBase64: pdf.toString("base64"),
        });
      }

      logger.info("[FF-3] 1099-NEC batch generated", {
        orgId, userId, taxYear, formCount: forms.length, eligibleCount: eligible.length,
      });

      return res.json({
        taxYear,
        formCount: forms.length,
        forms,
        warning: "Recipient copies (Copy B). Paper IRS filing requires red-ink Copy A — use IRS FIRE / IRIS for electronic filing.",
        thresholdNote: NEC_THRESHOLD_REVIEW_NOTE,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Detail
  app.get("/api/contractors/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [c] = await db.select().from(contractors)
        .where(and(eq(contractors.id, routeParam(req.params.id)), eq(contractors.organizationId, orgId)));
      if (!c) return Errors.notFound(res, "Contractor");

      const payments = await db.select().from(contractorPayments)
        .where(and(eq(contractorPayments.contractorId, c.id), eq(contractorPayments.organizationId, orgId)))
        .orderBy(desc(contractorPayments.paidAt))
        .limit(50);

      return res.json({
        contractor: {
          ...c,
          ...(await paidTotals(orgId, orgYear(req), c.id as string))(c.id),
          taxIdMasked: maskTaxId(c.taxIdEncrypted, c.taxIdType),
          taxIdEncrypted: undefined,
        },
        payments,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Create
  app.post("/api/contractors", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = createContractorSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [created] = await db.insert(contractors).values({
        organizationId: orgId,
        name: parsed.data.name,
        businessName: parsed.data.businessName || null,
        email: parsed.data.email || null,
        phone: parsed.data.phone || null,
        address: parsed.data.address ?? null,
        licenseNumber: parsed.data.licenseNumber ?? null,
        insuranceExpiresAt: parsed.data.insuranceExpiresAt ?? null,
        trades: parsed.data.trades ?? [],
        taxIdEncrypted: parsed.data.taxIdEncrypted ? encryptTaxId(parsed.data.taxIdEncrypted) : null,
        taxIdType: parsed.data.taxIdType ?? null,
        legalEntityName: parsed.data.legalEntityName || null,
        notes: parsed.data.notes ?? null,
      }).returning();

      logger.info("[FF-3] contractor created", { orgId, userId, contractorId: created.id });
      return res.status(201).json({ contractor: { ...created, taxIdEncrypted: undefined } });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Update
  app.patch("/api/contractors/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = updateContractorSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const updates: Record<string, unknown> = { updatedAt: clock.now() };
      for (const k of Object.keys(parsed.data) as Array<keyof typeof parsed.data>) {
        if (parsed.data[k] !== undefined) updates[k] = blankToNull(parsed.data[k]);
      }
      // Same encryption-at-rest as create: a tax ID arriving via PATCH
      // is stored enveloped, never as typed.
      if (typeof updates.taxIdEncrypted === "string" && updates.taxIdEncrypted) {
        updates.taxIdEncrypted = encryptTaxId(updates.taxIdEncrypted);
      }
      const [updated] = await db.update(contractors).set(updates)
        .where(and(eq(contractors.id, routeParam(req.params.id)), eq(contractors.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Contractor");
      // Field names only: the values include a tax ID.
      logger.info("[FF-3] contractor updated", {
        orgId, userId: getUserId(req), contractorId: updated.id, fields: Object.keys(parsed.data),
      });
      return res.json({ contractor: { ...updated, taxIdEncrypted: undefined } });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Delete
  app.delete("/api/contractors/:id", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [deleted] = await db.delete(contractors)
        .where(and(eq(contractors.id, routeParam(req.params.id)), eq(contractors.organizationId, orgId)))
        .returning({ id: contractors.id });
      if (!deleted) return Errors.notFound(res, "Contractor");
      return res.json({ deleted: true, id: deleted.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Record payment. A record of money already paid: nothing here moves money,
  // and it does not touch a rehab's costs, which are entered on the rehab.
  app.post("/api/contractors/:id/payments", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = paymentSchema.safeParse(req.body);
      if (!parsed.success) return Errors.badRequest(res, parsed.error.issues[0].message, parsed.error.issues);
      const p = parsed.data;
      if (p.paidAt > zoneTodayIso(req.organization?.timezone)) {
        return Errors.badRequest(res, "That date hasn't happened yet. Record the payment once you've paid it.");
      }

      const [c] = await db.select({ id: contractors.id }).from(contractors)
        .where(and(eq(contractors.id, routeParam(req.params.id)), eq(contractors.organizationId, orgId)));
      if (!c) return Errors.notFound(res, "Contractor");

      // Lens 48 — body-supplied rehab / rehab-line-item FKs must be in
      // the same tenant. Without this an attacker can write payments
      // pointed at another org's rehab, contaminating 1099 reports.
      if (p.rehabId) {
        const ok = await assertEntityBelongsToOrg("rehab", p.rehabId, orgId);
        if (!ok) return Errors.notFound(res, "Rehab");
      }
      if (p.rehabLineItemId) {
        const ok = await assertEntityBelongsToOrg("rehabLineItem", p.rehabLineItemId, orgId);
        if (!ok) return Errors.notFound(res, "Rehab line item");
      }

      const values = {
        id: p.id ?? randomUUID(),
        organizationId: orgId,
        contractorId: c.id as string,
        rehabId: p.rehabId ?? null,
        rehabLineItemId: p.rehabLineItemId ?? null,
        amountCents: p.amountCents,
        paidAt: p.paidAt,
        method: p.method,
        referenceNumber: p.referenceNumber || null,
        memo: p.memo || null,
        // The year it was paid, read off the date itself, never the server's clock.
        taxYear: Number(p.paidAt.slice(0, 4)),
        excludedFrom1099: p.excludedFrom1099 || !countsToward1099Nec(p.method),
      };
      const payment = await withTransaction(async (tx) => {
        const [row] = await tx.insert(contractorPayments).values(values)
          .onConflictDoNothing({ target: contractorPayments.id }).returning();
        if (row) {
          await chainAndInsertAuditLog({
            organizationId: orgId, userId, action: "create", entityType: "contractor_payment",
            changes: { after: row }, metadata: { paymentId: row.id, contractorId: row.contractorId },
          }, tx);
        }
        return row;
      });
      if (payment) return res.status(201).json({ payment });

      // This form already saved one. The same payment again is a second click;
      // a different one is someone who changed the form after it had saved.
      const [saved] = await db.select().from(contractorPayments).where(and(
        eq(contractorPayments.id, values.id),
        eq(contractorPayments.organizationId, orgId),
        eq(contractorPayments.contractorId, c.id as string),
      ));
      if (!saved) return Errors.conflict(res, "That payment could not be saved. Close this form, open it again and retry.");
      const same = saved.amountCents === values.amountCents && saved.paidAt === values.paidAt
        && saved.method === values.method && saved.rehabId === values.rehabId && saved.memo === values.memo;
      if (!same) {
        return Errors.conflict(res, `This form already saved a payment of ${formatCents(saved.amountCents)} dated ${saved.paidAt}. Close it and check the payments list. If that one is wrong, take it back and record it again.`);
      }
      return res.json({ payment: saved, replayed: true });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Take back a payment entered by mistake. The row goes, as a property expense
  // does; what it said stays in the audit log, written in the same transaction.
  app.delete("/api/contractors/:id/payments/:paymentId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const ids = z.object({ id: z.string().uuid(), paymentId: z.string().uuid() }).safeParse(req.params);
      if (!ids.success) return Errors.notFound(res, "Payment");
      const removed = await withTransaction(async (tx) => {
        const [row] = await tx.delete(contractorPayments).where(and(
          eq(contractorPayments.id, ids.data.paymentId),
          eq(contractorPayments.contractorId, ids.data.id),
          eq(contractorPayments.organizationId, orgId),
        )).returning();
        if (row) {
          await chainAndInsertAuditLog({
            organizationId: orgId, userId, action: "delete", entityType: "contractor_payment",
            changes: { before: row }, metadata: { paymentId: row.id, contractorId: row.contractorId },
          }, tx);
        }
        return row;
      });
      if (!removed) return Errors.notFound(res, "Payment");
      return res.json({ deleted: true, id: removed.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Payments list (per contractor + year)
  app.get("/api/contractors/:id/payments", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const taxYear = req.query.taxYear ? parseInt(String(req.query.taxYear), 10) : null;
      const conditions = [
        eq(contractorPayments.contractorId, routeParam(req.params.id)),
        eq(contractorPayments.organizationId, orgId),
      ];
      if (taxYear !== null) conditions.push(eq(contractorPayments.taxYear, taxYear));
      const rows = (await db.select({ payment: contractorPayments, rehabName: rehabs.name }).from(contractorPayments)
        .leftJoin(rehabs, and(eq(rehabs.id, contractorPayments.rehabId), eq(rehabs.organizationId, orgId)))
        .where(and(...conditions))
        .orderBy(desc(contractorPayments.paidAt), desc(contractorPayments.createdAt)))
        .map((r) => ({ ...r.payment, rehabName: r.rehabName }));
      const totalCents = rows.reduce((sum, r) => sum + (r.excludedFrom1099 ? 0 : r.amountCents), 0);
      return res.json({ payments: rows, totalCents, taxYear });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

}
