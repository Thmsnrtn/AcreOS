/**
 * Bid-estimate extraction (CT-3).
 *
 * Devon §2.2: "I want to put them side-by-side: line by line, where does
 * Marcus go cheaper than Tony on flooring; where does Carlos pad the
 * demolition. […] this is exactly the kind of LLM-extraction problem the
 * platform brags about for other workflows."
 *
 * Takes free-text contractor estimate (pasted from PDF, email body, or
 * an OCR'd image) and returns the FF-5 bid shape:
 *   { totalCents, categoryBreakdown, notes }
 *
 * categoryBreakdown is a Record<RehabLineCategory, cents>. The LLM is
 * instructed to map line items into our 23-category taxonomy; an item
 * that doesn't fit cleanly goes into 'other'.
 *
 * Cost: this is a SIMPLE task (well-structured extraction with a fixed
 * output schema), routed to deepseek-chat by default ($0.14/$0.28 per
 * million tokens).
 */

import { routeSimpleTask } from "./aiRouter";
import { REHAB_LINE_CATEGORIES } from "@shared/schema";
import { formatCents } from "@shared/finance/cents";
import { logger } from "../utils/logger";
import { BidEstimateUnreadableError } from "./bidEstimateRefusal";

export interface ExtractedBid {
  /** The contractor's own bottom line, or null when the estimate states none. Never a sum worked out here. */
  totalCents: number | null;
  categoryBreakdown: Partial<Record<typeof REHAB_LINE_CATEGORIES[number], number>>;
  notes?: string;
  /** Confidence 0-1 the LLM assigns to its own extraction. */
  confidence: number;
  warnings: string[];
}

const SYSTEM_PROMPT = `You are a careful contractor-estimate parser for a real-estate operations platform.

Given a free-text contractor estimate (paste of a PDF body, email, or OCR transcript), extract:

1. TOTAL — the bottom-line total in CENTS. If the document gives multiple totals (e.g. "subtotal" then "with tax"), pick the FINAL total the customer would pay. Round to whole cents. If the document states no total, return null: do not add one up yourself.

2. CATEGORY BREAKDOWN — a flat object mapping our category keys to cents. Each line item gets bucketed into ONE of these categories:
   demolition, framing, roof, siding, windows, exterior_paint, interior_paint,
   flooring, kitchen, bathroom, hvac, plumbing, electrical, drywall, trim_doors,
   appliances, landscaping, permits, dumpster, cleaning, punch_list, contingency, other

   - "Tear-out" / "demo" → demolition
   - "Cabinets" / "countertops" / "backsplash" → kitchen
   - "Tile" / "vanity" / "shower" → bathroom (UNLESS the line is part of a non-bathroom space)
   - "Lights" / "outlets" / "panel" → electrical
   - "AC" / "furnace" / "ductwork" → hvac
   - "Drywall" / "skim coat" → drywall
   - "Trim" / "casing" / "doors" → trim_doors
   - "Tax" / "labor markup" not tied to a category → distribute proportionally; if you can't, put in 'other'
   - "Contingency" / "buffer" / "10% reserve" → contingency
   - Permits / dumpster fees / final cleaning → their own categories

3. NOTES — one short sentence flagging anything unusual (multi-phase project, conditional pricing, items deferred to change order, etc.).

4. CONFIDENCE — your honest 0-1 estimate of extraction accuracy. Lower it when:
   - The total doesn't match the sum of line items
   - You had to bucket >25% of dollar value into 'other'
   - Multiple bottom-line numbers without a clear "FINAL" indicator

5. WARNINGS — array of short strings, one per concern. Examples:
   - "Total mismatch: $58,420 stated vs $57,910 sum of line items"
   - "Tax line ($2,940) distributed proportionally"
   - "Contractor name missing"

OUTPUT STRICT JSON, no markdown, no commentary:
{
  "totalCents": number | null,
  "categoryBreakdown": { "<category>": number, ... },
  "notes": string,
  "confidence": number,
  "warnings": string[]
}`;

/** How much of an estimate the model is sent. */
const MAX_ESTIMATE_CHARS = 12_000;

const VALID_CATEGORIES = new Set<string>(REHAB_LINE_CATEGORIES);

export async function extractBidEstimate(rawText: string, orgId?: number): Promise<ExtractedBid> {
  if (!rawText || rawText.trim().length === 0) {
    throw new BidEstimateUnreadableError("empty", "Empty estimate text");
  }

  const userPrompt = `Contractor estimate text:\n\n${rawText.slice(0, MAX_ESTIMATE_CHARS)}\n\nReturn JSON only.`;

  let response;
  try {
    response = await routeSimpleTask(SYSTEM_PROMPT, userPrompt, { orgId, skipQuota: false });
  } catch (err) {
    logger.error("[CT-3] LLM extraction failed", err);
    throw err;
  }

  // Strip code fences if the model wrapped its output despite instructions.
  let body = response.content.trim();
  if (body.startsWith("```")) {
    body = body.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
  }

  // The model's JSON is untrusted: every field is read as unknown and coerced below.
  let parsed: {
    totalCents?: unknown;
    categoryBreakdown?: unknown;
    warnings?: unknown;
    confidence?: unknown;
    notes?: unknown;
  };
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new BidEstimateUnreadableError("not_json", "LLM returned non-JSON response; estimate could not be parsed");
  }

  // Validate + sanitize.
  const readTotal = Math.round(Number(parsed.totalCents ?? 0));
  if (!Number.isFinite(readTotal) || readTotal < 0) {
    throw new BidEstimateUnreadableError("invalid_total", "Extracted total is not a valid non-negative number");
  }
  // Nothing found, or a $0 the model used to say so: no total, not a $0 bid.
  const totalCents = readTotal === 0 ? null : readTotal;

  const categoryBreakdown: Partial<Record<typeof REHAB_LINE_CATEGORIES[number], number>> = {};
  const rawBreakdown = (parsed.categoryBreakdown ?? {}) as Record<string, unknown>;
  // Amounts the form can't take. They are named, not dropped silently, and not
  // added to "other": an unknown key can be a subtotal, which would count twice.
  const leftOut: string[] = [];
  for (const [k, v] of Object.entries(rawBreakdown)) {
    const cents = Math.round(Number(v));
    const readable = Number.isFinite(cents) && cents >= 0;
    if (VALID_CATEGORIES.has(k) && readable) {
      categoryBreakdown[k as typeof REHAB_LINE_CATEGORIES[number]] = cents;
    } else if (cents !== 0) {
      const amount = Number.isFinite(cents) ? ` (${formatCents(cents)})` : "";
      leftOut.push(`${k.replace(/_/g, " ").slice(0, 60)}${amount}`);
    }
  }

  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.map(String).slice(0, 10) : [];
  // The gap between the total and the categories is not warned on here: the
  // form works it out as the customer edits, and says any gap at all.
  if (leftOut.length > 0) {
    warnings.push(`Not included in the categories below: ${leftOut.slice(0, 10).join(", ")}. Add it to one if it belongs there.`);
  }
  if (rawText.length > MAX_ESTIMATE_CHARS) {
    warnings.push(
      `Long estimate: only the first ${MAX_ESTIMATE_CHARS.toLocaleString("en-US")} of ${rawText.length.toLocaleString("en-US")} characters were read. Check the total and the amounts against the rest.`,
    );
  }

  const confidence = Math.max(0, Math.min(1, Number(parsed.confidence ?? 0.5)));

  return {
    totalCents,
    categoryBreakdown,
    notes: typeof parsed.notes === "string" ? parsed.notes.slice(0, 1000) : undefined,
    confidence,
    warnings,
  };
}
