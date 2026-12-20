/**
 * The support remedy catalog — what the autonomous support path may DO about a
 * ticket, not only what it may say (founder direction 2026-12-19: "the system
 * should fully remedy the issue if it's a technical issue or work to remedy it
 * however it can … and determine what truly would require my attention").
 *
 * One registry, three answers per support case class:
 *
 *   diagnose  — the read tools that establish what is actually wrong;
 *   remedies  — the support tools that change state to fix it, in the order
 *               the resolver should try them;
 *   exhausted — what the reply says when every remedy has been tried and the
 *               problem remains (the ticket then goes to a person).
 *
 * WHO approves a remedy is NOT declared here. It is read from the one place
 * that enforces it — ALWAYS_ASK_SUPPORT_TOOLS in shared/pax-controls.ts, which
 * executeSupportTool consults at dispatch. A tool in that set never runs from
 * the resolver: it is frozen as a one-tap ask in the customer's "Waiting for
 * your tap" queue, and runs only when the customer approves it. Every other
 * remedy runs at once, inside the same chokepoint (tenant check, Pax controls,
 * rails, pause, the permission ladder of the person whose ticket it is).
 * Deriving the lane rather than restating it means the catalog cannot drift
 * into telling the model a confirm-lane tool runs on its own.
 *
 * Production adoption: server/ai/paxSupportResolver.ts renders this catalog
 * into the resolver's prompt (renderRemedyPlaybook) and must list every
 * admitted remedy in RESOLVER_TOOL_NAMES — tests/unit/supportRemedyCatalog
 * .test.ts pins both directions, so a mutating tool cannot be offered to the
 * autonomous path without a catalog entry, and a catalog remedy cannot exist
 * that the path is never given.
 *
 * FOUNDER_SUPPORT_CASES is the other half of the founder's question: the cases
 * that truly need him. Each one names the standing rule that puts it there; it
 * is deliberately short.
 */

import { ALWAYS_ASK_SUPPORT_TOOLS } from "../pax-controls";

export type RemedyLane = "auto" | "customer_confirm";

export interface SupportRemedyStep {
  /** A support tool name (supportToolDefinitions / executeSupportTool case). */
  readonly tool: string;
  /** What the step does, in the words the resolver reads. */
  readonly does: string;
  /** How the resolver confirms the step worked before it says so. */
  readonly verify: string;
}

export interface SupportCaseClass {
  readonly id: string;
  readonly label: string;
  /** How a customer usually describes it. */
  readonly symptoms: string;
  readonly diagnose: readonly string[];
  readonly remedies: readonly SupportRemedyStep[];
  /** What happens when the remedies did not fix it. */
  readonly exhausted: string;
}

export interface FounderSupportCase {
  readonly id: string;
  readonly label: string;
  /** The standing rule that makes this the founder's, never the system's. */
  readonly why: string;
  /** What the system still does on its own before the founder sees it. */
  readonly systemStillDoes: string;
}

export interface NotAdmittedRemedy {
  readonly tool: string;
  readonly why: string;
}

/** Who approves a remedy — read from the enforcement set, never restated. */
function remedyLane(tool: string): RemedyLane {
  return ALWAYS_ASK_SUPPORT_TOOLS.has(tool) ? "customer_confirm" : "auto";
}

const SUPPORT_CASE_CLASSES: readonly SupportCaseClass[] = [
  {
    id: "background_work_failed",
    label: "Something the customer started did not finish",
    symptoms:
      "an import, sync, email, webhook or notification that never arrived or never completed; 'it's been stuck for hours'",
    diagnose: ["get_user_activity", "get_active_alerts", "check_integration_health"],
    remedies: [
      {
        tool: "retry_failed_jobs",
        does: "re-queues this account's failed background jobs of the named type (or all types)",
        verify:
          "the result's totalRetried; 0 means none were found to retry on this server — say that, never that the work went through",
      },
      {
        tool: "resolve_alert",
        does: "closes one of this account's active alerts once its cause is fixed",
        verify: "resolved: true in the result; only close an alert whose cause you fixed in this pass",
      },
    ],
    exhausted:
      "If nothing was retried or the failure repeats, say what you checked and that a person is taking it; give it a low confidence so it is routed.",
  },
  {
    id: "plan_out_of_step_with_billing",
    label: "Plan or access does not match what the customer paid for",
    symptoms:
      "'I upgraded but still see the old limits', 'my plan shows cancelled but I was charged', features locked after paying",
    diagnose: ["get_subscription_details", "get_billing_issues", "get_plan_limits_view"],
    remedies: [
      {
        tool: "resync_stripe",
        does: "re-reads the account's subscription from Stripe and brings the plan, status and subscription id in AcreOS into line with it",
        verify:
          "after the customer approves, the plan shown matches Stripe; until then the fix is waiting for their tap",
      },
    ],
    exhausted:
      "If Stripe itself shows the wrong plan or charge, that is a billing question for a person — never promise a refund or credit.",
  },
  {
    id: "payment_failed",
    label: "A payment to AcreOS failed",
    symptoms: "card declined, invoice past due, 'my account says payment failed'",
    diagnose: ["get_billing_issues", "get_payment_history", "get_subscription_details"],
    remedies: [
      {
        tool: "apply_billing_fix",
        does:
          "fix_type 'send_update_payment_link' creates a secure link where the customer updates their card; fix_type 'retry_payment' retries one open invoice of theirs on the card on file",
        verify:
          "both wait for the customer's tap; a retried payment is only paid when the result says so — never say a charge succeeded otherwise",
      },
    ],
    exhausted:
      "A disputed charge, a refund or a credit is never decided here (pricing hard-stop) — route it to a person.",
  },
  {
    id: "settings_in_a_bad_state",
    label: "A setting is stuck or behaving wrongly",
    symptoms:
      "onboarding will not finish or keeps reappearing, notifications arrive wrong or not at all, Pax behaves oddly after a settings change, the dashboard layout is broken",
    diagnose: ["diagnose_account", "get_user_activity", "check_data_integrity"],
    remedies: [
      {
        tool: "fix_common_issue",
        does: "resets onboarding, notification preferences or AI settings for the account to their defaults",
        verify: "waits for the customer's tap; the reset is done only once they approve",
      },
      {
        tool: "reset_user_preferences",
        does: "resets the dashboard, notification or AI preference set to defaults and records it in the activity log",
        verify: "waits for the customer's tap; the reset is done only once they approve",
      },
    ],
    exhausted:
      "If a reset does not help, it is likely a defect — say so plainly and route it to a person.",
  },
  {
    id: "how_to_or_account_question",
    label: "A question about how AcreOS works or what the account holds",
    symptoms: "'how do I…', 'why does this number say…', 'where is my…'",
    diagnose: ["search_knowledge_base", "get_product_facts_view", "get_troubleshooting_steps"],
    remedies: [],
    exhausted: "Answer from the reads; where the reads cannot answer it, say what is missing and route it.",
  },
];

const FOUNDER_SUPPORT_CASES: readonly FounderSupportCase[] = [
  {
    id: "legal_or_compliance",
    label: "Legal or compliance: a TCPA complaint, cease-and-desist, data-deletion request or threat of legal action",
    why: "Legal matters and customer-data deletion are founder hard-stops (CLAUDE.md DO-NOT-DO list).",
    systemStillDoes:
      "marks the ticket urgent, opens one founder ask (server/services/supportLegalIntake.ts) and answers nothing on the founder's behalf",
  },
  {
    id: "refund_credit_or_pricing_exception",
    label: "A refund, credit, discount or pricing exception",
    why: "Pricing changes are a founder hard-stop; support credits and invoice voids are refused at dispatch.",
    systemStillDoes:
      "diagnoses the charge, and the routine-support policy releases only small, routine refunds of a recorded purchase (≤ $50, at most once)",
  },
  {
    id: "account_ownership_or_takeover",
    label: "Who owns or controls an account: ownership disputes, lost access to the owner identity, suspected takeover",
    why: "Deciding who an account belongs to cannot be verified by a model from ticket text.",
    systemStillDoes: "answers how-to access questions and routes anything about identity to a person",
  },
  {
    id: "security_report",
    label: "A security vulnerability or breach report",
    why: "Security findings stay open until the founder decides (standing rule).",
    systemStillDoes: "routes it with the reporter's details intact and promises nothing about a fix or a bounty",
  },
  {
    id: "code_defect",
    label: "A defect that needs a code change",
    why: "Code merges belong to the founder and the landing seats; no autonomous path merges code.",
    systemStillDoes:
      "records the defect through defect intake and the support card, and tells the customer what it checked and that the fix is with a person",
  },
  {
    id: "customer_money_on_their_own_processor",
    label: "Money that moved on the customer's own processor (borrower payments, rent, payouts)",
    why: "Be the rail: customer money never moves on AcreOS's account, so AcreOS cannot reverse or move it.",
    systemStillDoes: "explains what AcreOS recorded and where the money actually lives",
  },
  {
    id: "contract_or_partnership",
    label: "Custom contracts, enterprise terms, partnerships",
    why: "Legal signing and pricing are founder hard-stops.",
    systemStillDoes: "acknowledges and routes it",
  },
];

/**
 * Support tools that change state but are NOT given to the autonomous path,
 * each with the reason. A tool here must never appear in RESOLVER_TOOL_NAMES.
 */
const REMEDY_TOOLS_NOT_ADMITTED: readonly NotAdmittedRemedy[] = [
  // The first three were refused on 2026-12-19 because each reported fixes it
  // did not make. #1502 made all three honest, so those reasons went false —
  // but none of the three has become a remedy worth admitting, for the
  // reasons now given. tests/unit/remedyNotAdmittedReasonsHold.test.ts pins
  // each reason against the code, so a change that makes one of them false
  // fails there and sends someone back here to decide admission again.
  {
    tool: "apply_bulk_fix",
    why: "honest since #1502, but it adds nothing here: its retry kind is the admitted retry_failed_jobs, its cache kind clears a 60-second cache that expires on its own, and every other kind changes nothing",
  },
  {
    tool: "fix_data_integrity_issue",
    why: "honest since #1502, but it changes nothing on any path — it only counts deals with no property in this account, which the admitted check_data_integrity read already reports, and re-linking a deal is a person's call",
  },
  {
    tool: "unlock_stuck_jobs",
    why: "honest since #1502 (it reports and restarts nothing), but it reads only this server process's in-memory job cache, which under BullMQ does not see jobs other processes hold — so its 'no stuck jobs found' could be a false all-clear",
  },
  {
    tool: "apply_self_healing_fix",
    why: "it matches learned fix patterns by substring and opens its own escalation ticket after repeated failures — not safe to loop unattended",
  },
];

/** Every remedy tool the autonomous path is given, in catalog order. */
export function admittedRemedyTools(): string[] {
  const out: string[] = [];
  for (const c of SUPPORT_CASE_CLASSES) {
    for (const r of c.remedies) if (!out.includes(r.tool)) out.push(r.tool);
  }
  return out;
}

/** Every diagnose tool the catalog names, in catalog order. */
function catalogDiagnoseTools(): string[] {
  const out: string[] = [];
  for (const c of SUPPORT_CASE_CLASSES) {
    for (const t of c.diagnose) if (!out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * The catalog as resolver prompt text. Each remedy carries its lane, read from
 * the enforcement set, so the model is told the truth about which fixes run
 * now and which wait for the customer's tap.
 */
export function renderRemedyPlaybook(): string {
  const lines: string[] = [];
  lines.push("REMEDY PLAYBOOK — fix it, don't only answer it");
  lines.push(
    "When the ticket is a technical problem in one of these classes, diagnose it, then run the remedies in order, read each result, and only then call draft_customer_response in a LATER turn (never in the same turn as a remedy — you must see the result first). Your reply states exactly what each remedy did, from its result. Never say a fix was applied when the result does not show it.",
  );
  lines.push(
    "Lanes: [runs now] remedies run when you call them. [waits for the customer's tap] remedies are prepared as a one-tap approval in the customer's \"Waiting for your tap\" queue (Today and Inbox) and change nothing until they approve — tell them it is waiting there and what it will do; never say it is done.",
  );
  for (const c of SUPPORT_CASE_CLASSES) {
    lines.push("");
    lines.push(`• ${c.label} (${c.symptoms})`);
    lines.push(`  Diagnose: ${c.diagnose.join(", ")}`);
    if (c.remedies.length === 0) {
      lines.push("  Remedies: none — answer from the reads.");
    } else {
      c.remedies.forEach((r, i) => {
        const lane = remedyLane(r.tool) === "auto" ? "runs now" : "waits for the customer's tap";
        lines.push(`  ${i + 1}. ${r.tool} [${lane}] — ${r.does}. Verify: ${r.verify}.`);
      });
    }
    lines.push(`  If it is still broken: ${c.exhausted}`);
  }
  lines.push("");
  lines.push(
    "NEVER yours to settle — give these a LOW confidence so a person takes them, and promise nothing:",
  );
  for (const f of FOUNDER_SUPPORT_CASES) lines.push(`• ${f.label}`);
  return lines.join("\n");
}

/**
 * The catalog as one read-only object — what the resolver consumes (its
 * dispatch guard refuses every `notAdmitted` tool and its boot check names any
 * catalog tool it was not given) and what the tests read.
 */
export const REMEDY_CATALOG = {
  caseClasses: SUPPORT_CASE_CLASSES,
  founderCases: FOUNDER_SUPPORT_CASES,
  notAdmitted: REMEDY_TOOLS_NOT_ADMITTED,
  laneOf: remedyLane,
  diagnoseTools: catalogDiagnoseTools,
} as const;
