/**
 * Atlas County Supply Board tools.
 *
 * Reads are Tier 1 inquiry (free): ranking, per-county licence terms,
 * basket quotes, state coverage. Actions are destructive=true, so they
 * run through the executor's confirmation pipeline — the FD5 rail — and
 * even after confirmation they only STAGE an onboard: a county carrying
 * a signature or any spend still waits on its Decisions-inbox card
 * before its licence is recorded (enforced in the board service).
 */

import { z } from "zod";
import { registerTool } from "../tool-registry";
import {
  boardStates,
  countySupplyKey,
  deriveLicenceTerms,
  findCountyRecord,
  findCountyRecordByKey,
  needsFounderCard,
  quoteBasket,
  rankCounties,
  stageOnboard,
} from "../../countySupply/countySupplyBoard";
import { COUNTY_SUPPLY_SCORES } from "../../countySupply/countySupplyScores";

function countyLine(r: (typeof COUNTY_SUPPLY_SCORES)[number]): string {
  const price = r.priceUsd != null ? `$${r.priceUsd.toLocaleString("en-US")}${r.priceKind ? ` (${r.priceKind})` : ""}` : "—";
  const parcels = r.parcels != null ? r.parcels.toLocaleString("en-US") : "?";
  return `| ${r.county}, ${r.state} | T${r.tier} | ${r.score} | ${price} | ${parcels} | ${r.dataForm}${r.vendor ? ` · ${r.vendor}` : ""} |`;
}

registerTool({
  name: "rank_counties",
  description:
    "Rank dossiered counties by usability from the County Supply Board. Filter by state, tier (1 ready → 5 unresolved), or a required use class. Scores are DRAFT pack determinations.",
  category: "inquiry",
  destructive: false,
  tier: 1,
  schema: z.object({
    state: z.string().length(2).optional(),
    tier: z.number().int().min(1).max(5).optional(),
    classCoverage: z.enum(["internal", "display", "redistribution", "resale", "lookup"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  artifactType: "text",
  slashAliases: ["counties", "supply"],
  async handler(args) {
    const page = rankCounties(COUNTY_SUPPLY_SCORES, {
      state: args.state,
      tier: args.tier,
      classCoverage: args.classCoverage,
      limit: args.limit ?? 15,
    });
    const header = "| County | Tier | Score | Price | Parcels | Form |\n|---|---|---|---|---|---|";
    return {
      artifact: {
        type: "text",
        markdown:
          `**County supply — ${page.total} counties match** (tiers: ${Object.entries(page.tierCounts).map(([t, n]) => `T${t} ${n}`).join(" · ")})\n\n${header}\n${page.rows.map(countyLine).join("\n")}` +
          `\n\nDeterminations are DRAFT (attorney review pending).`,
      },
    };
  },
});

registerTool({
  name: "explain_county_terms",
  description:
    "Explain one county's dossier determination: per-class postures, the licence terms an onboard would record, and whether a founder decision card is required.",
  category: "inquiry",
  destructive: false,
  tier: 1,
  schema: z.object({ state: z.string().length(2), county: z.string().min(1) }),
  artifactType: "text",
  slashAliases: ["countyterms"],
  async handler(args) {
    const record = findCountyRecord(args.state, args.county);
    if (!record) {
      return { artifact: { type: "text", markdown: `No scored record for ${args.county}, ${args.state}.` } };
    }
    const terms = deriveLicenceTerms(record);
    const cls = record.classes;
    return {
      artifact: {
        type: "text",
        markdown:
          `**${record.county} County, ${record.state}** — Tier ${record.tier}, score ${record.score}, ${record.determinationGrade} determination (DRAFT).\n\n` +
          `- Internal ${cls.internal} · Display ${cls.display} · Redistribution ${cls.redistribution} · Resale ${cls.resale} · Lookup ${cls.lookup}\n` +
          `- Form: ${record.dataForm}${record.vendor ? ` via ${record.vendor}` : ""} · Friction: ${record.friction}` +
          `${record.priceUsd != null ? ` · Price $${record.priceUsd.toLocaleString("en-US")} (${record.priceKind ?? "kind unstated"})` : ""}` +
          `${record.agreementRequired ? " · Agreement required" : ""}\n` +
          `- Onboard would record: live lookup ${terms.liveLookupAllowed ? "ON" : "off"}, store-copy ${terms.storeCopyAllowed ? "allowed" : "refused"}, attribution ${terms.attributionRequired ? "required" : "not required"}, owner names ${terms.ownerNames}.\n` +
          `- Founder decision card: ${needsFounderCard(record) ? "REQUIRED (signature/spend is founder-reserved)" : "not required ($0, no agreement)"}.\n` +
          `- Scope: ${record.scopeNote}\n- Pack: ${record.sourcePack}`,
      },
    };
  },
});

registerTool({
  name: "compare_basket",
  description:
    "Quote a basket of counties (keys like \"CA:Sacramento\" or state+county pairs): verified total, unpriced count, agreements required, parcels covered.",
  category: "inquiry",
  destructive: false,
  tier: 1,
  schema: z.object({ keys: z.array(z.string()).min(1).max(200) }),
  artifactType: "text",
  slashAliases: ["basket"],
  async handler(args) {
    const quote = quoteBasket(COUNTY_SUPPLY_SCORES, args.keys);
    return {
      artifact: {
        type: "text",
        markdown:
          `**Basket quote — ${args.keys.length} counties**\n\n` +
          `- Verified total: **$${quote.totalUsd.toLocaleString("en-US")}** (per-year at first-year value)\n` +
          `- Unpriced / non-flat: ${quote.unpricedCount} (verify before any commitment)\n` +
          `- Agreements required: ${quote.agreementsRequired}\n` +
          `- Parcels covered: ${quote.parcelsKnown.toLocaleString("en-US")}${quote.parcelsUnknownCount ? ` (+${quote.parcelsUnknownCount} counties with no pack count)` : ""}` +
          (quote.missingKeys.length ? `\n- Not in the corpus: ${quote.missingKeys.join(", ")}` : ""),
      },
    };
  },
});

registerTool({
  name: "coverage_by_state",
  description: "County-supply posture by state: how many counties are ready, unlockable, partial, closed, or unresolved, and the parcels at stake.",
  category: "inquiry",
  destructive: false,
  tier: 1,
  schema: z.object({ state: z.string().length(2).optional() }),
  artifactType: "text",
  slashAliases: ["statecoverage"],
  async handler(args) {
    const states = args.state ? [args.state.toUpperCase()] : boardStates();
    const lines = states.map((st) => {
      const rows = COUNTY_SUPPLY_SCORES.filter((r) => r.state === st);
      const byTier = [1, 2, 3, 4, 5].map((t) => rows.filter((r) => r.tier === t).length);
      const parcels = rows.reduce((s, r) => s + (r.parcels ?? 0), 0);
      return `| ${st} | ${rows.length} | ${byTier[0]} | ${byTier[1]} | ${byTier[2]} | ${byTier[3]} | ${byTier[4]} | ${parcels ? parcels.toLocaleString("en-US") : "—"} |`;
    });
    return {
      artifact: {
        type: "text",
        markdown: `| State | Counties | T1 | T2 | T3 | T4 | T5 | Parcels |\n|---|---|---|---|---|---|---|---|\n${lines.join("\n")}`,
      },
    };
  },
});

registerTool({
  name: "stage_county_onboard",
  description:
    "Stage one county's onboarding from the County Supply Board. Confirmation-gated (FD5 rail). $0/no-agreement counties record their licence and go live; signature/spend counties open a Decisions-inbox card and wait for the founder's ruling there.",
  category: "action",
  destructive: true,
  tier: 2,
  schema: z.object({ state: z.string().length(2), county: z.string().min(1) }),
  artifactType: "text",
  slashAliases: ["onboardcounty"],
  async handler(args, ctx) {
    const outcome = await stageOnboard(args.state, args.county, ctx.founderUserId);
    return {
      artifact: {
        type: "text",
        markdown:
          outcome.onboard.stage === "live"
            ? `${args.county} County, ${args.state} is LIVE — licence recorded on the county's endpoint rows (${outcome.onboard.endpointsUpdated} updated).`
            : `${args.county} County, ${args.state} staged — decision card #${outcome.cardItemId ?? "?"} is open in the Decisions inbox. The licence records once it reads approved.`,
      },
      rollbackRecipe: null,
    };
  },
});

registerTool({
  name: "stage_basket_onboard",
  description:
    "Stage onboarding for a basket of counties (keys like \"CA:Sacramento\"). Confirmation-gated (FD5 rail). Each county follows its own rule: $0/no-agreement goes live; signature/spend opens its own decision card.",
  category: "action",
  destructive: true,
  tier: 2,
  schema: z.object({ keys: z.array(z.string()).min(1).max(100) }),
  artifactType: "text",
  slashAliases: ["onboardbasket"],
  async handler(args, ctx) {
    const results: string[] = [];
    for (const key of args.keys) {
      const record = findCountyRecordByKey(key);
      if (!record) {
        results.push(`${key}: not in the scored corpus`);
        continue;
      }
      const outcome = await stageOnboard(record.state, record.county, ctx.founderUserId);
      results.push(
        `${countySupplyKey(record.state, record.county)}: ${outcome.onboard.stage}${outcome.cardItemId ? ` (card #${outcome.cardItemId})` : ""}`,
      );
    }
    return {
      artifact: { type: "text", markdown: `**Basket onboard staged**\n\n${results.map((r) => `- ${r}`).join("\n")}` },
      rollbackRecipe: null,
    };
  },
});
