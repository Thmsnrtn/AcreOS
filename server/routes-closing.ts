/**
 * Closing workflow routes — checklist, document package, attorney sharing.
 */

import { fraudGateRefusal, sealWireAttestation, stampWireConfirmation, withdrawWireConfirmation } from "./services/closingEvidence";
import { appOrigin } from "./utils/appOrigin";
import type { Express } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requirePermission } from "./utils/permissions";
import { storage, db } from "./storage";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { generateClosingChecklist, dealIsSellerFinanced } from "./services/closingChecklistGenerator";
import { dealChecklists, sharedDealLinks } from "@shared/schema";
import { eq, and, gt, sql } from "drizzle-orm";
import crypto from "crypto";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";

export function registerClosingRoutes(app: Express): void {

  // Generate or retrieve closing checklist for a deal
  app.post("/api/deals/:id/closing-checklist", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const property = deal.propertyId ? await storage.getProperty(org.id, deal.propertyId) : null;
      // No "TX" fallback (DEFECT-0176 audit): a checklist built for the wrong
      // state lists the wrong recording and disclosure steps.
      const state = property?.state || req.body.state;
      if (!state) return Errors.badRequest(res, "Property state required to generate the closing checklist");
      const closingDate = deal.closingDate || req.body.closingDate;

      if (!closingDate) {
        return Errors.badRequest(res, "Closing date required to generate checklist");
      }

      const isSellerFinanced = dealIsSellerFinanced(deal);
      const result = await generateClosingChecklist(dealId, state, closingDate, isSellerFinanced);

      res.json({
        ...result,
        state,
        message:
          result.added === 0
            ? `Closing checklist already in place — ${result.count} items.`
            : `Closing checklist: ${result.added} ${state} closing items added (${result.count} total).`,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Get closing checklist for a deal
  app.get("/api/deals/:id/closing-checklist", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const checklists = await db.select().from(dealChecklists)
        .where(eq(dealChecklists.dealId, dealId))
        .limit(1);

      if (checklists.length === 0) {
        return res.json({ items: [], count: 0 });
      }

      res.json({
        items: checklists[0].items,
        count: (checklists[0].items as any[])?.length || 0,
        completedAt: checklists[0].completedAt,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Update checklist item (toggle completion)
  app.patch("/api/deals/:id/closing-checklist/:itemId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const itemId = routeParam(req.params.itemId);
      const { completed, note, verification } = req.body;

      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const checklists = await db.select().from(dealChecklists)
        .where(eq(dealChecklists.dealId, dealId))
        .limit(1);

      if (checklists.length === 0) return Errors.notFound(res, "Checklist");

      const items = checklists[0].items as any[];
      const item = items.find((i: any) => i.id === itemId);
      if (!item) return Errors.notFound(res, "Checklist item");

      // The wire interlock needs its evidence (DEFECT-0176).
      const isWire = item.category === "fraud_gate";
      let sealed: ReturnType<typeof sealWireAttestation> = null;
      if (completed) {
        const refusal = await fraudGateRefusal(org.id, dealId, item, verification);
        if (refusal) return Errors.badRequest(res, refusal);
        if (isWire) sealed = sealWireAttestation(verification, req.user?.id ?? null);
        if (sealed) item.verification = sealed;
        item.completed = true;
        item.completedAt = clock.now().toISOString();
      } else {
        // Untick clears BOTH vocabularies and the evidence, so neither the
        // stage gate nor a later reader treats the item as still done.
        item.completed = false;
        delete item.completedAt;
        delete item.checkedAt;
        delete item.checkedBy;
        delete item.verification;
      }
      if (note !== undefined) item.note = note;

      await db.update(dealChecklists)
        .set({ items: items as any })
        .where(eq(dealChecklists.dealId, dealId));
      // Title orders change only after the checklist write landed.
      if (sealed) await stampWireConfirmation(org.id, dealId);
      else if (!completed && isWire) await withdrawWireConfirmation(org.id, dealId);

      const completedCount = items.filter((i: any) => i.completed || i.checkedAt).length;
      res.json({ items, completed: completedCount, total: items.length });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Prepare closing package
  app.post("/api/deals/:id/closing-package", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { dealId }))) return Errors.notFound(res, "Deal");

      const property = deal.propertyId ? await storage.getProperty(org.id, deal.propertyId) : null;

      // Validate required fields
      const missing: string[] = [];
      if (!deal.closingDate) missing.push("closing date");
      if (!property?.state) missing.push("property state");

      if (missing.length > 0) {
        return Errors.badRequest(
          res,
          `Complete the deal details before generating closing documents. Missing: ${missing.join(", ")}.`
        );
      }

      // Generate documents via the documents service
      const documents: { name: string; type: string; generated: boolean }[] = [];

      try {
        const { generateWarrantyDeed } = await import("./services/documents");
        await generateWarrantyDeed(org.id, dealId);
        documents.push({ name: "Deed", type: "deed", generated: true });
      } catch {
        documents.push({ name: "Deed", type: "deed", generated: false });
      }

      try {
        const { generateSettlementStatement } = await import("./services/documents");
        await generateSettlementStatement(org.id, dealId);
        documents.push({ name: "Closing Statement", type: "settlement", generated: true });
      } catch {
        documents.push({ name: "Closing Statement", type: "settlement", generated: false });
      }

      // Seller-financed extras
      const isSellerFinanced = dealIsSellerFinanced(deal);
      if (isSellerFinanced) {
        try {
          const { generatePromissoryNote } = await import("./services/documents");
          await generatePromissoryNote(org.id, dealId);
          documents.push({ name: "Promissory Note", type: "note", generated: true });
        } catch {
          documents.push({ name: "Promissory Note", type: "note", generated: false });
        }

        // TODO(tsc): generateDeedOfTrust(data: DeedOfTrustData) needs a fully
        // populated 15-field object (trustor/trustee/beneficiary, loan terms,
        // legal description). It was being called as (org.id, dealId), which
        // both fails to type-check and would have produced a broken document at
        // runtime. Marked not-generated until the deed-of-trust data is wired
        // from the deal record.
        documents.push({ name: "Deed of Trust", type: "deed_of_trust", generated: false });
      }

      res.json({
        documents,
        generated: documents.filter(d => d.generated).length,
        total: documents.length,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Share deal with attorney — generate time-limited link
  // Risk-auth audit AUTH-8 (#1099): minting a link needs canEditDeals, the link
  // is built from APP_URL (never the request's Host header), and
  // DELETE /api/deals/:id/share below ends every live link for the deal.
  app.post("/api/deals/:id/share", isAuthenticated, getOrCreateOrg, requirePermission("canEditDeals"), async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(clock.nowMs() + 7 * 24 * 60 * 60 * 1000); // 7 days

      // Store in shared_deal_links table
      await db.execute(sql`
        INSERT INTO shared_deal_links (deal_id, organization_id, token, expires_at)
        VALUES (${dealId}, ${org.id}, ${token}, ${expiresAt})
        ON CONFLICT DO NOTHING
      `);

      const shareUrl = `${appOrigin(req, org.id)}/shared/deal/${token}`;

      res.json({
        url: shareUrl,
        token,
        expiresAt: expiresAt.toISOString(),
        message: "Shareable link copied — expires in 7 days. Anyone with this link can view this deal's details.",
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Ends every live share link for the deal at once.
  app.delete("/api/deals/:id/share", isAuthenticated, getOrCreateOrg, requirePermission("canEditDeals"), async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      const now = clock.now();
      const ended = await db
        .update(sharedDealLinks)
        .set({ expiresAt: now })
        .where(and(eq(sharedDealLinks.dealId, dealId), eq(sharedDealLinks.organizationId, org.id), gt(sharedDealLinks.expiresAt, now)))
        .returning({ id: sharedDealLinks.id });
      const revoked = ended.length;
      res.json({ revoked, message: revoked === 0 ? "This deal had no live share links." : `Ended ${revoked} share link${revoked === 1 ? "" : "s"}. They stop working now.` });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Public shared deal view (no auth required)
  app.get("/api/shared/deal/:token", async (req, res) => {
    try {
      const token = routeParam(req.params.token);

      const result = await db.execute(sql`
        SELECT * FROM shared_deal_links
        WHERE token = ${token} AND expires_at > NOW()
        LIMIT 1
      `);

      const link = result.rows?.[0] as any;
      if (!link) return Errors.notFound(res, "Shared link");

      const deal = await storage.getDeal(link.organization_id, link.deal_id);
      if (!deal) return Errors.notFound(res, "Deal");

      const property = deal.propertyId
        ? await storage.getProperty(link.organization_id, deal.propertyId)
        : null;

      // Get closing checklist
      const checklists = await db.select().from(dealChecklists)
        .where(eq(dealChecklists.dealId, link.deal_id))
        .limit(1);

      const items = (checklists[0]?.items as any[]) || [];

      // Include trust tier and score on shared links
      let trustTier = "new";
      let trustScore: number | null = null;
      try {
        const { computeInvestorTrustScore } = await import("./services/investorNetworkService");
        const trust = await computeInvestorTrustScore(link.organization_id);
        trustTier = trust.tier;
        trustScore = trust.total;
      } catch (_) { /* trust unavailable */ }

      res.json({
        trustTier,
        trustScore,
        deal: {
          id: deal.id,
          status: deal.status,
          offerAmount: deal.offerAmount,
          acceptedAmount: deal.acceptedAmount,
          closingDate: deal.closingDate,
          closingCosts: deal.closingCosts,
          titleCompany: deal.titleCompany,
        },
        property: property ? {
          address: property.address,
          city: property.city,
          state: property.state,
          county: property.county,
          sizeAcres: property.sizeAcres,
          apn: property.apn,
        } : {},
        compliance: {},
        checklist: {
          total: items.length,
          completed: items.filter((i: any) => i.completed || i.checkedAt).length,
          items: items.map((i: any) => ({
            title: i.title,
            completed: !!(i.completed || i.checkedAt),
            dueDate: i.dueDate,
          })),
        },
        documents: [],
        expiresAt: link.expires_at,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });
}
