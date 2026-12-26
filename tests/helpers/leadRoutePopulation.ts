/**
 * The REST routes that read leads, and how the assigned-only rule reaches each.
 *
 * Shared by assignedOnlyLeadSurfaces.test.ts (every route is classified) and
 * assignedOnlyLeadRoutes.realdb.test.ts (every GET is called as a VA).
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { parseLeadIdSegment } from "../../server/middleware/assignedLeadScopeGate";
import { ROUTE_MANIFEST } from "../../server/routeManifest";
import { stripComments } from "./stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ── the population ─────────────────────────────────────────────────────────

const censusKeys = [...new Set([...read("tests/unit/purposeLedgerCensus.test.ts").matchAll(/^\s+"(server\/[^"]+)":/gm)].map((m) => m[1]))];
export const routeKeys = censusKeys.filter((k) => / route:/.test(k));
export const toolKeys = censusKeys.filter((k) => k.startsWith("server/ai/tools.ts case:")).map((k) => k.split("case:")[1]);

export interface Route { key: string; verb: string; fullPath: string; middleware: string; handler: string }

function routesOf(file: string): Map<string, Route> {
  const src = stripComments(read(file));
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const mount = ROUTE_MANIFEST.find((m) => `server/${m.file}` === file)?.mountPath ?? "";
  const out = new Map<string, Route>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.arguments.length >= 2 && ts.isPropertyAccessExpression(n.expression) && ts.isStringLiteralLike(n.arguments[0])) {
      const verb = n.expression.name.text.toUpperCase();
      const p = n.arguments[0].text;
      const key = `${file} route:${verb} ${p}`;
      if (!out.has(key) && p.startsWith("/")) {
        out.set(key, {
          key,
          verb,
          fullPath: `${mount === "/" ? "" : mount}${p}`,
          middleware: n.arguments.slice(1, -1).map((a) => a.getText(sf)).join(" , "),
          handler: n.arguments[n.arguments.length - 1].getText(sf),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const byFile = new Map<string, Map<string, Route>>();
export function routeFor(key: string): Route | undefined {
  const file = key.split(" route:")[0];
  if (!byFile.has(file)) byFile.set(file, routesOf(file));
  return byFile.get(file)!.get(key);
}

// ── the classes ────────────────────────────────────────────────────────────

/** Permissions no role that can be assigned-only by default, and no plain member, holds. */
export const ADMIN_PERMISSIONS = ["canExportData", "canImportData", "canCreateCampaign", "canDeleteLeads"] as const;

/** The shared rule (alone, or with the login beside it), or one of the two write guards built on it. */
const NARROWED = /\b(?:assignedLeadScopeForRequest|leadViewerForRequest|refuseBulkLeadWrite|assertAssignedLeadWritable|actionsInLeadScope)\(|\bpermissions\??\.viewOnlyAssignedLeads\b/;
const ROLE = new RegExp(
  String.raw`\brequireFounder\b|\bisFounderAdmin\b|\bownerOrAdmin\b|requireRole\(\["owner", "admin"\]|requireScope\("tenant_pii_(?:read|write)"\)|requirePermission\("(?:${ADMIN_PERMISSIONS.join("|")})"\)`,
);
/** Handlers that refuse everyone but an owner, an admin or a founder in their first statement. */
const ROLE_IN_HANDLER = /^async \([^)]*\)[^{]*\{\s*(?:try \{\s*const org = \(req as AuthenticatedRequest\)\.organization;\s*)?if \(!(?:\(await requireOrgOwnerOrAdmin\(req, res\)\)|org\?\.isFounder)\)/;
const BODY_LEAD = /\bleadIds?\b/;
const READS_BODY = /\breq\.body\b/;

const OUTSIDER_FILES = new Set([
  "server/routes-borrower.ts",
  "server/api-v1/leads.ts",
  "server/index.ts",
  "server/routes-inbound-email.ts",
  "server/routes-owner-optout.ts",
  "server/routes-public-land.ts",
]);

export function classOf(r: Route): "path" | "narrowed" | "role" | "outsider" | "body" | null {
  const sample = r.fullPath.replace(/:[A-Za-z]+/g, "7");
  if (/:/.test(r.fullPath) && parseLeadIdSegment(sample)?.ids.includes(7)) return "path";
  if (NARROWED.test(r.handler)) return "narrowed";
  if (ROLE.test(r.middleware) || ROLE_IN_HANDLER.test(r.handler)) return "role";
  if (OUTSIDER_FILES.has(r.key.split(" route:")[0]) || r.fullPath.startsWith("/api/webhooks/")) return "outsider";
  if (r.verb !== "GET" && READS_BODY.test(r.handler) && BODY_LEAD.test(r.handler) && !REVIEWED[r.key]) return "body";
  return null;
}

const OWNER_OF_LAND = "public parcel or tax-roll data about land, not a lead";
const DOCUMENT = "a document or page for a deal, note or property the person can already open; it names the seller or borrower";
const FIGURES = "organization-wide counts; names no lead";

export const REVIEWED: Record<string, { kind: "no_lead" | "open"; why: string }> = {
  "server/routes-leads.ts route:POST /api/leads": { kind: "no_lead", why: "makes a lead from what the person typed and returns that one" },
  "server/routes-organization.ts route:POST /api/organization/invitations/accept": { kind: "no_lead", why: "accepts a team invitation; the assigned-only column it writes is the default" },
  "server/routes.ts route:POST /api/import/auto-delinquent": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-ai-operations.ts route:POST /patterns/analyze": { kind: "no_lead", why: "price and days figures from one closed deal" },
  "server/routes-deal-patterns.ts route:POST /extract/:dealId": { kind: "no_lead", why: "price and days figures from one closed deal" },
  "server/routes-customer-letter.ts route:POST /generate": { kind: "no_lead", why: FIGURES },
  "server/routes-epic-services.ts route:POST /seller-motivation/rescore-org": { kind: "no_lead", why: "answers that rescoring is not available" },
  "server/routes-due-diligence.ts route:POST /:id/run": { kind: "open", why: DOCUMENT },
  "server/routes-due-diligence.ts route:GET /:propertyId/owner": { kind: "open", why: DOCUMENT },
  "server/routes-deals.ts route:POST /api/due-diligence/:propertyId/lookup/tax": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-field-scout.ts route:GET /properties/parcel-lookup": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-land-data.ts route:GET /api/land-data/parcels/:parcelKey": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-land-data.ts route:GET /api/land-data/parcel-lookup": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-properties.ts route:POST /api/parcels/lookup": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-properties.ts route:POST /api/properties/:id/fetch-parcel": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-properties.ts route:POST /api/properties/fetch-all-parcels": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-tax-researcher.ts route:POST /listings/:id/won-certificate": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-tax-researcher.ts route:POST /listings/:id/bid-log": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-title-search.ts route:POST /search": { kind: "no_lead", why: OWNER_OF_LAND },
  "server/routes-buyer-qualification.ts route:POST /:id/background": { kind: "open", why: DOCUMENT },
  "server/routes-buyer-qualification.ts route:POST /:id/assess": { kind: "open", why: DOCUMENT },
  "server/routes-buyer-qualification.ts route:GET /:id/report": { kind: "open", why: DOCUMENT },
  "server/routes-ai-operations.ts route:POST /buyer-matching/match": { kind: "open", why: DOCUMENT },
  "server/routes-closing.ts route:POST /api/deals/:id/closing-package": { kind: "open", why: DOCUMENT },
  "server/routes-contract-chain.ts route:GET /api/deals/:id/contract-preview": { kind: "open", why: DOCUMENT },
  "server/routes-contract-chain.ts route:POST /api/deals/:id/contract": { kind: "open", why: DOCUMENT },
  "server/routes-deals.ts route:GET /api/properties/:id/report": { kind: "open", why: DOCUMENT },
  "server/routes-deals.ts route:GET /api/properties/:id/report/pdf": { kind: "open", why: DOCUMENT },
  "server/routes-deals.ts route:GET /api/deals/:id/report": { kind: "open", why: DOCUMENT },
  "server/routes-deals.ts route:POST /api/deals/:id/offer-letter-pdf": { kind: "open", why: DOCUMENT },
  "server/routes-doc-system.ts route:GET /api/documents/resolve-context": { kind: "open", why: DOCUMENT },
  "server/routes-doc-system.ts route:POST /api/generated-documents": { kind: "open", why: DOCUMENT },
  "server/routes-doc-system.ts route:POST /api/document-packages/:id/generate-all": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:GET /api/notes/:id/document": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:GET /api/properties/:id/deed": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:POST /api/documents/generate/settlement-statement": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:POST /api/documents/generate/promissory-note": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:POST /api/documents/generate/warranty-deed": { kind: "open", why: DOCUMENT },
  "server/routes-documents.ts route:POST /api/documents/generate": { kind: "open", why: DOCUMENT },
  "server/routes-finance.ts route:POST /api/notes/:id/send-reminder": { kind: "open", why: DOCUMENT },
  "server/routes-finance.ts route:POST /api/notes/:id/dunning": { kind: "open", why: DOCUMENT },
  "server/routes-finance.ts route:GET /api/finance/ltv-report": { kind: "open", why: DOCUMENT },
  "server/routes-finance.ts route:GET /api/notes/:id/schedule/pdf": { kind: "open", why: DOCUMENT },
  "server/routes-finance.ts route:GET /api/finance/ltv/:noteId": { kind: "open", why: DOCUMENT },
  "server/routes-properties.ts route:GET /api/properties/:id/report.pdf": { kind: "open", why: DOCUMENT },
  "server/routes-trust-checks.ts route:GET /api/deals/:id/fraud-check": { kind: "open", why: DOCUMENT },
  "server/routes-wholesale-disposition.ts route:GET /deals/:dealId/seller-follow-ups/preview": { kind: "open", why: DOCUMENT },
  "server/routes-wholesale-disposition.ts route:POST /deals/:dealId/seller-follow-ups": { kind: "open", why: DOCUMENT },
  "server/routes-wholesale-disposition.ts route:GET /deals/:dealId/seller-follow-ups": { kind: "open", why: DOCUMENT },
  "server/routes-analytics.ts route:GET /api/analytics/cohort-dashboard": { kind: "no_lead", why: FIGURES },
  "server/routes-organization.ts route:GET /api/team/performance": { kind: "no_lead", why: FIGURES },
  "server/routes-platform-features.ts route:GET /api/pipeline/attribution": { kind: "no_lead", why: FIGURES },
  "server/routes-finance.ts route:POST /api/finance/process": { kind: "no_lead", why: FIGURES },
  "server/routes-onboarding.ts route:POST /complete": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:GET /controls": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:PATCH /controls": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:PATCH /controls/my-override": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:POST /controls/reset-rails": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:POST /pause": { kind: "no_lead", why: FIGURES },
  "server/routes-pax-controls.ts route:POST /resume": { kind: "no_lead", why: FIGURES },
  "server/routes-communications.ts route:POST /api/workflows/:id/test": { kind: "open", why: "runs an organization's own workflow on the lead its test data names" },
  "server/routes-support-tickets.ts route:POST /api/support/tickets/:id/messages": { kind: "open", why: "support chat's lead tools read the whole organization (server/ai/supportAgent.ts)" },
};
