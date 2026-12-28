/**
 * Founder settings seeder — registers every known key with sensible defaults.
 *
 * Called on server boot (see server/index.ts). Idempotent; safe to re-run
 * every restart. The defaults below mirror the current hardcoded values
 * across the platform so the first deploy is a no-op — services start
 * reading via `getSetting(key, fallback)` and get the same number they
 * always got. Subsequent founder edits via `setSetting()` shift the
 * effective value with no restart needed.
 *
 * Adding a new setting: drop an entry in SETTINGS_CATALOG below and
 * `getSetting()` the value where you need it. The `/founder/studio` UI
 * renders new keys automatically (Phase C — generic dial-rendering engine
 * over this catalog).
 */

import { seedSetting, type SeedSettingArgs } from "./settings";
import { DECISION_DEFAULT_POLICIES_KEY } from "@shared/decisions/defaultApply";
import {
  FOUNDER_AWAY_AFTER_DAYS_DEFAULT,
  FOUNDER_AWAY_AFTER_DAYS_KEY,
  FOUNDER_AWAY_AFTER_DAYS_MAX,
  FOUNDER_AWAY_AFTER_DAYS_MIN,
} from "@shared/decisions/awayPosture";
import { DEFAULT_SHARES, type BudgetCategory } from "./intelligence/budget";
import { logger } from "../utils/logger";

export const SETTINGS_CATALOG: SeedSettingArgs[] = [
  // ─── Autonomy ──────────────────────────────────────────────────────────
  {
    key: "trust.tier_breakpoints",
    category: "autonomy",
    description:
      "Trust score breakpoints between tiers (observer / assistant / operator / director). Lower numbers mean agents reach higher autonomy faster.",
    defaultValue: { observer: 0, assistant: 60, operator: 75, director: 90 },
    validRange: { type: "object" },
  },
  {
    key: "trust.promotion_accuracy_gate",
    category: "autonomy",
    description: "Required accuracy rate (0-1) before an agent can advance one trust tier.",
    defaultValue: 0.9,
    validRange: { type: "number", min: 0, max: 1 },
  },
  {
    key: "trust.promotion_success_gate",
    category: "autonomy",
    description: "Required action success rate (0-1) before an agent can advance one trust tier.",
    defaultValue: 0.8,
    validRange: { type: "number", min: 0, max: 1 },
  },
  {
    key: "autonomy.proposal_auto_execute_confidence",
    category: "autonomy",
    description:
      "Minimum confidence score (0-1) at which a proposal is auto-executed instead of escalated to the founder inbox (when trust also permits).",
    defaultValue: 0.75,
    validRange: { type: "number", min: 0, max: 1 },
  },
  {
    key: "autonomy.default_gate",
    category: "autonomy",
    description:
      "Default autonomy gate when no agent / skill / category override exists. 'auto' = engine runs itself; 'review' = founder approves before execution; 'off' = action blocked entirely.",
    defaultValue: "auto",
    validRange: { type: "enum", oneOf: ["auto", "review", "off"] },
  },

  // ─── Cost ──────────────────────────────────────────────────────────────
  {
    key: "cost.per_org_daily_cap_cents",
    category: "cost",
    description:
      "Default daily AI spend cap per organization in cents. Per-org overrides live in aiCostCeilingOverrides; this is the floor when no override is set.",
    defaultValue: 50000,
    validRange: { type: "number", min: 0 },
  },
  {
    key: "cost.per_agent_daily_cap_cents",
    category: "cost",
    description:
      "Default daily spend cap per agent in cents. Lets the founder throttle one agent without affecting others.",
    defaultValue: 10000,
    validRange: { type: "number", min: 0 },
  },

  // ─── Lifecycle ─────────────────────────────────────────────────────────
  {
    key: "lifecycle.onboarding_step_days",
    category: "lifecycle",
    description:
      "Days from signup at which each onboarding stage fires (day0_welcome, day1_goals_prompt, day3_starter_leads, day7_checkin, day14_feature_review, day30_activation_verdict).",
    defaultValue: { day0: 0, day1: 1, day3: 3, day7: 7, day14: 14, day30: 30 },
    validRange: { type: "object" },
  },
  {
    key: "lifecycle.activation_verdict_rule",
    category: "lifecycle",
    description:
      "Logic deciding whether a 30-day-old org counts as 'activated'. Default: dealCount >= 1 OR leadCount >= 5. Stored as JSON so the studio can render the editor.",
    defaultValue: { type: "any", clauses: [{ field: "dealCount", op: ">=", value: 1 }, { field: "leadCount", op: ">=", value: 5 }] },
    validRange: { type: "object" },
  },

  // ─── Safety / Compliance ───────────────────────────────────────────────
  {
    key: "safety.quiet_hours_utc",
    category: "safety",
    description:
      "Hours of day (UTC) during which non-critical agent actions are deferred. Format: { start: number, end: number } using 24h ints. null = always-on.",
    defaultValue: null,
    validRange: { type: "object" },
  },
  {
    key: "safety.max_action_retries",
    category: "safety",
    description: "Maximum retries before an agent action is marked terminal-failed.",
    defaultValue: 3,
    validRange: { type: "number", min: 0, max: 10 },
  },

  // ─── Churn / Customer ──────────────────────────────────────────────────
  {
    key: "churn.risk_band_thresholds",
    category: "lifecycle",
    description:
      "Score thresholds (0-100) for risk bands. Default: green<40, yellow<60, red<80, critical=80+.",
    defaultValue: { green: 0, yellow: 40, red: 60, critical: 80 },
    validRange: { type: "object" },
  },
  {
    key: "churn.intervention_rules",
    category: "lifecycle",
    description:
      "When and how to auto-intervene by risk band. List of { band, action, templateId, delayHours } objects. Empty list = manual interventions only.",
    defaultValue: [],
    validRange: { type: "array" },
  },

  // ─── Voice ─────────────────────────────────────────────────────────────
  {
    key: "voice.persona_vocabulary_overrides",
    category: "voice",
    description:
      "Per-key overrides for the persona vocabulary (e.g. customers see 'parcel' instead of 'property'). Key = dotted vocab key, value = string override.",
    defaultValue: {},
    validRange: { type: "object" },
  },

  // ─── Founder UX ────────────────────────────────────────────────────────
  {
    key: "founder.now_attention_cap",
    category: "safety",
    description:
      "Maximum number of items to surface on /founder (Now) at once. Soft cap — items beyond this fall into /founder/inspector/decision.",
    defaultValue: 5,
    validRange: { type: "number", min: 1, max: 20 },
  },
  {
    // Decisions with defaults (server/services/decisionDefaults.ts). {} = every
    // class OFF. Edited from the Decisions door, which refuses to switch on an
    // ineligible class; the hourly job re-derives eligibility on every pass and
    // ignores this object for hard stops, so a raw edit here cannot make one apply.
    key: DECISION_DEFAULT_POLICIES_KEY,
    category: "autonomy",
    description:
      "Per decision class: apply the system's recommendation automatically after N days if the founder hasn't acted. Empty = off for every class. Hard stops (pricing, legal signing, spend over $500, customer-data deletion) can never apply by default.",
    defaultValue: {},
    validRange: { type: "object" },
  },
  {
    key: FOUNDER_AWAY_AFTER_DAYS_KEY,
    category: "safety",
    description:
      "Days without founder activity after which the system holds consequential autonomous actions (defaults, the autonomous decision executor) for the founder. Customers keep being served normally.",
    defaultValue: FOUNDER_AWAY_AFTER_DAYS_DEFAULT,
    validRange: { type: "number", min: FOUNDER_AWAY_AFTER_DAYS_MIN, max: FOUNDER_AWAY_AFTER_DAYS_MAX },
  },

  // ─── Pillar 1 + 4 — Financial substrate (Round 1) ─────────────────────
  {
    key: "allocation.policy",
    category: "cost",
    description:
      "Revenue allocation policy. Splits every paid invoice into the five buckets (tax / refund / profit / draw / opex). Fractions sum to 1.0.",
    defaultValue: {
      tax_reserve: 0.25,
      refund_reserve: 0.10,
      profit_reserve: 0.05,
      owner_draw: 0.05,
      opex_available: 0.55,
    },
    validRange: { type: "object" },
  },

  // ─── Credit weights — 1 credit ≈ 1¢ of cost-to-us ─────────────────────
  ...["sms_outbound", "email_outbound", "postcard_eddm", "postcard_postgrid", "postcard_lob", "letter_presort", "letter_lob", "skip_trace", "ai_turn_avg"].map((action): SeedSettingArgs => ({
    key: `credits.weight.${action}`,
    category: "cost" as const,
    description: `Credit weight for ${action} action (1 credit ≈ 1¢ of platform cost). Tunable in /founder/studio/credits.`,
    defaultValue: 0,  // 0 = use the canonical constant from shared/billing/credit-weights.ts
    validRange: { type: "number", min: 0, max: 10000 },
  })),

  // ─── House mail provider cost — founder decision 2026-10-17 B ────────
  // RangeMeridian's Lob cost per house piece (cents). The house charge is checked
  // against it (shared/billing/house-mail-pricing.ts) and raised to the
  // self-funding minimum when it does not cover it.
  ...["postcard_4x6", "postcard_6x9", "postcard_6x11", "letter_bw", "letter_color"].map((key): SeedSettingArgs => ({
    key: `mail.house.cost_cents.${key}`,
    category: "cost" as const,
    description: `RangeMeridian's Lob cost for one house-mail ${key} piece, in cents. The credit charge is raised automatically if it stops covering this cost.`,
    defaultValue: 0, // 0 = use the compiled table in shared/billing/house-mail-pricing.ts
    validRange: { type: "number", min: 0, max: 10000 },
  })),

  // Founder decisions 2026-10-18: the extra-page costs default to Lob's list
  // price (0 = that default); the address-check cost is UNSET until the
  // founder sets it (no published price), and while unset lead-address checks
  // run only on the org's own Lob key. Each is priced through the same
  // self-funding rule and pre-paid from purchased credits.
  {
    key: "mail.house.cost_cents.letter_extra_page",
    category: "cost" as const,
    description: "RangeMeridian's Lob cost for each B&W page of a house-mail letter beyond the first, in cents. 0 = use Lob's list price (shared/billing/house-mail-pricing.ts).",
    defaultValue: 0,
    validRange: { type: "number", min: 0, max: 10000 },
  },
  {
    key: "mail.house.cost_cents.letter_extra_page_color",
    category: "cost" as const,
    description: "RangeMeridian's Lob cost for each colour page of a house-mail letter beyond the first, in cents. 0 = use Lob's list price (shared/billing/house-mail-pricing.ts).",
    defaultValue: 0,
    validRange: { type: "number", min: 0, max: 10000 },
  },
  {
    key: "mail.house.max_letter_pages",
    category: "cost" as const,
    description: "The most pages a house-mail letter may have (founder decision 2026-10-18). Longer letters go out only on the org's own Lob key.",
    defaultValue: 6,
    validRange: { type: "number", min: 1, max: 60 },
  },
  {
    key: "mail.house.cost_cents.address_check",
    category: "cost" as const,
    description: "RangeMeridian's Lob cost for one lead-address check on RangeMeridian's account, in cents. 0 = unset: lead-address checks run only on the org's own Lob key.",
    defaultValue: 0,
    validRange: { type: "number", min: 0, max: 10000 },
  },

  // ─── Revenue-trigger ladder ───────────────────────────────────────────
  {
    key: "revenue.triggers",
    category: "cost",
    description:
      "Revenue-trigger ladder. List of MRR thresholds and the scale-up actions they unlock (Sentry, Fly machines, USPS permit, Telnyx, aggregation queue). Editable in /founder/studio/triggers.",
    defaultValue: [
      { threshold: 50_00, action: "sentry_starter", autoApprove: false },
      { threshold: 200_00, action: "fly_app_shared_cpu_2x", autoApprove: false },
      { threshold: 500_00, action: "fly_app_redundancy", autoApprove: false },
      { threshold: 1000_00, action: "usps_mail_permit", autoApprove: false },
      { threshold: 1000_00, action: "elevenlabs_pro", autoApprove: false },
      { threshold: 2000_00, action: "postgres_paid_tier", autoApprove: false },
      { threshold: 3000_00, action: "telnyx_a2p_10dlc", autoApprove: false },
      { threshold: 5000_00, action: "mail_aggregation_queue", autoApprove: false },
      { threshold: 10000_00, action: "fly_performance_2x", autoApprove: false },
    ],
    validRange: { type: "object" },
  },

  // ─── Provider routing rules (Pillars 2, 5, 6, 7) ──────────────────────
  // Shapes below MUST match the studio routing zod schemas
  // (server/routes-founder-studio-dials.ts: mail/comms/data/aiRoutingSchema).
  // The GET handler validates stored values against those schemas and falls back
  // to code defaults on mismatch, but seeding the correct shape here avoids
  // seeding data that would just be discarded on read.
  {
    key: "routing.mail",
    category: "cost",
    description: "Mail provider routing rules: priority order, EDDM state rules, hold-and-batch hours, co-marketing toggle.",
    defaultValue: { providerPriority: ["eddm", "presort", "postgrid", "lob", "lettrlabs"], eddmStates: ["TX", "FL", "AZ", "NM", "OK", "CO"], holdAndBatchHours: 0.5, coMarketingEnabled: false },
    validRange: { type: "object" },
  },
  {
    key: "routing.comms",
    category: "cost",
    description: "SMS/voice routing: Telnyx vs Twilio priority, carrier overrides, tracking-pool size, BYOK precedence.",
    defaultValue: { smsPriority: ["telnyx", "twilio"], carrierOverrides: "", trackingPoolSize: 50, byokWins: true },
    validRange: { type: "object" },
  },
  {
    key: "routing.data",
    category: "cost",
    description: "Data-cache TTL (days) per entity-type + free-source-first toggle + provider fallback order.",
    defaultValue: {
      cacheTtlDays: { skip_trace: 90, parcel_ownership: 30, parcel_polygon: 365, avm: 30, flood_zone: 365, liens: 30 },
      freeSourceFirst: true,
      fallbackOrder: ["regrid", "estated", "datatree"],
    },
    validRange: { type: "object" },
  },
  {
    key: "routing.ai",
    category: "cost",
    description: "Per-task model floor (highest model allowed), cache TTL (hours) per complexity, prompt-cache enforcement.",
    defaultValue: {
      modelFloor: { classification: "claude-haiku-4-5", synthesis: "claude-sonnet-4-6", agent_tool: "claude-sonnet-4-6", other: "claude-sonnet-4-6" },
      cacheTtlHoursByComplexity: { trivial: 24, simple: 12, moderate: 4, complex: 1 },
      enforcePromptCache: true,
    },
    validRange: { type: "object" },
  },

  // ─── BYOK minimum tier per channel ────────────────────────────────────
  ...["twilio", "telnyx", "sendgrid", "ses", "lob", "postgrid", "openrouter", "anthropic", "openai", "batch_skiptracing", "mapbox", "s3"].map((channel): SeedSettingArgs => ({
    key: `byok.minTier.${channel}`,
    category: "cost" as const,
    description: `Minimum tier that can BYOK for ${channel}. Defaults to "pro".`,
    defaultValue: "pro",
    validRange: { type: "string", oneOf: ["free", "starter", "pro", "scale", "enterprise", "founder_only"] },
  })),

  // ─── Infrastructure overrides (Pillar 8 — manual escape hatches) ──────
  {
    key: "infra.override.fly.size",
    category: "cost",
    description: "Manual Fly VM size override. When null, the revenue-trigger ladder manages this.",
    defaultValue: null,
    validRange: { type: "string", oneOf: ["shared-cpu-1x", "shared-cpu-2x", "shared-cpu-4x", "shared-cpu-8x", "performance-1x", "performance-2x", "performance-4x"] },
  },
  {
    key: "infra.override.fly.minMachines",
    category: "cost",
    description: "Manual Fly min_machines_running override. When null, the revenue-trigger ladder manages this.",
    defaultValue: null,
    validRange: { type: "number", min: 0, max: 10 },
  },
  {
    key: "infra.override.fly.autoStop",
    category: "cost",
    description: "Manual Fly auto_stop_machines override. When null, the revenue-trigger ladder manages this.",
    defaultValue: null,
    validRange: { type: "string", oneOf: ["off", "stop", "suspend"] },
  },
  {
    key: "infra.override.sentry.sampleRate",
    category: "cost",
    description: "Manual Sentry traces sample rate (0–1) override. When null, env var SENTRY_TRACES_SAMPLE_RATE wins (default 0.05).",
    defaultValue: null,
    validRange: { type: "number", min: 0, max: 1 },
  },
  {
    key: "infra.override.stripe.achEnabled",
    category: "cost",
    description: "Manual override for Stripe ACH-on-yearly behavior. When null, the routes-billing.ts auto-detect (yearly interval) wins.",
    defaultValue: null,
    validRange: { type: "boolean" },
  },
  {
    key: "infra.override.readReplica.categories",
    category: "cost",
    description: "List of query categories routed to the Postgres read replica. Empty array means no replica adoption.",
    defaultValue: [],
    validRange: { type: "object" },
  },

  // ─── Mail aggregation thresholds (Pillar 2 batch queue) ───────────────
  {
    key: "mail.providers.enabled",
    category: "cost",
    description: "List of mail providers the router is allowed to use. Add 'postgrid' after POSTGRID_API_KEY is set.",
    defaultValue: ["lob"],
    validRange: { type: "object" },
  },

  // ─── Comms providers (P12-1b) ─────────────────────────────────────────
  // Read by server/services/comms/router.ts through founderSettings until
  // P12-1b; that reader returned null when no founder_settings row existed
  // and the caller fell back to ["twilio"] — so ["twilio"] is the typed
  // default that preserves the effective behaviour.
  {
    key: "comms.providers.enabled",
    category: "cost",
    description: "List of comms (SMS/voice) providers the router is allowed to use.",
    defaultValue: ["twilio"],
    validRange: { type: "object" },
  },

  // ─── Tracking-number pool auto-release (Pillar 5) ─────────────────────
  {
    key: "comms.pool.auto_release_days",
    category: "cost",
    description: "Number of idle days before a tracking number is auto-released back to the pool.",
    defaultValue: 60,
    validRange: { type: "number", min: 1, max: 365 },
  },

  // ─── Archival horizon (Pillar 9.2) ────────────────────────────────────
  {
    key: "archival.enabled",
    category: "safety",
    description: "Master toggle for the daily archival sweep. Off by default — only flip on once R2 storage is configured.",
    defaultValue: false,
    validRange: { type: "boolean" },
  },
  {
    key: "archival.horizon_days",
    category: "safety",
    description: "Activity older than this many days is archived to cold storage on the daily sweep.",
    defaultValue: 90,
    validRange: { type: "number", min: 30, max: 730 },
  },

  // ─── KNOBS catalog port (P12-1a) ───────────────────────────────────────
  // The 10 founderSettings KNOBS keys that did NOT already overlap this
  // catalog, seeded as global-scope entries with typed defaults (numbers
  // as numbers, booleans as booleans) and validRange from the KNOBS
  // min/max. Descriptions are the KNOBS descriptions verbatim.
  // The 2 archival KNOBS are NOT re-seeded here — they already live above
  // (note: this catalog's archival.horizon_days range is 30–730 vs the
  // KNOBS 7–3650; reconciling that contradiction is a P12-1b decision).
  // Reader switch landed in P12-1b: service readers now resolve these
  // keys through settings.ts (via its string adapter where the caller
  // expects the founderSettings string contract); these rows are the
  // registry copies the parity test (tests/unit/settingsKnobParity.test.ts) pins.
  // The 2 KNOBS with envFallback get the registry's opt-in env fallback.
  {
    key: "FINANCIAL_HARD_CAP_CENTS",
    category: "safety",
    description:
      "Hard cap on autonomous spend. Any spend request above this is blocked outright, with no consensus flow. In cents — $25,000 by default.",
    defaultValue: 2500000,
    validRange: { type: "number", min: 100000, max: 100000000 },
    envFallback: "FINANCIAL_HARD_CAP_CENTS",
  },
  {
    key: "FINANCIAL_APPROVAL_TTL_HOURS",
    category: "safety",
    description:
      "How long a pending financial approval stays valid before the TTL sweeper retires it. 72h is the safe default — long enough for a weekend, short enough that stale approvals can't linger indefinitely.",
    defaultValue: 72,
    validRange: { type: "number", min: 1, max: 720 },
    envFallback: "FINANCIAL_APPROVAL_TTL_HOURS",
  },
  {
    key: "AUTO_EXECUTE_THRESHOLD",
    category: "learning",
    description:
      "Confidence threshold above which the executor auto-acts on a decision. Below this, the item is deferred for founder review. Raise it if the calibration report shows overconfidence.",
    defaultValue: 75,
    validRange: { type: "number", min: 50, max: 99 },
  },
  {
    key: "MAX_FINANCIAL_IMPACT_CENTS",
    category: "safety",
    description:
      "Per-decision autonomous financial impact cap. Any decision with estimatedImpactCents above this is hard-stopped for founder review regardless of confidence. Defense-in-depth layer above the hard cap.",
    defaultValue: 1000000,
    validRange: { type: "number", min: 10000, max: 25000000 },
  },
  {
    key: "OUTREACH_STOPLOSS_MONTHLY_CENTS",
    category: "safety",
    description:
      "Monthly mail+data outreach spend line (founder ruling #5, 2026-07-28 — $500/month to start). When month-to-date mail+data spend crosses this line, outreach pauses until you tap ‘I’ve looked — resume’ in Costs. Resets monthly. In cents.",
    defaultValue: 50000,
    validRange: { type: "number", min: 1000, max: 10000000 },
  },
  {
    key: "OUTCOME_GRADE_WINDOW_DAYS",
    category: "learning",
    description:
      "How far back the autonomy-health meter looks when computing the rolling average outcome score.",
    defaultValue: 14,
    validRange: { type: "number", min: 3, max: 90 },
  },
  {
    key: "ACTION_PREVIEW_WINDOW_SECONDS",
    category: "safety",
    description:
      "Pause before each auto-approved action commits, giving you a chance to cancel from /founder/preview. Set to 0 for audit-only (no delay). Raise to 30+ to supervise in real-time.",
    defaultValue: 0,
    validRange: { type: "number", min: 0, max: 300 },
  },
  {
    key: "atlas.kill_switch",
    category: "safety",
    description:
      "Panic button for Atlas. When ON, every destructive Atlas tool refuses immediately; inquiry tools still work. Use during incidents where Atlas is misbehaving.",
    defaultValue: false,
    validRange: { type: "boolean" },
  },
  {
    key: "atlas.bridge_enabled",
    category: "general",
    description:
      "Enables the Bridge dashboard at /founder/bridge — a fused chat-first + modular-telemetry surface. Default OFF. Flip ON to dogfood the redesign before it replaces /founder.",
    defaultValue: false,
    validRange: { type: "boolean" },
  },
  {
    key: "ai.daily_budget_cents",
    category: "safety",
    description:
      "Total daily AI spend cap across the whole platform, in cents. When today's spend hits this, autonomous jobs refuse further LLM calls until UTC midnight. The cap is sliced into per-category budgets (executor, briefing, founder_brief, etc.) — see ai.budget.* knobs.",
    defaultValue: 1000,
    validRange: { type: "number", min: 100, max: 1000000 },
  },

  // ─── AI budget category shares (P12-1b) ───────────────────────────────
  // The `ai.budget.${category}_share_pct` family read by
  // server/services/intelligence/budget.ts. Until P12-1b these were read
  // through founderSettings' generic string-KV path (no KNOBS entry, so
  // an unset key resolved to the caller's DEFAULT_SHARES fallback). The
  // category set is the closed BudgetCategory union, so the family seeds
  // cleanly with the templated-family pattern (credits.weight.* etc.),
  // with typed defaults taken from DEFAULT_SHARES itself — no second
  // copy of the numbers to drift.
  ...(Object.keys(DEFAULT_SHARES) as BudgetCategory[]).map((category): SeedSettingArgs => ({
    key: `ai.budget.${category}_share_pct`,
    category: "cost" as const,
    description: `Share of the total daily AI budget cap allocated to the ${category} category, in percent.`,
    defaultValue: DEFAULT_SHARES[category],
    validRange: { type: "number", min: 0, max: 100 },
  })),
];

export async function seedAllSettings(): Promise<void> {
  for (const entry of SETTINGS_CATALOG) {
    try {
      await seedSetting(entry);
    } catch (err) {
      logger.warn(
        `[settings:seed] failed for key='${entry.key}': ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  logger.info(`[settings:seed] catalog of ${SETTINGS_CATALOG.length} keys seeded`);
}
