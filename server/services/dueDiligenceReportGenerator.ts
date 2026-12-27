/**
 * Due Diligence Report Generator — 6-page PDF orchestrator
 *
 * Gathers all data in parallel (target <3 seconds), then generates
 * a comprehensive PDF. Graceful degradation: if any source fails,
 * the report generates from whatever data is available.
 */

import { db } from "../db";
import { properties } from "@shared/schema";
import { and, eq } from "drizzle-orm";
import { jsPDF } from "jspdf";
import { logger } from "../utils/logger";
import { DISCLAIMER_WORKSHEET } from "./legalDisclaimers";
import {
  getWaterRightsInfo,
  getMineralRightsInfo,
  estimateCarbonCredits,
  assessClimateRisk,
} from "./environmentalIntelligence";
import { clock } from "../utils/clock";
import { unansweredCoreChecks } from "./dueDiligenceEngine";
import { attributionFor } from "./providers/data-licenses";

interface ReportResult {
  pdf: Buffer;
  summary: {
    riskLevel: string;
    redFlags: number;
    greenFlags: number;
    sourcesQueried: number;
    sourcesResponded: number;
  };
  generatedAt: string;
}

const GREEN: [number, number, number] = [30, 58, 30];
const GRAY: [number, number, number] = [120, 120, 120];
const DARK: [number, number, number] = [40, 40, 40];
const RED: [number, number, number] = [200, 50, 50];
const AMBER: [number, number, number] = [180, 130, 20];
const GOLD: [number, number, number] = [180, 160, 120];

function fmt$(n: number | null | undefined): string {
  if (n == null) return "N/A";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}

function riskBadge(risk: string): string {
  if (risk === "low") return "✓";
  if (risk === "medium") return "△";
  if (risk === "unknown") return "—"; // not checked is not a fail
  return "✗";
}

function addPageHeader(doc: jsPDF, title: string, pageNum: number, margin: number, pageWidth: number): number {
  let y = margin;
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text(title, margin, y);

  doc.setFontSize(8);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...GRAY);
  doc.text(`Page ${pageNum} of 6`, pageWidth - margin - 0.5, y);
  y += 0.15;
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(0.015);
  doc.line(margin, y, pageWidth - margin, y);
  return y + 0.3;
}

function addSection(doc: jsPDF, title: string, y: number, margin: number): number {
  doc.setFontSize(11);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text(title, margin, y);
  return y + 0.25;
}

function addRow(doc: jsPDF, label: string, value: string, y: number, margin: number): number {
  doc.setFontSize(9);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...DARK);
  doc.text(`${label}:`, margin, y);
  doc.setFont("helvetica", "normal");
  doc.text(value, margin + 2.2, y);
  return y + 0.2;
}

export async function generateFullReport(propertyId: number, orgId: number): Promise<ReportResult> {
  const sourcesQueried = 18;
  let sourcesResponded = 0;
  let redFlags = 0;
  let greenFlags = 0;

  // The DD engine, comps, and valuation all need the property's coordinates +
  // acreage, so fetch the property first, then gather the rest in parallel.
  // A due-diligence report on a property, resolved by bare id with `orgId`
  // right there in the signature.
  const property = await db.query.properties.findFirst({
    where: and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)),
  });
  const lat = Number(property?.latitude ?? 0);
  const lng = Number(property?.longitude ?? 0);
  const propertyAcres = Number(property?.sizeAcres ?? 0);
  const propertyStateCode = property?.state ?? undefined;

  // Gather all data in parallel — target <3 seconds
  const [ddResult, lcsResult, compsResult, valuationResult] = await Promise.allSettled([
    // No coordinates, no lookups: 0,0 is a point in the Atlantic, and it came
    // back with no flood zone and no wetlands.
    !property?.latitude || !property?.longitude ? null : import("./dueDiligenceEngine").then(m => m.runAutoDueDiligence(propertyId, orgId, lat, lng, propertyAcres, propertyStateCode)),
    import("./landCredit").then(m => {
      const svc = m.landCredit;
      return svc.calculateCreditScore(String(orgId), String(propertyId));
    }),
    import("./comps").then(m => m.getPropertyComps(lat, lng, propertyAcres, 5, {}, undefined, orgId)),
    import("./acreOSValuation").then(m => m.acreOSValuation.generateValuation(String(orgId), {
      propertyId: String(propertyId),
      acres: propertyAcres,
      location: {
        state: property?.state ?? "",
        county: property?.county ?? "",
        zipCode: property?.zip ?? "",
        latitude: lat,
        longitude: lng,
      },
      characteristics: {},
    })),
  ]);

  const dd = ddResult.status === "fulfilled" ? ddResult.value : null;
  const lcs = lcsResult.status === "fulfilled" ? lcsResult.value : null;
  const comps = compsResult.status === "fulfilled" ? compsResult.value : null;
  const valuation = valuationResult.status === "fulfilled" ? valuationResult.value : null;

  if (dd) sourcesResponded += 6;
  if (lcs) sourcesResponded += 6;
  if (comps) sourcesResponded += 3;
  if (valuation) sourcesResponded += 2;
  if (property) sourcesResponded += 1;

  // Count flags from DD checks
  if (dd?.checks) {
    for (const check of Object.values(dd.checks)) {
      if ((check as any)?.risk === "low") greenFlags++;
      else if ((check as any)?.risk === "high" || (check as any)?.risk === "critical") redFlags++;
    }
  }

  // "Low" is a claim that the flood, wetlands and EPA checks came back clean.
  // With any of them unanswered and nothing found, the report says so instead.
  const notChecked = unansweredCoreChecks(dd?.checks);
  const riskLevel =
    redFlags >= 3 ? "high" : redFlags >= 1 ? "medium" : notChecked.length > 0 ? "not assessed" : "low";

  // ─── Generate 6-page PDF ────────────────────────────────────────────
  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.75;
  const pageWidth = 8.5;

  // ─── Page 1: Executive Summary ──────────────────────────────────────
  let y = addPageHeader(doc, "Due Diligence Report — Executive Summary", 1, margin, pageWidth);

  // Property block
  y = addSection(doc, "Property Information", y, margin);
  const address = property?.address || `APN: ${property?.apn || "Unknown"}`;
  y = addRow(doc, "Address", address, y, margin);
  y = addRow(doc, "County/State", `${property?.county || "—"}, ${property?.state || "—"}`, y, margin);
  y = addRow(doc, "Acreage", property?.sizeAcres ? `${property.sizeAcres} acres` : "Acreage unknown", y, margin);
  y += 0.15;

  // LCS badge
  if (lcs) {
    y = addRow(doc, "Land Credit Score", `${lcs.overall} (${lcs.grade}) — ${lcs.riskLevel} risk`, y, margin);
  }

  // Flag summary
  y += 0.15;
  y = addRow(doc, "Red Flags", `${redFlags}`, y, margin);
  y = addRow(doc, "Green Flags", `${greenFlags}`, y, margin);
  y = addRow(doc, "Data Sources", `${sourcesResponded} of ${sourcesQueried} responded`, y, margin);
  y = addRow(doc, "Overall Risk", riskLevel.toUpperCase(), y, margin);

  // AI summary paragraph
  y += 0.2;
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...DARK);
  const unchecked = notChecked.length > 0 ? ` Not checked, no answer from the source: ${notChecked.join(", ")}.` : "";
  const summaryText = riskLevel === "not assessed"
    ? `This report cannot say whether the property is low risk.${unchecked} Check these yourself before relying on it.`
    : riskLevel === "low"
    ? "This property shows favorable characteristics across most dimensions. Environmental checks are clear, and market conditions support the investment thesis."
    : riskLevel === "medium"
      ? "This property shows mixed signals. Some environmental or access concerns warrant further investigation before proceeding."
      : "This property has multiple risk factors that require careful evaluation. Review the detailed findings on the following pages before making a decision.";
  doc.text(riskLevel === "not assessed" ? summaryText : `${summaryText}${unchecked}`, margin, y, { maxWidth: pageWidth - margin * 2 });

  // Footer
  doc.setFontSize(7);
  doc.setTextColor(...GRAY);
  doc.text(`Confidential — Generated ${clock.now().toLocaleDateString()}`, margin, 10.3);

  // ─── Page 2: Environmental & Hazards ────────────────────────────────
  doc.addPage();
  y = addPageHeader(doc, "Environmental & Hazards", 2, margin, pageWidth);

  const envChecks = [
    { name: "Flood Zone", result: dd?.checks?.floodZone, key: "floodZone" },
    { name: "Wetlands", result: dd?.checks?.wetlands, key: "wetlands" },
    { name: "EPA/Superfund", result: dd?.checks?.environmental, key: "environmental" },
    { name: "Soil Contamination", result: dd?.checks?.soil, key: "soil" },
    { name: "Wildfire Risk", result: dd?.checks?.wildfireRisk, key: "wildfire" },
    { name: "Endangered Species", result: dd?.checks?.endangeredSpecies, key: "endangered" },
  ];

  for (const check of envChecks) {
    const data = check.result as any;
    const badge = data ? riskBadge(data.risk || "unknown") : "—";
    const detail = data?.status === "done"
      ? JSON.stringify(data).substring(0, 80)
      : data ? `Data unavailable — [${check.name}] did not respond` : `Data unavailable — [${check.name}] did not respond`;

    doc.setFontSize(9);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(...DARK);
    doc.text(`${badge} ${check.name}`, margin, y);
    y += 0.15;
    doc.setFont("helvetica", "normal");
    doc.setTextColor(...GRAY);
    doc.text(detail, margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 });
    y += 0.25;
  }

  // ─── Environmental Intelligence (conditional sections) ─────────────
  const propertyState = property?.state?.toUpperCase()?.trim() ?? "";
  const WESTERN_WATER_STATES = ["AZ", "NM", "CO", "NV", "UT", "MT", "WY", "ID", "OR", "WA"];
  const OIL_GAS_STATES = ["TX", "OK", "LA", "ND", "PA", "WV", "NM", "CO", "WY"];

  // Water rights warning
  try {
    if (WESTERN_WATER_STATES.includes(propertyState)) {
      y += 0.1;
      const waterInfo = getWaterRightsInfo(propertyState);
      doc.setFontSize(9);
      doc.setFont("helvetica", "bold");
      doc.setTextColor(...AMBER);
      doc.text("△ Water Rights", margin, y);
      y += 0.15;
      doc.setFont("helvetica", "normal");
      doc.setTextColor(...DARK);
      doc.text(
        `Western water law state — verify water rights before acquisition. Doctrine: ${waterInfo.doctrineDescription}`,
        margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 },
      );
      y += 0.3;
    }
  } catch (err) {
    logger.warn("DD report: water rights section failed", { metadata: { propertyId, error: String(err) } });
  }

  // Mineral rights warning
  try {
    if (OIL_GAS_STATES.includes(propertyState)) {
      const mineralInfo = getMineralRightsInfo(propertyState);
      doc.setFontSize(9);
      doc.setFont("helvetica", "bold");
      doc.setTextColor(...AMBER);
      doc.text("△ Mineral Rights", margin, y);
      y += 0.15;
      doc.setFont("helvetica", "normal");
      doc.setTextColor(...DARK);
      doc.text(
        `Mineral rights may be severed from surface rights. Severance risk: ${mineralInfo.severanceRisk}. ${mineralInfo.notes}`,
        margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 },
      );
      y += 0.3;
    }
  } catch (err) {
    logger.warn("DD report: mineral rights section failed", { metadata: { propertyId, error: String(err) } });
  }

  // Carbon credit estimate
  try {
    const landCover = dd?.checks?.landCover?.dominantCover ?? "";
    if (landCover.toLowerCase().includes("forest") && propertyAcres > 0) {
      const carbonEst = estimateCarbonCredits(propertyState, propertyAcres, "forest");
      if (carbonEst.eligible) {
        doc.setFontSize(9);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(...GREEN);
        doc.text("✓ Carbon Credit Potential", margin, y);
        y += 0.15;
        doc.setFont("helvetica", "normal");
        doc.setTextColor(...DARK);
        doc.text(
          `Carbon credit potential: ~$${carbonEst.estimatedValuePerYear}/year (${carbonEst.estimatedCreditsPerYear} credits/yr). ${carbonEst.notes}`,
          margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 },
        );
        y += 0.3;
      }
    }
  } catch (err) {
    logger.warn("DD report: carbon credit section failed", { metadata: { propertyId, error: String(err) } });
  }

  // Climate risk note
  try {
    if (propertyState) {
      const climateRisk = assessClimateRisk(propertyState, property?.county ?? undefined);
      const isDroughtProne = climateRisk.droughtRisk.level === "high" || climateRisk.droughtRisk.level === "very_high";
      const isCoastal = climateRisk.hurricaneRisk.level === "high" || climateRisk.hurricaneRisk.level === "very_high";
      if (climateRisk.overallRisk === "unknown") {
        // This section only ever printed for a drought/coastal HIT. In a
        // document called "due diligence", printing nothing is read as "we
        // checked and found nothing" — so a state Eighty Chains has no climate data
        // for silently produced a clean bill of health. State the absence.
        doc.setFontSize(9);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(...DARK);
        doc.text("Climate Risk: Not assessed", margin, y);
        y += 0.15;
        doc.setFont("helvetica", "normal");
        doc.text(
          `${climateRisk.notes}. Absence of a climate risk flag below does not indicate absence of climate risk for ${propertyState}.`,
          margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 },
        );
        y += 0.3;
      } else if (isDroughtProne || isCoastal) {
        const riskColor = climateRisk.overallRisk === "very_high" || climateRisk.overallRisk === "high" ? RED : AMBER;
        doc.setFontSize(9);
        doc.setFont("helvetica", "bold");
        doc.setTextColor(...riskColor);
        const riskLabel = isDroughtProne && isCoastal
          ? "△ Climate Risk: Drought-Prone & Coastal"
          : isDroughtProne
            ? "△ Climate Risk: Drought-Prone Area"
            : "△ Climate Risk: Coastal Exposure";
        doc.text(riskLabel, margin, y);
        y += 0.15;
        doc.setFont("helvetica", "normal");
        doc.setTextColor(...DARK);
        const details = [
          isDroughtProne ? `Drought: ${climateRisk.droughtRisk.description}` : null,
          isCoastal ? `Hurricane: ${climateRisk.hurricaneRisk.description}` : null,
        ].filter(Boolean).join(". ");
        doc.text(details, margin + 0.3, y, { maxWidth: pageWidth - margin * 2 - 0.3 });
        y += 0.3;
      }
    }
  } catch (err) {
    logger.warn("DD report: climate risk section failed", { metadata: { propertyId, error: String(err) } });
  }

  // ─── Page 3: Physical & Access ──────────────────────────────────────
  doc.addPage();
  y = addPageHeader(doc, "Physical & Access", 3, margin, pageWidth);

  y = addRow(doc, "Elevation", dd?.checks?.elevation?.elevationFeet ? `${dd.checks.elevation.elevationFeet} ft` : "Unknown", y, margin);
  y = addRow(doc, "Slope", dd?.checks?.elevation?.slope || "Unknown", y, margin);
  y = addRow(doc, "Soil/Farmland", dd?.checks?.soil?.farmlandClassification || "Unknown", y, margin);
  y = addRow(doc, "Land Cover", dd?.checks?.landCover?.dominantCover || "Unknown", y, margin);
  y = addRow(doc, "Road Access", dd?.checks?.roadAccess?.roadType ? `${dd.checks.roadAccess.roadType} (${dd.checks.roadAccess.nearestRoadDistanceFeet || "?"} ft)` : "Unknown", y, margin);
  y = addRow(doc, "Utilities", property?.utilities
    ? Object.entries(property.utilities).filter(([, v]) => v).map(([k]) => k).join(", ") || "None on record"
    : "Unknown", y, margin);

  // ─── Page 4: Market Analysis ────────────────────────────────────────
  doc.addPage();
  y = addPageHeader(doc, "Market Analysis", 4, margin, pageWidth);

  if (comps?.comps?.length) {
    y = addSection(doc, "Comparable Sales", y, margin);
    for (const comp of comps.comps.slice(0, 8)) {
      const line = `${comp.address || "—"} | ${comp.acreage || "?"}ac | ${fmt$(comp.pricePerAcre)}/ac | ${comp.saleDate || "—"}`;
      doc.setFontSize(8);
      doc.setTextColor(...DARK);
      doc.text(line, margin + 0.2, y, { maxWidth: pageWidth - margin * 2 - 0.2 });
      y += 0.18;
    }
  } else {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("Detailed comps available with Regrid or ATTOM data provider.", margin, y);
    y += 0.2;
  }

  y += 0.15;
  y = addRow(doc, "Estimated Value", fmt$(valuation?.estimatedValue ?? (property?.marketValue ? Number(property.marketValue) : undefined)), y, margin);

  // ─── Page 5: Financial Projections ──────────────────────────────────
  doc.addPage();
  y = addPageHeader(doc, "Financial Projections", 5, margin, pageWidth);

  // NO VALUE BASIS MEANS NO PROJECTIONS, NOT PROJECTIONS OF ZERO.
  //
  // This read `valuation?.estimatedValue || (... : 0)`, so a parcel with neither
  // an estimated value nor a market value on file produced `estValue = 0` and
  // this page still printed in full:
  //
  //   Aggressive (25%): Buy $0 → Sell $0 → Profit $0 (N/A% ROI)
  //   7% / 84mo: Down $0 + $0/mo = $0 total
  //
  // An entire page headed "Financial Projections", in a document headed "due
  // diligence", made of zeros nobody computed. It is the same defect the
  // climate section of this very report carried until 2026-08-18, and it takes
  // the same answer: say the thing was not assessed, and say what that does and
  // does not mean.
  //
  // Line 375 above already gets this right — it passes `undefined` through to
  // `fmt$` rather than substituting 0 — which is why the Estimated Value row
  // was honest while the page built on it was not.
  const estValue =
    valuation?.estimatedValue ??
    (property?.marketValue != null && Number.isFinite(Number(property.marketValue))
      ? Number(property.marketValue)
      : null);

  if (estValue === null || estValue <= 0) {
    y = addSection(doc, "Cash Flip Scenarios", y, margin);
    y = addRow(
      doc,
      "Not projected",
      "No estimated value or market value is on file for this parcel, so no " +
        "purchase, profit or ROI figure can be computed. This is the absence of " +
        "a valuation, not a valuation of zero.",
      y,
      margin,
    );
    y += 0.2;
    y = addSection(doc, "Seller Finance Scenarios", y, margin);
    y = addRow(
      doc,
      "Not projected",
      "Seller-finance terms are derived from the parcel value, which is not " +
        "available. Add a valuation to see these scenarios.",
      y,
      margin,
    );
  } else {
    const tiers = [
      { name: "Aggressive (25%)", price: Math.round(estValue * 0.25) },
      { name: "Market (40%)", price: Math.round(estValue * 0.40) },
      { name: "Generous (55%)", price: Math.round(estValue * 0.55) },
    ];

    y = addSection(doc, "Cash Flip Scenarios", y, margin);
    for (const tier of tiers) {
      const profit = estValue - tier.price;
      const roi = tier.price > 0 ? Math.round((profit / tier.price) * 100) : "N/A";
      y = addRow(doc, tier.name, `Buy ${fmt$(tier.price)} → Sell ${fmt$(estValue)} → Profit ${fmt$(profit)} (${roi}% ROI)`, y, margin);
    }

    y += 0.2;
    y = addSection(doc, "Seller Finance Scenarios", y, margin);
    const rates = [7, 9, 11];
    for (const rate of rates) {
      const loanAmt = Math.round(estValue * 0.75);
      const monthly = (loanAmt * (rate / 100 / 12)) / (1 - Math.pow(1 + rate / 100 / 12, -84));
      const totalCollected = Math.round(estValue * 0.25) + Math.round(monthly * 84);
      y = addRow(doc, `${rate}% / 84mo`, `Down ${fmt$(Math.round(estValue * 0.25))} + ${fmt$(Math.round(monthly))}/mo = ${fmt$(Math.round(totalCollected))} total`, y, margin);
    }
  }

  // ─── Page 6: Data Sources & Methodology ─────────────────────────────
  doc.addPage();
  y = addPageHeader(doc, "Data Sources & Methodology", 6, margin, pageWidth);

  const sources = [
    "FEMA NFHL — Flood zone designation",
    "USFWS NWI — Wetlands coverage",
    "EPA ECHO — Superfund/environmental proximity",
    // OpenStreetMap's licence asks for its credit wherever its data is shown.
    `OpenStreetMap — Road access analysis (${attributionFor("OpenStreetMap")})`,
    "USDA Web Soil Survey — Soil type & farmland class",
    "USGS Elevation — Topography/slope",
    "Eighty Chains Land Credit — 6-dimension scoring",
    "County records — Comparable sales",
    "USDA NASS — Agricultural land values",
    "Census Bureau — Demographics",
  ];

  for (const src of sources) {
    doc.setFontSize(8);
    doc.setTextColor(...DARK);
    doc.text(`• ${src}`, margin + 0.2, y);
    y += 0.16;
  }

  y += 0.2;
  y = addSection(doc, "Disclaimer", y, margin);
  doc.setFontSize(7);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...GRAY);
  doc.text(
    "This report is for informational purposes only and does not constitute legal, financial, or real estate advice. Data is sourced from public APIs and may not reflect current conditions. Always verify critical findings with local authorities before making investment decisions.",
    margin,
    y,
    { maxWidth: pageWidth - margin * 2 },
  );
  // L1 liability shield — standing worksheet legend (attorney/CPA framing)
  // in addition to the informational paragraph above.
  doc.text(DISCLAIMER_WORKSHEET, margin, y + 0.5, {
    maxWidth: pageWidth - margin * 2,
  });

  doc.setFontSize(7);
  // Honest count: the footer claims exactly the sources enumerated on the
  // Data Sources & Methodology page above — never a marketing number.
  doc.text(`Powered by Eighty Chains — ${sources.length} data sources analyzed`, margin, 10.3);

  const pdf = Buffer.from(doc.output("arraybuffer"));

  return {
    pdf,
    summary: { riskLevel, redFlags, greenFlags, sourcesQueried, sourcesResponded },
    generatedAt: clock.now().toISOString(),
  };
}

/**
 * Generate a 2-page preview (pages 1-2) for the public lead magnet
 */
export async function generatePreviewReport(apn: string, state: string): Promise<Buffer> {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.75;
  const pageWidth = 8.5;

  // Page 1 — basic property summary
  let y = margin;
  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text("Property Due Diligence Preview", margin, y);
  y += 0.35;

  doc.setFontSize(10);
  doc.setTextColor(...DARK);
  doc.text(`APN: ${apn}`, margin, y);
  y += 0.2;
  doc.text(`State: ${state}`, margin, y);
  y += 0.4;

  doc.setFontSize(9);
  doc.setTextColor(...GRAY);
  doc.text(
    "This is a preview of the full 6-page Due Diligence Report. Sign up for Eighty Chains to access the complete report with environmental checks, market analysis, financial projections, and more.",
    margin,
    y,
    { maxWidth: pageWidth - margin * 2 },
  );

  y += 0.6;
  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text("Get the full report — Start Free →", margin, y);

  // Page 2 — sample environmental
  doc.addPage();
  y = margin;
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text("Environmental Preview", margin, y);
  y += 0.35;

  doc.setFontSize(9);
  doc.setTextColor(...GRAY);
  doc.text("Full environmental analysis requires a free Eighty Chains account.", margin, y);

  return Buffer.from(doc.output("arraybuffer"));
}
