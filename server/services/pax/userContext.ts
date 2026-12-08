/**
 * SERVER/SERVICES/PAX/USERCONTEXT.TS
 * ----------------------------------------------------------------------------
 * Phase D1 — per-user Pax context: stored fields, opt-out, delete, and the
 * personalization appendix built from them.
 *
 * ── WHAT THE APPENDIX IS (P-13 slice 1, desk spec `p13-slice1-spec-2026-12.md`)
 *
 * Personalization ONLY: experience calibration, investment-goals framing, and
 * address-as name / geographic focus — each section present only when the
 * user's row holds it. It carries NO vertical voice: voice comes from
 * `server/services/paxPersona.ts` (system A), keyed by the org, and a stored
 * `vertical` never selects, overrides or supplements it (it is kept so the
 * user can see what they picked; it has no prompt effect).
 *
 * Truth table for `buildUserScopedPromptAppendix` (spec §4):
 *   - userId null (system / cron / anonymous)           → ""
 *   - no row                                            → ""
 *   - opted out                                         → ""
 *   - opted in, no personalization field (vertical only) → ""
 *   - opted in, ≥1 of experience / goals / name / geo   → "[USER CONTEXT]" +
 *                                                          only those sections
 *   - DB read fails                                     → "" (logged)
 * There is NO default persona of any vertical, ever. The land_investing
 * default this module used to return put land voice into every other
 * vertical's prompt, and into opted-out users' prompts; it is deleted, not
 * re-pointed. A failure fails toward the base prompt, never toward a default.
 *
 * ── WHERE IT IS USED (P-13 slice 1b) ──────────────────────────────────
 *
 * Both Pax chat paths (processChat, processChatStream in
 * server/ai/executive.ts) take their persona part from ONE function,
 * `server/services/pax/personaContext.ts → composePaxPersonaContext`: the
 * org's voice (paxPersona.ts) followed by this appendix. The context is
 * captured, shown, paused and deleted on Settings → Pax (the personalization
 * card, client/src/components/settings/PaxPersonalizationCard.tsx), where
 * entering it under plain copy is the consent the spec requires (§5.3). The
 * onboarding step that used to capture it (PaxContextStep) was deleted on
 * 2026-06-20. The support agent deliberately does not use it (§3.5).
 *
 * ── PRIVACY POSTURE ─────────────────────────────────────────────────────
 *
 *   - opted_in_personalization defaults TRUE at the DB. The only capture
 *     path is the Settings card, whose copy says what the answers are for
 *     before they are entered — that act, not the default, is the consent.
 *   - setPersonalizationOptOut(userId, true) toggles the flag without
 *     deleting the row — re-enabling restores the prior context.
 *   - deleteUserContext(userId) hard-deletes per immutable §8 (7-day delete).
 *   - Per-user data NEVER appears in another user's prompt: the appendix is
 *     composed FROM and only FROM the calling user's row. The free-text
 *     fields (name, geography) are sanitized before they enter it.
 */

import { eq } from "drizzle-orm";
import { db } from "../../db";
import { paxUserContext } from "@shared/schema/pax-user-context";
import {
  PAX_VERTICALS,
  PAX_EXPERIENCE_LEVELS,
  PAX_INVESTMENT_GOALS,
  isPaxVertical,
  isPaxExperienceLevel,
  isPaxInvestmentGoal,
  type PaxVertical,
  type PaxExperienceLevel,
  type PaxInvestmentGoal,
} from "@shared/schema/pax-verticals";
import {
  buildExperienceLevelTone,
  buildGoalsFraming,
  buildPersonalizationSection,
} from "./verticalSystemPrompt";
import { sanitizePromptInline } from "../../utils/sanitizePrompt";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";

// ── Public types ─────────────────────────────────────────────────────────

export interface UserContext {
  userId: string;
  organizationId: string;
  vertical: PaxVertical | null;
  experienceLevel: PaxExperienceLevel | null;
  investmentGoals: PaxInvestmentGoal[];
  geographicFocus: string | null;
  displayedName: string | null;
  optedInPersonalization: boolean;
}

export interface CaptureContextInput {
  userId: string;
  organizationId: string;
  vertical?: PaxVertical;
  experienceLevel?: PaxExperienceLevel;
  investmentGoals?: PaxInvestmentGoal[];
  geographicFocus?: string;
  displayedName?: string;
}

export interface ContextDistribution {
  totalUsers: number;
  withContext: number;
  optedOut: number;
  byVertical: Record<string, number>;
  byExperience: Record<string, number>;
}

// ── Internal helpers ─────────────────────────────────────────────────────

/** Strict validation at the read boundary — DB rows may predate enum changes. */
function normalizeVertical(v: string | null): PaxVertical | null {
  return v && isPaxVertical(v) ? v : null;
}
function normalizeExperience(e: string | null): PaxExperienceLevel | null {
  return e && isPaxExperienceLevel(e) ? e : null;
}
function normalizeGoals(g: unknown): PaxInvestmentGoal[] {
  if (!Array.isArray(g)) return [];
  return g.filter((x): x is PaxInvestmentGoal => isPaxInvestmentGoal(x));
}

function rowToContext(row: typeof paxUserContext.$inferSelect): UserContext {
  return {
    userId: row.userId,
    organizationId: row.organizationId,
    vertical: normalizeVertical(row.vertical),
    experienceLevel: normalizeExperience(row.experienceLevel),
    investmentGoals: normalizeGoals(row.investmentGoals),
    geographicFocus: row.geographicFocus,
    displayedName: row.displayedName,
    optedInPersonalization: row.optedInPersonalization,
  };
}

// ── Capture (UPSERT) ─────────────────────────────────────────────────────

/**
 * Insert or update the user's Pax context. Idempotent on user_id — calling
 * this twice for the same user UPDATES the existing row (preserving
 * captured_at, refreshing updated_at).
 *
 * NEVER throws — logs and returns null on DB failure. Onboarding should
 * still complete even if context persistence transiently fails.
 */
export async function captureUserContext(
  input: CaptureContextInput,
): Promise<UserContext | null> {
  try {
    // Validate at the boundary — silently drop unknown enum values so a
    // stale client can't corrupt the DB.
    const vertical =
      input.vertical && isPaxVertical(input.vertical) ? input.vertical : null;
    const experienceLevel =
      input.experienceLevel && isPaxExperienceLevel(input.experienceLevel)
        ? input.experienceLevel
        : null;
    const investmentGoals = normalizeGoals(input.investmentGoals);
    const geographicFocus =
      typeof input.geographicFocus === "string" && input.geographicFocus.trim().length > 0
        ? input.geographicFocus.trim().slice(0, 200)
        : null;
    const displayedName =
      typeof input.displayedName === "string" && input.displayedName.trim().length > 0
        ? input.displayedName.trim().slice(0, 80)
        : null;

    const now = clock.now();
    const [row] = await db
      .insert(paxUserContext)
      .values({
        userId: input.userId,
        organizationId: input.organizationId,
        vertical,
        experienceLevel,
        investmentGoals,
        geographicFocus,
        displayedName,
        capturedAt: now,
        updatedAt: now,
        optedInPersonalization: true,
      })
      .onConflictDoUpdate({
        target: paxUserContext.userId,
        set: {
          organizationId: input.organizationId,
          vertical,
          experienceLevel,
          investmentGoals,
          geographicFocus,
          displayedName,
          updatedAt: now,
        },
      })
      .returning();

    if (!row) return null;
    return rowToContext(row);
  } catch (err) {
    logger.error("[paxUserContext] captureUserContext failed", {
      userId: input.userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ── Load ─────────────────────────────────────────────────────────────────

/**
 * Read the user's Pax context. Returns null when no row exists.
 *
 * Fire-and-forget side effect: updates last_used_at so the distribution
 * dashboard's "active personalization" sort stays current. We do NOT
 * await this — a DB write failure here must not break Pax responses.
 */
export async function loadUserContext(userId: string): Promise<UserContext | null> {
  try {
    const [row] = await db
      .select()
      .from(paxUserContext)
      .where(eq(paxUserContext.userId, userId))
      .limit(1);

    if (!row) return null;

    // Fire-and-forget — don't await, don't surface DB write errors.
    void db
      .update(paxUserContext)
      .set({ lastUsedAt: clock.now() })
      .where(eq(paxUserContext.userId, userId))
      .catch((err) => {
        logger.debug("[paxUserContext] last_used_at update failed (non-fatal)", {
          userId,
          err: err instanceof Error ? err.message : String(err),
        });
      });

    return rowToContext(row);
  } catch (err) {
    logger.error("[paxUserContext] loadUserContext failed", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ── Prompt composition ───────────────────────────────────────────────────

/**
 * The personalization appendix for one user's context, or "" when the
 * context holds nothing personal. Pure. Voice-free by construction: it reads
 * experience, goals, name and geography — never `vertical`.
 */
export function buildPersonalizationAppendix(
  ctx: Pick<UserContext, "experienceLevel" | "investmentGoals" | "displayedName" | "geographicFocus">,
): string {
  const sections: string[] = [];
  if (ctx.experienceLevel) {
    sections.push(["## Calibration", buildExperienceLevelTone(ctx.experienceLevel)].join("\n"));
  }
  if (ctx.investmentGoals.length > 0) {
    sections.push(buildGoalsFraming(ctx.investmentGoals));
  }
  const name = ctx.displayedName ? sanitizePromptInline(ctx.displayedName, { source: "pax_user_context.displayed_name" }).trim() : "";
  const geo = ctx.geographicFocus ? sanitizePromptInline(ctx.geographicFocus, { source: "pax_user_context.geographic_focus" }).trim() : "";
  const personalization = buildPersonalizationSection(name || null, geo || null);
  if (personalization) sections.push(personalization);
  if (sections.length === 0) return "";
  return ["[USER CONTEXT]", sections.join("\n\n")].join("\n");
}

/**
 * The per-user Pax system-prompt appendix (truth table in the header).
 * Never throws: any failure returns "" so a chat falls back to its base
 * prompt, never to a default persona.
 */
export async function buildUserScopedPromptAppendix(
  userId: string | null,
): Promise<string> {
  if (!userId) return "";
  try {
    const ctx = await loadUserContext(userId);
    if (!ctx || !ctx.optedInPersonalization) return "";
    return buildPersonalizationAppendix(ctx);
  } catch (err) {
    logger.error("[paxUserContext] buildUserScopedPromptAppendix failed", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return "";
  }
}

// ── Opt-out + delete ─────────────────────────────────────────────────────

/**
 * Opt-out toggle. Sets opted_in_personalization without deleting the row,
 * so re-enabling restores the prior context. Use deleteUserContext for
 * hard-delete (§8).
 */
export async function setPersonalizationOptOut(
  userId: string,
  optOut: boolean,
): Promise<void> {
  try {
    await db
      .update(paxUserContext)
      .set({
        optedInPersonalization: !optOut,
        updatedAt: clock.now(),
      })
      .where(eq(paxUserContext.userId, userId));
  } catch (err) {
    logger.error("[paxUserContext] setPersonalizationOptOut failed", {
      userId,
      optOut,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Hard-delete the user's context row. Distinct from the opt-out toggle —
 * this is the §8 (7-day delete) entrypoint, called when the user requests
 * account / data deletion.
 */
export async function deleteUserContext(userId: string): Promise<void> {
  try {
    await db.delete(paxUserContext).where(eq(paxUserContext.userId, userId));
  } catch (err) {
    logger.error("[paxUserContext] deleteUserContext failed", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    // Surface deletion failures — §8 requires that deletion actually
    // happens, so a silent swallow would be a compliance hole.
    throw err;
  }
}

// ── Distribution (founder dashboard) ─────────────────────────────────────

/**
 * Aggregate counts for the /founder/pax-context dashboard (not built
 * this wave). Returns:
 *   - totalUsers     — every row in pax_user_context
 *   - withContext    — rows where vertical OR experienceLevel is set
 *   - optedOut       — rows where opted_in_personalization is false
 *   - byVertical     — count per known vertical (zero entries omitted)
 *   - byExperience   — count per known experience level
 */
export async function getContextDistribution(): Promise<ContextDistribution> {
  const empty: ContextDistribution = {
    totalUsers: 0,
    withContext: 0,
    optedOut: 0,
    byVertical: {},
    byExperience: {},
  };
  try {
    const rows = await db
      .select({
        vertical: paxUserContext.vertical,
        experienceLevel: paxUserContext.experienceLevel,
        optedInPersonalization: paxUserContext.optedInPersonalization,
      })
      .from(paxUserContext);

    const result: ContextDistribution = {
      totalUsers: rows.length,
      withContext: 0,
      optedOut: 0,
      byVertical: {},
      byExperience: {},
    };
    for (const r of rows) {
      if (!r.optedInPersonalization) result.optedOut += 1;
      if (r.vertical || r.experienceLevel) result.withContext += 1;
      if (r.vertical && isPaxVertical(r.vertical)) {
        result.byVertical[r.vertical] = (result.byVertical[r.vertical] ?? 0) + 1;
      }
      if (r.experienceLevel && isPaxExperienceLevel(r.experienceLevel)) {
        result.byExperience[r.experienceLevel] =
          (result.byExperience[r.experienceLevel] ?? 0) + 1;
      }
    }
    return result;
  } catch (err) {
    logger.error("[paxUserContext] getContextDistribution failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return empty;
  }
}

// Re-export the enum surfaces so callers can `import { PAX_VERTICALS,
// ... } from "./userContext"` without taking a direct dep on the schema
// file — keeps the import graph tight.
export {
  PAX_VERTICALS,
  PAX_EXPERIENCE_LEVELS,
  PAX_INVESTMENT_GOALS,
  type PaxVertical,
  type PaxExperienceLevel,
  type PaxInvestmentGoal,
};

