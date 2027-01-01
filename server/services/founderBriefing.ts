/**
 * founderBriefing.ts
 *
 * Sends the founder a daily briefing email at 7am:
 *  - A short narrative (AI-written when a model is available, deterministic
 *    otherwise) over real numbers only
 *  - OUTCOMES for the last 7 days — new paying customers, customers lost, the
 *    MRR change, deals customers closed, note payments they received
 *  - FOUNDER LOAD for the last 7 days — how many times the business needed the
 *    founder, per paying customer, and the biggest causes
 *  - SYSTEM HEALTH, labelled as activity (background tasks, job status, alerts)
 *
 * The outcomes and founder-load paragraphs are the SAME sentences the Letter
 * (/founder) renders: both call computeFounderWeek() and founderWeekLines()
 * (shared/outcomes/founderWeek.ts), so the email and the Letter cannot drift.
 *
 * Prevents duplicate sends via system_meta table key 'founder_briefing_last_sent'.
 */

import { db } from "../db";
import {
  organizations,
  systemActivity,
  systemAlerts,
  systemMeta,
} from "@shared/schema";
import { sql, count, gte, eq } from "drizzle-orm";
import { sendRegisteredEmail } from "./emailRegistry";
import { jobSupervisor } from "./jobSupervisor";
import { logActivity } from "./systemActivityLogger";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
import { computeFounderWeek } from "./founder/founderWeek";
import { founderWeekLines, type FounderWeekReport } from "@shared/outcomes/founderWeek";
import { readNightlySelfTest } from "./founder/nightlySelfTest";
import { nightlySelfTestLines, type NightlySelfTestReading } from "@shared/evidence/nightlySelfTest";
import { awayStatus, heldForFounder } from "./founderAway";
import { heldForYouLines, type AwayStatus, type HeldForFounder } from "@shared/decisions/awayPosture";
import { datedTablesParagraph } from "./audit/detectors/datedTablesDetector";
const FOUNDER_EMAILS: string[] = [
  ...(process.env.FOUNDER_EMAIL ? [process.env.FOUNDER_EMAIL.trim()] : []),
  ...(process.env.FOUNDER_EMAILS
    ? process.env.FOUNDER_EMAILS.split(",").map((e) => e.trim()).filter(Boolean)
    : []),
].filter((v, i, arr) => arr.indexOf(v) === i); // dedupe

async function alreadySentToday(): Promise<boolean> {
  const [row] = await db
    .select({ value: systemMeta.value })
    .from(systemMeta)
    .where(eq(systemMeta.key, "founder_briefing_last_sent"))
    .limit(1);

  if (!row?.value) return false;
  const lastSent = new Date(row.value);
  const now = clock.now();
  return (
    lastSent.getFullYear() === now.getFullYear() &&
    lastSent.getMonth() === now.getMonth() &&
    lastSent.getDate() === now.getDate()
  );
}

async function markSentToday(): Promise<void> {
  const now = clock.now().toISOString();
  await db
    .insert(systemMeta)
    .values({ key: "founder_briefing_last_sent", value: now })
    .onConflictDoUpdate({ target: systemMeta.key, set: { value: now, updatedAt: clock.now() } });
}

/**
 * The last-24h counters the email still reports. Only two are outcomes-ish
 * funnel facts (signups, at-risk); the background-task count is ACTIVITY and
 * is rendered only in the clearly-labelled system-health paragraph, never as
 * an accomplishment. (Before 2026-12-18 this also counted "New Paid" as orgs
 * CREATED in 24h on a non-free tier — a trial or a comp read as a paying
 * customer. New paying customers now come from computeFounderWeek(), the same
 * canonical projection the Letter renders.)
 */
async function gatherStats(since: Date): Promise<DailyStats> {
  const [newOrgs, atRisk, unresolvedAlerts, actionsCount] =
    await Promise.all([
      // New signups (accounts created) in last 24h
      db
        .select({ n: count() })
        .from(organizations)
        .where(gte(organizations.createdAt, since))
        .then(([r]) => Number(r?.n ?? 0)),
      // At-risk orgs (churn score > 80)
      db
        .select({ n: count() })
        .from(organizations)
        .where(sql`${organizations.churnRiskScore} > 80`)
        .then(([r]) => Number(r?.n ?? 0)),
      // Unresolved alerts
      db
        .select({ n: count() })
        .from(systemAlerts)
        .where(sql`${systemAlerts.resolvedAt} IS NULL`)
        .then(([r]) => Number(r?.n ?? 0)),
      // Background tasks logged in last 24h — ACTIVITY, not an outcome.
      db
        .select({ n: count() })
        .from(systemActivity)
        .where(gte(systemActivity.createdAt, since))
        .then(([r]) => Number(r?.n ?? 0)),
    ]);

  return { newSignups: newOrgs, atRisk, unresolvedAlerts, backgroundTasksLogged: actionsCount };
}

interface DailyStats {
  newSignups: number;
  atRisk: number;
  unresolvedAlerts: number;
  /** Activity, not an outcome — system-health section only. */
  backgroundTasksLogged: number;
}

type JobHealth = ReturnType<typeof jobSupervisor.getSummary>;

/** "Outcomes, last 7 days: …" — the SAME sentences the Letter renders. */
function outcomesParagraph(week: FounderWeekReport | null): string {
  if (!week) return "Outcomes, last 7 days: not measured — the outcome reads failed this morning.";
  return `Outcomes, last 7 days: ${founderWeekLines(week).outcomes.join(" ")}`;
}

/** "Founder load, last 7 days: …" — the SAME sentences the Letter renders. */
function founderLoadParagraph(week: FounderWeekReport | null): string {
  if (!week) return "Founder load, last 7 days: not measured — the reads failed this morning.";
  const lines = founderWeekLines(week);
  const causes = lines.causes.length > 0 ? [`Biggest causes: ${lines.causes.join("; ")}.`] : [];
  return `Founder load, last 7 days: ${[...lines.load, ...causes].join(" ")}`;
}

/** "Nightly self-test …" — the SAME sentences the Letter renders (LetterSelfTest). */
function selfTestParagraph(reading: NightlySelfTestReading): string {
  const lines = nightlySelfTestLines(reading);
  return [lines.headline, ...lines.rows].join(" ");
}

/** "N decisions are held for you …" — the SAME sentences the Letter renders (LetterHeldForYou). */
function heldParagraph(reading: { away: AwayStatus; held: HeldForFounder }): string {
  const lines = heldForYouLines(reading.away, reading.held);
  return [lines.headline, ...lines.rows].join(" ");
}

/**
 * The away posture + held queue for the email. The email is not a founder
 * request, so unlike any founder surface it CAN see the founder away — and
 * then it lists what was held since the founder's last activity.
 */
async function readHeldForBriefing(): Promise<{ away: AwayStatus; held: HeldForFounder }> {
  const away = await awayStatus();
  const held = await heldForFounder(away.away ? away.lastActivityAt : null);
  return { away, held };
}

/** Activity and machinery, labelled as such — never presented as results. */
function systemHealthParagraph(stats: DailyStats, jobHealth: JobHealth): string {
  return (
    `System health (activity, not outcomes): ${stats.backgroundTasksLogged} background task(s) logged in the last 24 hours; ` +
    `jobs ${jobHealth.healthy} healthy, ${jobHealth.degraded} degraded, ${jobHealth.failed} failed, ${jobHealth.unknown} not yet reported; ` +
    `${stats.unresolvedAlerts} unresolved alert(s).`
  );
}

/** Deterministic narrative used when no model is available or the call fails. States only what was read. */
function deterministicNarrative(stats: DailyStats): string[] {
  return [
    `In the last 24 hours: ${stats.newSignups} new signup(s) (accounts created, not paying customers).`,
    stats.atRisk > 0
      ? `${stats.atRisk} organization(s) have an elevated churn-risk score.`
      : `No organization currently has an elevated churn-risk score.`,
  ];
}

async function writeNarrativeWithAI(
  stats: DailyStats,
  week: FounderWeekReport | null,
  selfTest: NightlySelfTestReading,
  heldLine: string,
): Promise<string[]> {
  const openai = getOpenAIClient();
  if (!openai) return deterministicNarrative(stats);

  const lines = week ? founderWeekLines(week) : null;
  const prompt = [
    `You are the RangeMeridian autonomous operating system delivering a daily briefing to the founder.`,
    `Be specific with numbers and use ONLY the numbers given below. Never invent a number, an action or a result.`,
    `Report OUTCOMES (customers won or lost, revenue change, what customers achieved), not activity.`,
    `Where a figure says "not measured", say it is not measured — never guess it.`,
    `Write exactly 2 short paragraphs: (1) what changed for the business, (2) what needs the founder, or "nothing needs you" only if the founder-load and alert figures support it.`,
    `Keep total length under 160 words.`,
    ``,
    `Last 24 hours: ${stats.newSignups} new signup(s) (accounts created, not paying); ${stats.atRisk} org(s) at elevated churn risk; ${stats.unresolvedAlerts} unresolved alert(s).`,
    ``,
    `Outcomes, last 7 days:`,
    ...(lines ? lines.outcomes.map((l) => `  ${l}`) : ["  not measured"]),
    ``,
    `Founder load, last 7 days:`,
    ...(lines ? [...lines.load, ...lines.causes].map((l) => `  ${l}`) : ["  not measured"]),
    ``,
    `Did the product work last night (nightly five-vertical self-test on staging):`,
    `  ${selfTestParagraph(selfTest)}`,
    ``,
    `Decisions held for the founder (the system waited instead of acting):`,
    `  ${heldLine}`,
  ].join("\n");

  try {
    const resp = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.3,
      max_tokens: 260,
    }, { taskType: "founder_brief", origin: "background" });
    const text = resp.choices[0]?.message?.content?.trim() ?? "";
    const paragraphs = text.split(/\n\n+/).filter(Boolean);
    return paragraphs.length > 0 ? paragraphs : deterministicNarrative(stats);
  } catch (err) {
    logger.warn("[FounderBriefing] narrative model call failed — using the deterministic narrative", {
      metadata: { detail: err instanceof Error ? err.message : String(err) },
    });
    return deterministicNarrative(stats);
  }
}

/** The four headline tiles. Every value is a field of the report or "n/m" (not measured). */
function briefingTiles(stats: DailyStats, week: FounderWeekReport | null): Record<string, string | number> {
  const NM = "n/m";
  const load = week?.load ?? null;
  return {
    "New paying (7d)": week?.outcomes.newPayingCustomers ? week.outcomes.newPayingCustomers.thisWeek : NM,
    "Customers lost (7d)": week?.outcomes.churnedCustomers ? week.outcomes.churnedCustomers.thisWeek : NM,
    "Founder touches (7d)": load
      ? `${load.unmeasuredSources.length > 0 ? "≥" : ""}${load.touches.thisWeek}`
      : NM,
    "Unresolved alerts": stats.unresolvedAlerts,
  };
}

export async function sendDailyBriefing(): Promise<void> {
  if (FOUNDER_EMAILS.length === 0) {
    logger.warn("[FounderBriefing] No FOUNDER_EMAIL configured — skipping briefing");
    return;
  }

  if (await alreadySentToday()) {
    return; // Already sent today
  }

  // Audit F-18-1: once/day, page/warn on an approaching sole-source credential
  // expiry (e.g. the ATTOM trial key). Milestone-gated via a deterministic
  // dedupeKey (T-14/7/2 + expired) so there is no daily spam; warning severity
  // records a finding, critical (≤2 days or already expired) pages the phone.
  try {
    const { imminentCredentialExpiries, EXPIRY_PAGE_THRESHOLDS } = await import("./vendorCredentialExpiry");
    for (const v of imminentCredentialExpiries(clock.now(), 14)) {
      const atMilestone = v.daysLeft < 0 || (EXPIRY_PAGE_THRESHOLDS as readonly number[]).includes(v.daysLeft);
      if (!atMilestone) continue;
      const { raiseAlert } = await import("./alertSpine");
      await raiseAlert({
        severity: v.daysLeft <= 2 ? "critical" : "warning",
        source: "vendorCredentialExpiry",
        title: v.daysLeft < 0 ? `${v.vendor} API key EXPIRED` : `${v.vendor} API key expires in ~${v.daysLeft} day(s)`,
        detail: `${v.envVar} — sole source for ${v.isSoleSourceFor}. ${v.note}`,
        dedupeKey: `vendor_expiry_${v.envVar}_${v.daysLeft < 0 ? "expired" : v.daysLeft}`,
        domain: "reliability",
        citedReason: "A sole-source vendor key that lapses mid-absence degrades the product with no warning.",
      });
    }
  } catch (err) {
    logger.warn("[FounderBriefing] vendor-expiry check failed", {
      metadata: { detail: err instanceof Error ? err.message : String(err) },
    });
  }

  const since = new Date(clock.nowMs() - 24 * 60 * 60 * 1000);

  // The week's outcomes + founder load: the canonical projection the Letter
  // also renders (server/services/founder/founderWeek.ts). A failure is
  // reported as "not measured" in the email, never as zeros.
  const [stats, week, selfTest, held] = await Promise.all([
    gatherStats(since),
    computeFounderWeek(clock.now()).catch((err: unknown) => {
      logger.warn("[FounderBriefing] founder week unreadable — reported as not measured", {
        metadata: { detail: err instanceof Error ? err.message : String(err) },
      });
      return null;
    }),
    // readNightlySelfTest() reports its own failures as not_measured; this
    // catch only covers a throw it did not anticipate.
    readNightlySelfTest().catch(
      (err: unknown): NightlySelfTestReading => ({
        status: "not_measured",
        reason: `the read failed this morning (${err instanceof Error ? err.message : String(err)})`,
      }),
    ),
    // Both readers report their own failures (away errs toward away; held is
    // null = not measured); this catch only covers a throw neither anticipated.
    readHeldForBriefing().catch((err: unknown) => {
      logger.warn("[FounderBriefing] held queue unreadable — reported as not measured", {
        metadata: { detail: err instanceof Error ? err.message : String(err) },
      });
      return null;
    }),
  ]);

  // A failure costs this line, never the email.
  const ratesLine = await datedTablesParagraph().catch((err: unknown) => {
    logger.warn("[FounderBriefing] dated rates unreadable", { metadata: { detail: err instanceof Error ? err.message : String(err) } });
    return "Rates to renew: not measured — the check failed this morning.";
  });
  const jobHealth = jobSupervisor.getSummary();
  const heldLine = held
    ? heldParagraph(held)
    : "Held for you: not measured — the away and held-queue reads failed this morning.";
  const narrative = await writeNarrativeWithAI(stats, week, selfTest, heldLine);
  const paragraphs = [
    ...narrative,
    outcomesParagraph(week),
    founderLoadParagraph(week),
    selfTestParagraph(selfTest),
    heldLine,
    systemHealthParagraph(stats, jobHealth),
    ...(ratesLine ? [ratesLine] : []),
  ];

  const emailStats = briefingTiles(stats, week);

  for (const email of FOUNDER_EMAILS) {
    // Tahoe E10: routed through the typed lifecycle email registry. Founder
    // briefings are operational mail to the founder's own inbox, so bypass the
    // marketing suppression gate (a founder won't be on the opt-out list, but
    // we never want an unrelated suppression to silence the daily briefing).
    await sendRegisteredEmail(
      "founder_briefing",
      { briefingParagraphs: paragraphs, stats: emailStats },
      { to: email, bypassSuppression: true },
    ).catch((err) => {
      logger.error(`[FounderBriefing] Failed to send to ${email}`, undefined, { metadata: { detail: err?.message } });
    });
  }

  await markSentToday();

  await logActivity({
    job: "founder_briefing",
    action: "briefing_sent",
    summary: `Daily founder briefing sent to ${FOUNDER_EMAILS.length} recipient(s)`,
    metadata: { recipients: FOUNDER_EMAILS.length, stats, tiles: emailStats },
  });

  logger.info(`[FounderBriefing] Sent daily briefing to ${FOUNDER_EMAILS.length} founder(s)`);
}
