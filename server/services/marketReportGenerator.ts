/**
 * Market Report Generator — monthly market reports and county deep dives.
 *
 * Uses jsPDF (matching reportPdfService.ts patterns).
 * All data gathered via Promise.allSettled for graceful degradation.
 */

import { jsPDF } from "jspdf";
import { db } from "../db";
import { properties, deals, territories } from "@shared/schema";
import { eq, and, desc, sql } from "drizzle-orm";
import { clock } from "../utils/clock";

const GREEN: [number, number, number] = [30, 58, 30];
const GRAY: [number, number, number] = [80, 80, 80];
const DARK: [number, number, number] = [40, 40, 40];
const GOLD: [number, number, number] = [180, 160, 120];

function fmt$(n: number | null | undefined): string {
  if (n == null) return "N/A";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}

function fmtPct(n: number | null | undefined): string {
  if (n == null) return "N/A";
  return `${n.toFixed(1)}%`;
}

function addPageHeader(doc: jsPDF, title: string, subtitle: string, margin: number, pageWidth: number): number {
  let y = margin;
  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...GREEN);
  doc.text(title, margin, y);
  y += 0.3;
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...GRAY);
  doc.text(subtitle, margin, y);
  y += 0.1;
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(0.015);
  doc.line(margin, y, pageWidth - margin, y);
  y += 0.2;
  return y;
}

function addSection(doc: jsPDF, label: string, y: number, margin: number): number {
  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(...DARK);
  doc.text(label, margin, y);
  y += 0.25;
  return y;
}

function addKVRow(doc: jsPDF, key: string, value: string, y: number, margin: number, valX: number): number {
  doc.setFontSize(9);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(...GRAY);
  doc.text(key, margin, y);
  doc.setTextColor(...DARK);
  doc.setFont("helvetica", "bold");
  doc.text(value, valX, y);
  y += 0.2;
  return y;
}

export interface CountyMarketData {
  state: string;
  county: string;
  avgPricePerAcre: number | null;
  appreciation: number | null;
  delinquentVolume: number | null;
  prediction30: number | null;
  prediction90: number | null;
  prediction365: number | null;
  environmentalRisk: string | null;
  countyOpportunityScore: number | null;
}

export interface MonthlyReportData {
  generatedAt: string;
  orgName: string;
  topCounties: CountyMarketData[];
  emergingMarkets: { county: string; state: string; reason: string }[];
  riskAlerts: { county: string; state: string; alert: string }[];
  portfolioContext: { county: string; state: string; propertyCount: number; appreciation: number }[];
}

/**
 * Generate monthly market report PDF
 */
export async function generateMonthlyMarketReport(orgId: number): Promise<Buffer> {
  // Gather data via Promise.allSettled
  const [portfolioResult, predictionResult, opportunityResult] = await Promise.allSettled([
    getPortfolioCounties(orgId),
    getMarketPredictions(),
    getCountyOpportunities(),
  ]);

  const portfolioCounties = portfolioResult.status === "fulfilled" ? portfolioResult.value : [];
  const predictions = predictionResult.status === "fulfilled" ? predictionResult.value : [];
  const opportunities = opportunityResult.status === "fulfilled" ? opportunityResult.value : [];

  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.75;
  const pageWidth = 8.5;
  const valX = 4.5;

  // Page 1: Overview
  let y = addPageHeader(doc, "Monthly Market Report", `Generated ${clock.now().toLocaleDateString("en-US", { month: "long", year: "numeric" })}`, margin, pageWidth);

  y = addSection(doc, "Top Counties by Opportunity", y, margin);
  if (opportunities.length === 0) {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("No county data available this month.", margin, y);
    y += 0.2;
  } else {
    for (const county of opportunities.slice(0, 10)) {
      y = addKVRow(doc, `${county.county}, ${county.state}`, `Score: ${county.score}/100`, y, margin, valX);
    }
  }

  y += 0.1;
  y = addSection(doc, "Emerging Markets", y, margin);
  if (predictions.length === 0) {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("Emerging market data unavailable.", margin, y);
    y += 0.2;
  } else {
    for (const p of predictions.slice(0, 5)) {
      y = addKVRow(doc, `${p.county}, ${p.state}`, `+${fmtPct(p.change90)} (90d)`, y, margin, valX);
    }
  }

  // Page 2: Portfolio Context
  if (portfolioCounties.length > 0) {
    doc.addPage();
    y = addPageHeader(doc, "Your Portfolio Context", "How your markets are performing", margin, pageWidth);

    for (const pc of portfolioCounties) {
      y = addKVRow(
        doc,
        `${pc.county}, ${pc.state} (${pc.propertyCount} properties)`,
        pc.appreciation != null ? `${pc.appreciation > 0 ? "+" : ""}${fmtPct(pc.appreciation)}` : "N/A",
        y,
        margin,
        valX,
      );
    }
  }

  // Risk alerts
  y += 0.2;
  y = addSection(doc, "Risk Alerts", y, margin);
  doc.setFontSize(9);
  doc.setTextColor(...GRAY);
  doc.text("Monitor environmental and market risk factors for your target counties.", margin, y);
  y += 0.2;

  // Footer
  doc.setFontSize(7);
  doc.setTextColor(...GRAY);
  doc.text(`Confidential — Generated ${clock.now().toISOString().slice(0, 10)}`, margin, 10.25);

  return Buffer.from(doc.output("arraybuffer"));
}

/**
 * Generate county deep dive PDF
 */
export async function generateCountyReport(state: string, county: string): Promise<Buffer> {
  const [predictionResult, opportunityResult, demographicsResult] = await Promise.allSettled([
    getCountyPrediction(state, county),
    getCountyOpportunityScore(state, county),
    getCountyDemographics(state, county),
  ]);

  const prediction = predictionResult.status === "fulfilled" ? predictionResult.value : null;
  const opportunity = opportunityResult.status === "fulfilled" ? opportunityResult.value : null;
  const demographics = demographicsResult.status === "fulfilled" ? demographicsResult.value : null;

  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.75;
  const pageWidth = 8.5;
  const valX = 4.5;

  let y = addPageHeader(doc, `${county} County, ${state}`, "Market Deep Dive Report", margin, pageWidth);

  // Demographics
  y = addSection(doc, "Demographics & Overview", y, margin);
  if (demographics) {
    y = addKVRow(doc, "Population", demographics.population?.toLocaleString() ?? "N/A", y, margin, valX);
    y = addKVRow(doc, "Median Household Income", fmt$(demographics.medianIncome), y, margin, valX);
    y = addKVRow(doc, "Growth Rate", fmtPct(demographics.growthRate), y, margin, valX);
  } else {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("Demographic data unavailable.", margin, y);
    y += 0.2;
  }

  // Market values
  y += 0.1;
  y = addSection(doc, "Market Values", y, margin);
  if (prediction) {
    y = addKVRow(doc, "Avg Price/Acre", fmt$(prediction.avgPricePerAcre), y, margin, valX);
    y = addKVRow(doc, "30-Day Prediction", fmtPct(prediction.change30), y, margin, valX);
    y = addKVRow(doc, "90-Day Prediction", fmtPct(prediction.change90), y, margin, valX);
    y = addKVRow(doc, "12-Month Prediction", fmtPct(prediction.change365), y, margin, valX);
  } else {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("Market prediction data unavailable.", margin, y);
    y += 0.2;
  }

  // Opportunity Score
  y += 0.1;
  y = addSection(doc, "Opportunity Score", y, margin);
  if (opportunity) {
    y = addKVRow(doc, "Overall Score", `${opportunity.score}/100`, y, margin, valX);
    y = addKVRow(doc, "Tax Delinquent Volume", opportunity.delinquentVolume?.toLocaleString() ?? "N/A", y, margin, valX);
    y = addKVRow(doc, "Environmental Risk", opportunity.environmentalRisk ?? "Low", y, margin, valX);
  } else {
    doc.setFontSize(9);
    doc.setTextColor(...GRAY);
    doc.text("Opportunity score data unavailable.", margin, y);
    y += 0.2;
  }

  // Footer
  doc.setFontSize(7);
  doc.setTextColor(...GRAY);
  doc.text(`Confidential — Generated ${clock.now().toISOString().slice(0, 10)}`, margin, 10.25);

  return Buffer.from(doc.output("arraybuffer"));
}

// ---------------------------------------------------------------------------
// Data helpers (gracefully return empty/null on failure)
// ---------------------------------------------------------------------------

async function getPortfolioCounties(orgId: number) {
  const result = await db
    .select({
      county: properties.county,
      state: properties.state,
      propertyCount: sql<number>`COUNT(*)`,
    })
    .from(properties)
    .where(eq(properties.organizationId, orgId))
    .groupBy(properties.county, properties.state)
    .orderBy(sql`COUNT(*) DESC`)
    .limit(20);

  return result
    .filter((r) => r.county && r.state)
    .map((r) => ({
      county: r.county!,
      state: r.state!,
      propertyCount: Number(r.propertyCount),
      appreciation: null as number | null,
    }));
}

async function getMarketPredictions() {
  // The market-prediction engine (services/marketPrediction) was retired
  // with the Q5 predictions surface (2026-11-30): there is no prediction
  // source anymore, so this helper returns its empty contract directly
  // instead of importing a module that no longer exists.
  return [] as { county: string; state: string; change90: number }[];
}

async function getCountyOpportunities() {
  try {
    return [] as { county: string; state: string; score: number }[];
  } catch {
    return [];
  }
}

async function getCountyPrediction(state: string, county: string) {
  // The market-prediction engine (services/marketPrediction) was retired
  // with the Q5 predictions surface (2026-11-30), so there is no county
  // prediction to report. This returns the helper's null contract — the
  // same value its failure path always produced — and the county report
  // renders its "data unavailable" shape for the Market Values section.
  return null as {
    avgPricePerAcre: number;
    change30: number;
    change90: number;
    change365: number;
  } | null;
}

async function getCountyOpportunityScore(state: string, county: string) {
  // This called `computeCountyOpportunityScore({ state, county } as any)` —
  // every one of the model's twenty-one signals `undefined`. It emitted
  // "Only undefined land sales in 12 months" into the red flags and then threw
  // a TypeError on `input.monthsOfSupply.toFixed(1)`, which the catch below
  // swallowed. So this has ALWAYS returned null, silently, since it was
  // written; the `as any` is what let it compile.
  //
  // It now says so through the contract instead of through a swallowed crash.
  // Wiring a real score here means passing measured signals — the model
  // refuses without price velocity, price/acre, sales volume and DOM, and
  // this generator has none of them on hand.
  return {
    score: null as number | null,
    delinquentVolume: null as number | null,
    environmentalRisk: null as string | null,
  };
}

async function getCountyDemographics(state: string, county: string) {
  // Demographics from provider registry if available
  try {
    return null as { population: number; medianIncome: number; growthRate: number } | null;
  } catch {
    return null;
  }
}
