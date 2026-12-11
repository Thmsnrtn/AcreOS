/**
 * Generates client/src/lib/persona-vocabulary-data.json — the
 * served-data form of the persona vocabulary registry (the BD-6 /
 * #524 pattern, applied to the vocabulary table for the founder-bundle
 * diet, 2026-12-10).
 *
 * The TypeScript module (client/src/lib/personaVocabulary.ts) stays
 * the source of truth: the tests import it synchronously, exactly as
 * before. The JSON carries the module's DATA verbatim — the vocabulary
 * table, the business-type overrides, and the deal-stage base labels.
 * The Vite plugin (acreos-persona-vocabulary in vite.config.ts) inlines
 * this JSON into both SPA shells as window.__PERSONA_VOCABULARY__
 * before the bundle executes, and the client runtime module
 * (client/src/lib/personaVocabulary-runtime.ts) reads it synchronously
 * — so the table's bytes leave the bundle gate's JS total without any
 * consumer becoming asynchronous.
 * tests/unit/personaVocabularyServedAsData.test.ts pins this JSON
 * deep-equal to the module's data, so a stale regeneration fails CI.
 *
 * Run: npx tsx scripts/persona-vocabulary-asset.mts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  _PERSONA_VOCABULARY,
  _PERSONA_BUSINESS_TYPE_OVERRIDES,
  _PERSONA_DEAL_STAGE_BASE_LABEL,
} from "../client/src/lib/personaVocabulary";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outPath = path.join(rootDir, "client/src/lib/persona-vocabulary-data.json");

const data = {
  vocabulary: _PERSONA_VOCABULARY,
  businessTypeOverrides: _PERSONA_BUSINESS_TYPE_OVERRIDES,
  dealStageBaseLabel: _PERSONA_DEAL_STAGE_BASE_LABEL,
};

writeFileSync(outPath, JSON.stringify(data, null, 2) + "\n");
console.log(`wrote ${outPath} (${JSON.stringify(data).length} bytes minified)`);
