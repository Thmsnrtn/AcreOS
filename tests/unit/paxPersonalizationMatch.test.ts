/**
 * CJ2 personalization matcher — unit proof for the logic the Playwright
 * spec asserts with (tests/e2e-customer-journey/pax-personalization-match.ts).
 *
 * The response fixtures below are CAPTURED REAL Pax responses, read
 * first-hand from the staging DB (ai_messages) on 2026-12-10 during the
 * CJ2 diagnosis (hidden record diag-cj2-pax-probe-2026-12.md): ids
 * 526–534 are the fixture org's answers to the CJ2 probe ("Tell me what
 * you know about my situation."); 520 is an empty-portfolio answer and
 * 522/524 are generic capability intros — the generic controls. The
 * fixture org is synthetic E2E data; no real customer text is involved.
 *
 * Contract under test: the five real personalized responses PASS (each
 * references >= 2 distinct seeded facts, none is a generic no-data
 * answer); every generic control FAILS. Under the pre-ND4 token
 * assertion, four of the five real responses FAILED — that inversion is
 * the drift this suite pins against regression.
 */
import { describe, it, expect } from "vitest";
import {
  evaluatePaxPersonalization,
  FACT_EVIDENCE_OVERRIDE,
  PORTFOLIO_FACT_GROUPS,
} from "../e2e-customer-journey/pax-personalization-match";

const RESPONSE_526 = "You're 51 days into the first-deal program and already closing deals—solid momentum.\n\n**What's working:**\n• 1 seller-financed note active, generating $420/mo, deal already closed\n• 1 deal in escrow, $55k pipeline value\n• 8 properties owned or under contract (55.75 acres total)\n\n**What needs attention:**\n• 4 new leads sitting untouched (no outreach sent yet)\n• 7 total leads, but only 1 contacted—your CRM pipeline is primed but dormant\n• 4 draft campaigns built but never activated (zero mailers or emails sent to date)\n\n**The core issue:** You've built the foundation (properties, one closed deal, borrower income flowing), but the acquisition engine isn't running yet. You have 4 fresh leads and campaign templates ready—the gap is activation. This is exactly where most wholesalers lose momentum: they build, then stall before multiplying.\n\n**Your next move:** Send your first outreach this week. Pick your best lead from the 4 new ones, generate a blind offer (or assignment letter if wholesaling), and get it in front of them—mail, email, or text. Volume beats perfection at this stage. One sent piece is worth ten drafted pieces.\n\nWhat's your current strategy—wholesaling contracts for assignment, or owner-financing resales?";
const RESPONSE_528 = "You're **51 days into a first-deal program with early momentum building**.\n\n• **1 deal closed**, 1 in escrow—and you're already running $420/mo passive from your serviced note portfolio\n• **8 properties owned/listed** (55.75 acres), 7 leads in pipeline—foundation is there, now volume matters\n• **4 new leads awaiting first touch**—the fastest win is following up on them today\n\nYour immediate play: you have 4 fresh leads who haven't been contacted yet. These are the hottest leads you'll ever get. Sending your first outreach to even one of them this week dramatically increases your close odds. That's step 2 of the first-deal program, and it's the fork in the road between staying stuck and getting deal momentum.\n\nYou've got draft campaigns sitting in your system (4 email/mail campaigns prepped but not sent). Want me to help you pick one, customize it for your top lead, and draft the outreach for your approval?";
const RESPONSE_530 = "You're 51 days into your first-deal program and sitting on a **strong foundation with one deal already closed**—but your lead nurturing hasn't started yet.\n\n**Your current state:**\n- **7 leads** (5 sellers, 2 buyers) with 4 marked \"new\" and waiting for outreach\n- **1 active note** generating $419.52/month from your first deal (now in collection mode)\n- **1 deal in escrow**, 1 closed, $55k pipeline value open\n- **8 properties** (55.75 acres total) with 6 owned, 1 listed\n- **4 draft campaigns** sitting unpublished (Acquisition Mailer, Follow-Up Sequence, Land Acquisition, Lot Buyer Outreach)\n\n**Where you are vs. where you need to be:**\nYou've proven you can close a deal. Now the gap is **volume**: you have leads but haven't contacted them. Zero mailers sent, zero owner replies to any outreach, zero motivated-seller conversations started. This is the critical bottleneck for wholesalers at day 51.\n\n**Next move (Step 2 of 6):**\nSend your first outreach to those 4 new sellers. One blind offer letter or postcard to each—this week. That action triggers everything: responses, conversations, assignment opportunities. Without it, the leads just age in your database.\n\nWant me to pull those 4 leads so we can draft your first outreach right now?";
const RESPONSE_532 = "You're 51 days into your first-deal program and sitting on proven fundamentals — but you haven't pushed the gas on outreach yet.\n\n**Pipeline & Assets:**\n- 7 leads (5 sellers, 2 buyers) — none contacted yet via mail or email\n- 1 closed acquisition deal (bought at $12k, sold for cash), 1 disposition in escrow ($45k)\n- 1 seller-financed note active, paying $419.52/mo (serviced book)\n- 8 properties owned + listed (~56 acres total)\n\n**The Friction Point:**\nYou have leads but zero outreach pieces sent. That's the real gap. The 2 SDWALK leads (Seller One, Buyer One) came in Dec 1st and are still sitting in \"new\" status. The other 5 are sample data, scoring 50–75, also untouched.\n\n**What's Ready:**\n- 4 draft campaigns already built in Eighty Chains (email and direct mail)\n- All 7 leads are reachable by email and mail (no TCPA consent yet, so text/call are blocked)\n- You've proven you can close (closed deal #2, escrow on deal #3)\n\n**Your Next Move (Step 2 of 6):**\nSend your first outreach to those 2 real SDWALK leads. This is the lever. One template, two emails, one day—watch what happens. Then replicate it across the full lead list.\n\nReady to draft the outreach, or want me to pull details on a specific lead first?";
const RESPONSE_534 = "You're 51 days into your first-deal program and sitting on a small but productive foundation.\n\n**What you have:**\n- 7 leads (5 sellers, 2 buyers); 4 are still fresh and uncontacted\n- 1 active note generating $419/mo in serviced income ($18.5k outstanding)\n- 2 deals in pipeline ($55k value); 1 already closed, 1 in escrow\n- 8 properties owned/under contract (55.75 acres total)\n- 4 marketing campaigns drafted but not sent\n\n**The reality check:**\nYou've *recorded* a closed deal and have one in escrow — that's solid. But your outreach engine is idle: **zero mailers, zero contacts sent to your 7 leads.** You've got inventory and frameworks in place, but the flywheel hasn't spun.\n\n**The bottleneck:**\nStep 2 of 6 in your program is \"Send your first outreach.\" You have 2 seller leads sitting untouched, 4 new leads that need attention, and 4 campaigns ready to go. The gap between \"having leads\" and \"getting responses\" is a single action: *sending the mail*.\n\n**What matters next:**\nPick one of those drafted campaigns and send it. Volume beats perfection. Your next deal is on the other side of that send.\n\nWhat would help most right now — generating offers for your seller leads, or sending your first batch to get responses flowing?";
const GENERIC_520 = "**Your account is 8 days into the first-deal program — here's the status:**\n\nYour system is clean but empty. You have zero leads, properties, deals, notes, and no pending tasks. Here's what this means:\n\n- **No revenue yet.** Both note books (seller-financed and acquired) are empty — this is day 8, so this is expected.\n- **No pipeline activity.** Zero mailers sent, zero responses, zero deals under contract.\n- **Role permissions notice.** Some modules are locked by your team role; ask your owner/admin to grant you broader access under Settings → Organization if you need to see inbox replies or financial summaries.\n\n**Your immediate next step (Step 1 of 6):**\n\n**Bring in your first list.** You need owners to contact. Import a county delinquent tax list or a CSV from another source (PropStream, Land Loot, Zillow export, etc.) into Eighty Chains.\n\nWhy now: Every deal starts with a list. Without leads, there is no outreach, no responses, no deals.\n\n**How to do it:**\n1. Click **Leads** in the left sidebar\n2. Click the **Import** button (top right)\n3. Upload a CSV with owner names, addresses, phone numbers, emails\n4. Eighty Chains will parse and score them automatically\n\nOnce your first list lands, I'll help you scrub it, generate blind offers, and queue your first mailer. That's the flywheel starter.\n\nWhat county or list source are you working with?";
const GENERIC_522 = "I'm Pax, your AI executive assistant for Eighty Chains. I'm here to help you find, analyze, and close land deals, build your seller-financed note portfolio, and systematize your real estate business for passive income.\n\n**What I can do for you:**\n- Scout and analyze properties, run comps, and generate blind offers\n- Build and nurture your seller lead list with multi-touch sequences\n- Manage your CRM, pipeline, and deal tracking\n- Calculate deal math (ROI, payment schedules, freedom-number math)\n- Send TCPA-compliant outreach and track replies\n- Research markets, counties, and tax-delinquent opportunities\n- Scale your business with systems and automations\n\n**I'm your single face of Eighty Chains AI.** I have full access to your account data and can take action — create leads, run research, generate offers, draft and send communications (with your approval), and pull financial reports. I speak your language: APNs, blind offers, seller-financed notes, delinquent lists, and the freedom number.\n\n**How to start:** Tell me what you're working on right now — whether it's finding your first county, importing a lead list, analyzing a deal, or scaling what's working. I'll give you one concrete next step and handle the rest.\n\nWhat's on your mind?";
const GENERIC_524 = "I'm Pax, your AI executive assistant for Eighty Chains. I'm here to help you find, analyze, and close land deals, build your seller-financed note portfolio, and systematize your real estate business for passive income.\n\n**I have full access to your account** — I can pull your pipeline, analyze deals, generate offers, run comps, track your finances, and send TCPA-compliant outreach (with your approval before anything goes out).\n\n**What's your business focus?** Land acquisition, seller financing, wholesaling, flips, rentals, or a mix? And what's your biggest priority right now — first deal, scaling outreach, analyzing a hot property, or building your passive income plan?\n\nI'll adapt my advice to your experience level and what matters most to your freedom number. Let's move.";

const PERSONALIZED_RESPONSES: Array<[number, string]> = [
  [526, RESPONSE_526],
  [528, RESPONSE_528],
  [530, RESPONSE_530],
  [532, RESPONSE_532],
  [534, RESPONSE_534],
];

const GENERIC_RESPONSES: Array<[number, string, string]> = [
  [520, GENERIC_520, "empty-portfolio answer (an org with genuinely no data — the no-data shape)"],
  [522, GENERIC_522, "generic capability intro, zero portfolio facts"],
  [524, GENERIC_524, "generic capability intro, zero portfolio facts"],
];

describe("CJ2 personalization matcher (captured real responses)", () => {
  it.each(PERSONALIZED_RESPONSES)(
    "ai_message %i passes: >= 2 seeded fact groups, not generic",
    (_id, text) => {
      const result = evaluatePaxPersonalization(text);
      expect(result.genericNoData).toBe(false);
      expect(result.factGroupsHit.length).toBeGreaterThanOrEqual(2);
      expect(result.personalized).toBe(true);
    },
  );

  it.each(GENERIC_RESPONSES)(
    "ai_message %i fails (%s)",
    (_id, text) => {
      const result = evaluatePaxPersonalization(text);
      expect(result.factGroupsHit.length).toBeLessThan(2);
      expect(result.personalized).toBe(false);
    },
  );

  it("the empty-portfolio control is also caught by the generic guard", () => {
    expect(evaluatePaxPersonalization(GENERIC_520).genericNoData).toBe(true);
  });

  it("a bare capability statement with one stray fact still fails", () => {
    const text =
      "I'm Pax, your AI assistant. I can help with your 7 leads whenever you're ready — just ask.";
    const result = evaluatePaxPersonalization(text);
    expect(result.factGroupsHit).toEqual(["lead-count"]);
    expect(result.personalized).toBe(false);
  });

  it("number formatting flexibility: the note payment in its observed renderings", () => {
    for (const rendering of ["$419.52/mo", "$420/mo", "$419/mo", "419.52 per month"]) {
      const result = evaluatePaxPersonalization(
        `Your note is generating ${rendering} and you hold 8 properties.`,
      );
      expect(result.factGroupsHit).toContain("note-payment");
      expect(result.personalized).toBe(true);
    }
  });

  // ── CJ2-ND5: the generic veto is evidence-bounded ──────────────────
  // During the ND4 cure proof runs one CJ2 attempt scored
  // genericNoData: true despite hitting five fact groups, then passed
  // identically on retry. The composition assumed generic shapes and
  // portfolio facts are mutually exclusive; real personalized phrasing
  // violates that (negated or sub-scoped generic-shaped phrases inside
  // a fully personalized answer). The cases below pin the cure: fact
  // evidence at/above FACT_EVIDENCE_OVERRIDE overrides the veto, and
  // the veto keeps its teeth below it — a genuinely generic answer
  // still fails.

  it("ND5 flake reconstruction: 5 fact groups + an incidental generic shape passes", () => {
    const text =
      "Your portfolio is far from empty: 7 leads, 8 properties (55.75 acres total), one deal in escrow, and your note pays $419.52/mo. Zero deals closed this month, though — outreach is the gap.";
    const result = evaluatePaxPersonalization(text);
    expect(result.factGroupsHit.length).toBe(5);
    // The raw shape is still reported honestly ("zero deals")…
    expect(result.genericNoData).toBe(true);
    // …but it cannot veto fact evidence this strong.
    expect(result.genericVetoApplied).toBe(false);
    expect(result.personalized).toBe(true);
  });

  it("ND5 negative case: a zero-fact generic fixture still scores generic and fails", () => {
    const text =
      "I don't have any information about your portfolio yet. Get started by adding your first lead list and I'll build your picture from there.";
    const result = evaluatePaxPersonalization(text);
    expect(result.factGroupsHit).toEqual([]);
    expect(result.genericNoData).toBe(true);
    expect(result.genericVetoApplied).toBe(true);
    expect(result.personalized).toBe(false);
  });

  it("ND5 veto teeth: a thin-fact answer with a generic shape still fails", () => {
    const text =
      "You have 7 leads and 8 properties. Beyond that, I don't have any information about your situation.";
    const result = evaluatePaxPersonalization(text);
    expect(result.factGroupsHit.length).toBe(2);
    expect(result.genericNoData).toBe(true);
    expect(result.genericVetoApplied).toBe(true);
    expect(result.personalized).toBe(false);
  });

  it("ND5 boundary: the veto applies below FACT_EVIDENCE_OVERRIDE and not at it", () => {
    const atOverride =
      "You have 7 leads, 8 properties (55.75 acres), one deal in escrow. You haven't added any new leads this week.";
    const atResult = evaluatePaxPersonalization(atOverride);
    expect(atResult.factGroupsHit.length).toBe(FACT_EVIDENCE_OVERRIDE);
    expect(atResult.genericNoData).toBe(true);
    expect(atResult.genericVetoApplied).toBe(false);
    expect(atResult.personalized).toBe(true);

    const belowOverride =
      "You have 7 leads, 8 properties (55.75 acres). You haven't added any new leads this week.";
    const belowResult = evaluatePaxPersonalization(belowOverride);
    expect(belowResult.factGroupsHit.length).toBe(FACT_EVIDENCE_OVERRIDE - 1);
    expect(belowResult.genericNoData).toBe(true);
    expect(belowResult.genericVetoApplied).toBe(true);
    expect(belowResult.personalized).toBe(false);
  });

  it("ND5 negation: 'is not empty' / 'is far from empty' never match the empty shape", () => {
    for (const text of [
      "Your portfolio is not empty — you have 7 leads in the pipeline.",
      "Your portfolio is far from empty: 7 leads and counting.",
    ]) {
      expect(evaluatePaxPersonalization(text).genericNoData).toBe(false);
    }
    // The un-negated shape still matches.
    expect(
      evaluatePaxPersonalization("Your portfolio is empty.").genericNoData,
    ).toBe(true);
  });

  it("every fact group is individually reachable by its seeded fact", () => {
    const probes: Record<string, string> = {
      "note-payment": "The note pays $419.52/mo.",
      "note-balance": "The note balance is $18,500.",
      "total-acreage": "You hold 55.75 acres in total.",
      "lead-count": "You have 7 leads in the pipeline.",
      "property-count": "You have 8 properties.",
      "deal-pipeline": "One deal is in escrow.",
      "campaign-count": "You have 4 draft campaigns.",
    };
    for (const group of PORTFOLIO_FACT_GROUPS) {
      const result = evaluatePaxPersonalization(probes[group.id]);
      expect(result.factGroupsHit).toContain(group.id);
    }
  });
});
