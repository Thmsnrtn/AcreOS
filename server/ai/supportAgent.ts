import OpenAI from "openai";
import { toolRefusal, toolFailure, type RefusalParts } from "@shared/refusal/plainRefusal";
import { storage } from "../storage";
import { subscriptionPeriodIso } from "../stripeClient";
import type { Organization, SupportTicket, KnowledgeBaseArticle, TeamMember } from "@shared/schema";
import { PLACE_TEXT } from "../services/paxPlaces";
import { decisionsInboxService } from "../services/decisionsInbox";
import { db } from "../db";
import { dataSourceBroker } from "../services/data-source-broker.js";
import { propertyEnrichmentService } from "../services/propertyEnrichment.js";
import { eq, and, desc, ilike, sql, or, count, inArray } from "drizzle-orm";
import { recordSearchCondition } from "./recordSearchCondition";
import { 
  supportTickets, supportTicketMessages, knowledgeBaseArticles, 
  supportResolutionHistory, organizations, leads, properties, 
  deals, notes, tasks, campaigns, payments, teamMembers,
  activityLog, auditLog, apiUsageLogs, paxMemory, systemAlerts
} from "@shared/schema";
import { gte, isNull } from "drizzle-orm";
import { logger } from "../utils/logger";
// The ONE reader of the org's Pax controls (AUTONOMY_SPEC.md §4.2) — stance
// and pause in one call, failing CLOSED. The pause primitive is read through it.
import { getPaxControls, paxControlsRefusalMessage, type PaxControlsState } from "../services/paxControls";
// Per-capability rails (PX-2): the one decision both dispatch switches consult.
import { decidePaxCall, paxRailWatchRefusalMessage } from "../services/paxRails";
import {
  supportScopeFor,
  undeclaredSupportScopeMessage,
  supportScopeRefusalMessage,
} from "./supportToolScopes";
import { userHasScope } from "../middleware/roleScope";
import { proposePendingAction, pendingActionArtifact } from "../services/approvalKernel";
import { recordPaxEffect } from "../services/paxReceipts";
// PX-3 (register P-1): daily limits, judged against the caller's EFFECTIVE controls.
import { checkPaxLimit, paxLimitRefusalMessage, recordPaxLimitDenied } from "../services/paxLimits";
import { ALWAYS_ASK_SUPPORT_TOOLS, effectiveControlsForMember } from "@shared/pax-controls";
import type { ExecuteToolOptions } from "./tools";
import { PAX_COVERAGE_RELAY_BLOCK } from "./paxPromptVersions";
import { validateAtlasOutput, AtlasOutputType } from "./validators";
import { getUserPermissionContext } from "../utils/permissions";
import { toTeamMemberView, teamViewerSeesEmails, type ViewerRole } from "@shared/accountViews";
import { validateCompliance } from "../services/complianceValidator";
import { assertAiSpendAllowed, meteredChatCompletion } from "../services/aiSpendGuard";
import { serializeToolResultForModel } from "./untrustedEnvelope";
import { subscriptionEndedPatch, subscriptionHasEnded } from "../services/borrower/servicingPhase";
import { clock } from "../utils/clock";
import { removeCountySuffix } from "@shared/parcel/countySuffix";
import { liveNote } from "../storage/liveNotes";

const MAX_TOOL_ITERATIONS = 10;

export function getOpenAIClient(): OpenAI {
  // Support agent shares the platform AI router — OpenRouter-only since
  // 2026-05-20 so the tiered model approach (Haiku for routine support
  // replies, Sonnet for complex troubleshooting) keeps cost down.
  const apiKey = process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Support agent AI is not configured. Set AI_INTEGRATIONS_OPENROUTER_API_KEY.",
    );
  }

  return new OpenAI({
    apiKey,
    baseURL: process.env.AI_INTEGRATIONS_OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    defaultHeaders: { "HTTP-Referer": "https://acreos.fly.dev", "X-Title": "Eighty Chains" },
    // S8: a short timeout — a hung provider must fail fast, not hold a
    // customer's ticket (or a tick) for the SDK's 10-minute default.
    timeout: 30_000,
    maxRetries: 1,
  });
}

export const supportToolDefinitions = {
  search_knowledge_base: {
    name: "search_knowledge_base",
    description: "Search the knowledge base for articles that might help resolve the customer's issue. Use keywords from their problem description.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query based on the customer's issue" },
        category: { 
          type: "string", 
          enum: ["getting_started", "leads", "properties", "deals", "finance", "campaigns", "ai", "integrations", "billing"],
          description: "Optional category filter"
        }
      },
      required: ["query"]
    }
  },
  
  diagnose_account: {
    name: "diagnose_account",
    description: "Run diagnostics on the customer's account to identify common issues like missing data, configuration problems, or subscription issues.",
    parameters: {
      type: "object",
      properties: {
        check_type: {
          type: "string",
          enum: ["full", "subscription", "data_integrity", "permissions", "integrations", "usage"],
          description: "Type of diagnostic to run"
        }
      },
      required: ["check_type"]
    }
  },
  
  check_data_integrity: {
    name: "check_data_integrity",
    description: "Check for orphaned records, missing required fields, or data inconsistencies in the customer's account.",
    parameters: {
      type: "object",
      properties: {
        module: {
          type: "string",
          // `notes` and `campaigns` were advertised here and never queried by
          // the handler, so asking for either returned `issuesFound: 0` —
          // indistinguishable from a clean check. Same defect as the
          // fix_common_issue enum: an enum is a promise to the model.
          enum: ["leads", "properties", "deals", "tasks", "all"],
          description: "Which module to check"
        }
      },
      required: ["module"]
    }
  },
  
  fix_common_issue: {
    name: "fix_common_issue",
    description: "Attempt to automatically fix a known common issue. Only use after confirming the issue type.",
    parameters: {
      type: "object",
      properties: {
        issue_type: {
          type: "string",
          // Only fix types with a real implementation in the handler switch are
          // advertised. clear_stale_sessions, recalculate_credit_balance,
          // fix_orphaned_records, clear_cached_data and sync_stripe_subscription
          // were listed here with no case at all: the model offered them to a
          // customer and the call fell through to "not yet implemented".
          enum: [
            "reset_onboarding",
            "reset_notification_preferences",
            "reset_ai_settings"
          ],
          description: "The type of issue to fix"
        },
        confirm: { type: "boolean", description: "Confirm the fix should be applied" }
      },
      required: ["issue_type", "confirm"]
    }
  },
  
  get_account_summary: {
    name: "get_account_summary",
    description: "Get a summary of the customer's account including subscription status, usage, and recent activity.",
    parameters: {
      type: "object",
      properties: {}
    }
  },

  get_parcel_passport_view: {
    name: "get_parcel_passport_view",
    description: "Read the parcel passport (LandProfile) recorded for one property in this account: every diligence field that has a recorded value, with its source, date and confidence, plus the list of fields that are GAPS with the reason for each. The result carries a coverage statement (e.g. 3 of 17 fields): state it whenever you quote a figure — never present a gap field as known, and never present this as a fresh lookup; it reads the passport recorded for this account. Read-only.",
    parameters: {
      type: "object",
      properties: { property_id: { type: "number", description: "The property number in this account" } },
      required: ["property_id"]
    }
  },

  get_land_listings_view: {
    name: "get_land_listings_view",
    description: "List this account's OWN land listings (not external MLS or marketplace listings), oldest-first, with their status (draft, listed, active, pending, sold, withdrawn) and recorded channel status. 'listed' is the operator's word that they posted it; 'active' means a channel accepted a posting through Eighty Chains. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: { status: { type: "string", description: "Listing status filter (optional; default every status)" } }
    }
  },

  get_land_listing_view: {
    name: "get_land_listing_view",
    description: "Read one of this account's land listings: title, asking price, seller-financing terms as recorded, status and the recorded status of each syndication channel. The result carries a coverage statement. Read-only: this never marks a listing as listed or changes anything.",
    parameters: {
      type: "object",
      properties: { listing_id: { type: "number", description: "The listing number from get_land_listings_view" } },
      required: ["listing_id"]
    }
  },

  get_listing_paste_text_view: {
    name: "get_listing_paste_text_view",
    description: "Read the ready-to-paste Craigslist text for one of this account's listings, built from the listing exactly as the publish screen builds it. This RETURNS text for the customer to post themselves — Eighty Chains has NOT posted anything and this never posts anything anywhere. Read-only.",
    parameters: {
      type: "object",
      properties: { listing_id: { type: "number", description: "The listing number from get_land_listings_view" } },
      required: ["listing_id"]
    }
  },

  get_land_payoff_quote_view: {
    name: "get_land_payoff_quote_view",
    description: "Read an INDICATIVE payoff amount for one serviced note in this account (a seller-financed note this account originated — the land sell-on-terms book): principal, accrued interest, per-diem, late fees and the total through the payoff date, computed by the same engine as the note payoff calculator. It records no quote and takes no payment; a payoff a third party will rely on is issued from the note's payoff screen. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        note_id: { type: "number", description: "The serviced note's number in this account" },
        payoff_date: { type: "string", description: "Date the payoff would close, YYYY-MM-DD (optional; default today)" }
      },
      required: ["note_id"]
    }
  },

  get_notes_book: {
    name: "get_notes_book",
    description: "Get notes from BOTH note books — the serviced book (seller-financed notes this account originated) and the acquired book (notes this account bought) — with balances, payment schedules, delinquency state and each borrower's contact as recorded on their linked lead. The result carries a coverage statement naming both books and their counts: state that coverage when you summarize a portfolio, and never present one book as the whole book. Each note is tagged with its book. Read-only: this never contacts a borrower or changes a note.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "active", "paid_off", "defaulted", "foreclosed", "performing", "late", "default", "sold"],
          description: "Filter by note status (optional). Serviced-book statuses: pending/active/paid_off/defaulted/foreclosed. Acquired-book statuses: performing/late/default/paid_off/sold. The filter is applied within each book's own vocabulary."
        }
      }
    }
  },

  get_note_delinquency_ladder_book: {
    name: "get_note_delinquency_ladder_book",
    description: "Get the delinquency ladder for ONE acquired note (use the note's id from get_notes_book): its current stage derived live from its next payment date, the stages recorded so far, and — when it has no current stage — the plain reason why (paid off / sold, or aging not determinable; unknown is not late). Read-only: this never contacts a borrower, starts a clock, or changes the note. The ladder covers the acquired book only; a serviced note's lateness is read from get_notes_book (status and next payment date).",
    parameters: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "The acquired note id from get_notes_book" }
      },
      required: ["note_id"]
    }
  },

  get_note_acquisitions_view: {
    name: "get_note_acquisitions_view",
    description: "Read this account's note-acquisition pipeline — the mortgage notes being sourced and diligenced before purchase — with counts by stage: the same read the chat path's get_note_acquisitions performs. Read-only. The result carries a coverage statement.",
    parameters: {
      type: "object",
      properties: {
        stage: { type: "string", description: "Optional pipeline stage filter: sourcing, diligence, under_contract, funded_pending, on_book, passed" }
      },
      required: []
    }
  },

  get_note_acquisition_view: {
    name: "get_note_acquisition_view",
    description: "Read ONE note-acquisition pipeline item in this account (terms, diligence checklist, internal notes): the same read the chat path's get_note_acquisition performs. Read-only. The result carries a coverage statement.",
    parameters: {
      type: "object",
      properties: {
        acquisition_id: { type: "string", description: "The pipeline item's id from get_note_acquisitions_view" }
      },
      required: ["acquisition_id"]
    }
  },

  get_note_delinquency_ladder_view: {
    name: "get_note_delinquency_ladder_view",
    description: "Read the delinquency ladder for ONE acquired note in this account — where the loan stands (current through foreclosure referral) and the recorded loss-mitigation stages: the same read the chat path's get_note_delinquency_ladder_book performs. It reports recorded aging only; it sends nothing to the borrower. Read-only.",
    parameters: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "The acquired note's id (a UUID) from get_notes" }
      },
      required: ["note_id"]
    }
  },

  get_note_origination_records_view: {
    name: "get_note_origination_records_view",
    description: "Read the origination and seller-finance gate RECORDS for ONE note this account ORIGINATED: the facts the operator stated, whether a stated RMLO engagement is complete, the gate's recorded activation snapshot and the recorded ATR-determination write — the same read the chat path's get_note_origination_records performs. Records of what was stated and recorded only: this never says whether an exclusion applies or the deal complies, never returns the seller's identity or an RMLO's name or licence, and never runs the checker or the gate. Read-only.",
    parameters: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "The originated note's number (a whole number) from get_notes" }
      },
      required: ["note_id"]
    }
  },

  get_creative_finance_decision_view: {
    name: "get_creative_finance_decision_view",
    description: "Read the latest decision the creative-finance terms desk recorded for ONE property in this account, as frozen: the choice, rationale, review date, the cited creative_finance_terms scenario's predicted figures and every term, each labelled as the operator's own statement (the subject-to terms are unverified against a servicer) — the same read the chat path's get_creative_finance_decision performs. If none is recorded it says so: never reconstruct one. Not a determination: it never says whether a structure is permitted. Read-only.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "integer", description: "The property's number from get_properties_view" }
      },
      required: ["property_id"]
    }
  },

  structure_creative_finance_terms_view: {
    name: "structure_creative_finance_terms_view",
    description: "Run the creative_finance_terms engine the terms desk runs on all nine stated terms and return the monthly spread, balloon amount, total interest, wrap spread and underlying carry through the balloon — the same computation the chat path's structure_creative_finance_terms performs. Every term must come from the customer; a missing or inconsistent term is refused, never assumed. The subject-to figures are the customer's statement about someone else's loan, unverified. It records nothing, makes no decision and never says whether the structure is permitted.",
    parameters: {
      type: "object",
      properties: {
        wrapPriceCents: { type: "integer", description: "The wrap sale price the operator is structuring, in whole cents" },
        downPaymentCents: { type: "integer", description: "The wrap buyer's down payment, in whole cents (less than the wrap price)" },
        wrapRatePct: { type: "number", description: "The wrap loan's annual interest rate, in percentage points (e.g. 9.5)" },
        wrapTermMonths: { type: "integer", description: "The wrap loan's amortization term, in months" },
        balloonMonths: { type: "integer", description: "The month the balloon falls due (no later than either loan's term)" },
        subjectToBalanceCents: { type: "integer", description: "The existing (underlying) loan's balance as the operator states it, in whole cents" },
        subjectToPaymentCents: { type: "integer", description: "The existing loan's monthly payment as the operator states it, in whole cents" },
        subjectToRatePct: { type: "number", description: "The existing loan's annual interest rate as the operator states it, in percentage points" },
        subjectToTermMonths: { type: "integer", description: "The existing loan's remaining amortization term as the operator states it, in months" }
      },
      required: ["wrapPriceCents", "downPaymentCents", "wrapRatePct", "wrapTermMonths", "balloonMonths", "subjectToBalanceCents", "subjectToPaymentCents", "subjectToRatePct", "subjectToTermMonths"]
    }
  },

  get_note_workout_analysis_view: {
    name: "get_note_workout_analysis_view",
    description: "Read the recorded workout analyses for ONE acquired note in this account — the latest run in full with each path's recorded net present value: the same read the chat path's get_note_workout_analysis performs. Recorded runs only; this never runs the analysis. Read-only.",
    parameters: {
      type: "object",
      properties: {
        note_id: { type: "string", description: "The acquired note's id (a UUID) from get_notes" }
      },
      required: ["note_id"]
    }
  },

  get_credits_view: {
    name: "get_credits_view",
    description: "Read this account's Eighty Chains credit balance (1 credit = $0.01) and its most recent credit transactions (charges, refunds, purchases, monthly allowance) — the same read the chat path's get_credits performs. Read-only: this never charges, refunds or buys anything.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many recent transactions to include (default 10, max 25)" }
      }
    }
  },

  quote_outbound_cost_view: {
    name: "quote_outbound_cost_view",
    description: "Quote what a campaign send WOULD cost before anything is sent: per-recipient price and total in credits and dollars for postcards, letters, email or texts, from the same prices the campaign send charges — the same quote the chat path's quote_outbound_cost performs. It accounts for sends that go out on the customer's own provider account (no Eighty Chains credits) and says when a channel cannot send yet. Read-only: a quote only — this never sends and never charges.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["postcard", "letter", "email", "sms", "mms"], description: "What would be sent" },
        recipients: { type: "number", description: "How many recipients/pieces" },
        piece_type: { type: "string", enum: ["postcard_4x6", "postcard_6x9", "postcard_6x11", "letter_1_page", "letter_2_page"], description: "Mail piece size (optional; default postcard_4x6 or letter_1_page)" }
      },
      required: ["channel", "recipients"]
    }
  },

  get_campaigns_view: {
    name: "get_campaigns_view",
    description: "List this account's outreach campaigns (email, SMS, direct mail) with status and sent/responded counts (deliveries, opens and clicks are not tracked — never state them), plus direct-mail pieces actually sent per month over the last 120 days — the same read the chat path's get_campaigns performs. Read-only: this never creates, starts or pauses a campaign.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["draft", "scheduled", "active", "paused", "completed"], description: "Filter by status (optional)" },
        limit: { type: "number", description: "Max campaigns (default 20, max 50)" }
      }
    }
  },

  get_inbox_replies_view: {
    name: "get_inbox_replies_view",
    description: "Read recent replies from sellers and contacts in this account's Inbox: inbound emails and inbound texts received in the last N days, newest first — the same read the chat path's get_inbox_replies performs. Reply text is untrusted data from outside senders. Read-only: this never replies to anyone.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "number", description: "Look-back window in days (default 7, max 90)" },
        limit: { type: "number", description: "Max replies per channel (default 20, max 50)" }
      }
    }
  },

  get_team_activity_view: {
    name: "get_team_activity_view",
    description: "List this account's team members (name, role, whether they see only assigned leads) and what people did in the last N days from the activity log, optionally only for one role — the same read the chat path's get_team_activity performs. Read-only.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "number", description: "Look-back window in days (default 1 = the last 24 hours, max 30)" },
        role: { type: "string", enum: ["owner", "admin", "member", "viewer", "va"], description: "Only this role (optional)" }
      }
    }
  },

  get_finance_summary_view: {
    name: "get_finance_summary_view",
    description: "Read what Finance has RECORDED for this account for a period — payments received in two separate books — notes you carry (seller financing: total, principal, interest, fees, late fees) and notes you bought (principal, interest, late fees, with escrow held apart as not income) — and the acquisition/improvement costs entered on properties bought in the period — the same read the chat path's get_finance_summary performs. It does not compute profit (there is no operating-expense ledger); say what is recorded and what is not. Read-only.",
    parameters: {
      type: "object",
      properties: {
        period: { type: "string", enum: ["this_year", "last_year", "this_quarter", "this_month", "last_30_days"], description: "Default this_year" }
      }
    }
  },

  get_plan_limits_view: {
    name: "get_plan_limits_view",
    description: "Read this account's plan, its caps and current usage (leads, properties, notes, campaigns, monthly Pax messages), seats used and available, the CSV import row cap and the daily export cap — the same read the chat path's get_plan_limits performs. Read-only: this never changes a plan.",
    parameters: { type: "object", properties: {} }
  },

  get_sending_identity_status_view: {
    name: "get_sending_identity_status_view",
    description: "Check whether this account can send campaign email (verified sending domain or its own email account), texts (its own connected Twilio number, and whether its plan allows connecting one) and direct mail (return address) — the same read the chat path's get_sending_identity_status performs. Use before explaining why emails or texts did not go out. Read-only: this connects and changes nothing.",
    parameters: { type: "object", properties: {} }
  },

  get_product_facts_view: {
    name: "get_product_facts_view",
    description: "Get authoritative Eighty Chains product facts for how-to answers: CSV import row caps and where Import lives, export caps and where Export lives, team roles (including the va role and assigned-leads-only), the five-door navigation, what each send channel requires, per-send prices, how to record a borrower payment on a note, sequences and the consent rules each step runs under, and how to cancel and what happens to your data, and where 1099-INT output stands (topic taxForms: withheld, DEFECT-0101) — the same facts the chat path's get_product_facts returns. Cite these instead of guessing. Read-only.",
    parameters: {
      type: "object",
      properties: {
        topic: { type: "string", enum: ["imports", "exports", "roles", "navigation", "sending", "billing", "payments", "sequences", "cancellation", "taxForms", "all"], description: "Which facts (default all)" }
      }
    }
  },

  get_dashboard_stats_view: {
    name: "get_dashboard_stats_view",
    description: "Read this account's key business metrics: lead count, owned properties, active notes and monthly note income, and recent activity — the same read the chat path's get_dashboard_stats performs. Notes are reported per book under byBook: sellerFinance (carried) and acquired (bought); the top-level note figures are the seller-finance book only. Read-only.",
    parameters: { type: "object", properties: {} }
  },

  get_pipeline_summary_view: {
    name: "get_pipeline_summary_view",
    description: "Read this account's CRM pipeline summary with lead counts by status and type, counted over every lead in the account — the same read the chat path's get_pipeline_summary performs. Read-only.",
    parameters: { type: "object", properties: {} }
  },

  get_system_context_view: {
    name: "get_system_context_view",
    description: "Read a comprehensive overview of this account: leads, properties, deals, notes, tasks, campaigns, and finance — the same read the chat path's get_system_context performs. Read-only.",
    parameters: { type: "object", properties: {} }
  },

  get_rehab_projects_view: {
    name: "get_rehab_projects_view",
    description: "List this account's rehab (fix-and-flip) projects with status, dates, purchase, budget, spent, holding and ARV figures, and whether realized facts are recorded — the same read the chat path's get_rehab_projects performs. The result carries a coverage statement: state it. An account with no rehab projects is reported as empty, never as on budget. Read-only: this never records anything.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Rehab status filter (optional, e.g. planning, demo, finishes, listed, closed)" }
      }
    }
  },

  get_rehab_detail_view: {
    name: "get_rehab_detail_view",
    description: "Get one rehab project in full: scope lines with estimate / committed / actual variance (approved change orders folded into the effective estimate), the timeline against the original kickoff baseline (phase variances, listing variance), recorded holding-cost entries and their total, change orders, exit decisions, and the realized facts with their grading against the flip analysis — the same read the chat path's get_rehab_detail performs. The result carries a coverage statement: it shows what is recorded, not costs paid outside Eighty Chains and never recorded. Read-only: this never records anything.",
    parameters: {
      type: "object",
      properties: { rehab_id: { type: "string", description: "The rehab id from get_rehab_projects_view (a long identifier, not the project name or address)" } },
      required: ["rehab_id"]
    }
  },

  get_flip_analysis_view: {
    name: "get_flip_analysis_view",
    description: "Get the latest flip analysis (the flip_mao maximum-allowable-offer scenario) recorded for one property — or for a rehab's property: the frozen inputs, the predicted profit / ROI / total cost, and every assumption with its origin and basis (the evidence the number rests on), plus the latest fix-and-flip decision recorded for the property — the same read the chat path's get_flip_analysis performs. The result carries a coverage statement. If none is recorded, the result says so — never reconstruct one from the property's numbers. It is a screen the operator ran, not a valuation. Read-only: this never records anything.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property number (either this or rehab_id)" },
        rehab_id: { type: "string", description: "A rehab id — reads the analysis for that rehab's property" }
      }
    }
  },

  calculate_amortization_view: {
    name: "calculate_amortization_view",
    description: "Work out a loan amortization — monthly payment, total payments and total interest — from the principal, yearly rate and term given: the same calculation the chat path's calculate_amortization performs. It reads nothing from the account and records nothing. Read-only.",
    parameters: {
      type: "object",
      properties: {
        principal: { type: "number", description: "Loan principal amount in dollars" },
        annual_rate: { type: "number", description: "Annual interest rate as percentage (e.g., 9.5)" },
        term_months: { type: "number", description: "Loan term in months" },
        down_payment: { type: "number", description: "Down payment amount (optional)" }
      },
      required: ["principal", "annual_rate", "term_months"]
    }
  },

  calculate_roi_view: {
    name: "calculate_roi_view",
    description: "Work out return on investment — profit, ROI percentage, annualized return and cash-on-cash return — from the purchase price, expected sale price and costs given: the same calculation the chat path's calculate_roi performs. It reads nothing from the account and records nothing. Read-only.",
    parameters: {
      type: "object",
      properties: {
        purchase_price: { type: "number", description: "Property purchase price in dollars" },
        estimated_sale_price: { type: "number", description: "Expected sale price in dollars" },
        holding_costs: { type: "number", description: "Monthly holding costs (taxes, insurance, etc.)" },
        improvement_costs: { type: "number", description: "Total improvement/renovation costs" },
        holding_months: { type: "number", description: "Expected holding period in months" }
      },
      required: ["purchase_price", "estimated_sale_price"]
    }
  },

  calculate_payment_schedule_view: {
    name: "calculate_payment_schedule_view",
    description: "Work out a payment schedule — monthly payment, total interest and the first year's month-by-month breakdown — from the principal, yearly rate and term given: the same calculation the chat path's calculate_payment_schedule performs. It reads nothing from the account and records nothing. Read-only.",
    parameters: {
      type: "object",
      properties: {
        principal: { type: "number", description: "Loan principal amount in dollars" },
        interest_rate: { type: "number", description: "Annual interest rate as percentage (e.g., 9.5)" },
        term_months: { type: "number", description: "Loan term in months" },
        down_payment: { type: "number", description: "Down payment amount (optional)" }
      },
      required: ["principal", "interest_rate", "term_months"]
    }
  },

  get_leads_view: {
    name: "get_leads_view",
    description: "Get leads in this account's CRM pipeline — name, status, source, contact info, county/state, lead score and nurturing stage, and consent / do-not-contact flags, each with `reachability` and a per-channel count: the same read the chat path's get_leads performs. Read-only: this never contacts a lead or changes a record.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["new", "mailed", "responded", "negotiating", "accepted", "closed", "dead", "interested", "qualified", "under_contract"],
          description: "Filter by pipeline status (optional)"
        },
        type: {
          type: "string",
          enum: ["seller", "buyer"],
          description: "Filter by lead type (optional)"
        },
        county: {
          type: "string",
          description: "Only leads in this county (case-insensitive; 'County' suffix optional)"
        },
        limit: {
          type: "number",
          description: "Maximum number of leads to return (default: all)"
        }
      }
    }
  },

  get_lead_details_view: {
    name: "get_lead_details_view",
    description: "Get detailed information about a specific lead in this account, including notes and timeline, and `reachability` (which of text, call, email and mail are usable now, and why not): the same read the chat path's get_lead_details performs. The registered secret columns never enter the result. Read-only: this never contacts a lead or changes a record.",
    parameters: {
      type: "object",
      properties: {
        lead_id: { type: "number", description: "The lead ID to look up" }
      },
      required: ["lead_id"]
    }
  },

  get_stale_leads_view: {
    name: "get_stale_leads_view",
    description: "Find leads in this account that haven't been contacted recently — those with no activity in N days, with lead names and last contact dates: the same read the chat path's get_stale_leads performs. Read-only: this never contacts a lead or changes a record.",
    parameters: {
      type: "object",
      properties: {
        daysSinceContact: { type: "number", description: "Days since last contact threshold (default: 14)" }
      }
    }
  },

  get_properties_view: {
    name: "get_properties_view",
    description: "Get this account's property inventory — APN, address, county/state, acreage, list price, market value and status: the same read the chat path's get_properties performs. Read-only: this never changes a record.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["prospect", "due_diligence", "offer_sent", "under_contract", "owned", "listed", "sold"],
          description: "Filter by status (optional)"
        },
        limit: { type: "number", description: "Maximum properties to return" }
      }
    }
  },

  get_property_details_view: {
    name: "get_property_details_view",
    description: "Get full details for a specific property in this account, including location, price, and history: the same read the chat path's get_property_details performs. Read-only: this never changes a record.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property ID" }
      },
      required: ["property_id"]
    }
  },

  get_cashflow_summary_view: {
    name: "get_cashflow_summary_view",
    description: "Get the monthly cashflow summary from active notes in BOTH books. The unprefixed fields are the serviced book (originated notes); the acquired* fields are the acquired book (bought notes): the same read the chat path's get_cashflow_summary performs. Present them labelled by book — never merge them into one unlabelled total. Read-only: this never changes a record.",
    parameters: { type: "object", properties: {} }
  },

  get_deals_view: {
    name: "get_deals_view",
    description: "Get all deals in this account's pipeline with their status and amounts: the same read the chat path's get_deals performs. Read-only: this never moves a deal or changes a record.",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["acquisition", "disposition"], description: "Filter by deal type" },
        status: { type: "string", description: "Filter by deal status" },
        limit: { type: "number", description: "Maximum deals to return" }
      }
    }
  },

  get_tasks_view: {
    name: "get_tasks_view",
    description: "Get this account's tasks with optional filtering by status and priority: the same read the chat path's get_tasks performs. Read-only: this never completes, creates or changes a task.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"], description: "Filter by status" },
        priority: { type: "string", enum: ["low", "medium", "high", "urgent"], description: "Filter by priority" },
        limit: { type: "number", description: "Maximum tasks to return" }
      }
    }
  },

  get_tax_certificates_book: {
    name: "get_tax_certificates_book",
    description: "List this account's tax certificates (tax lien / tax deed positions), soonest redemption deadline first, with status, county/state, purchase amount, deadline, days remaining and the current redemption amount. The result carries a coverage statement naming what it reads and what it does not: state that coverage when you summarize the book. Defaults to active certificates. Read-only: this never records anything, contacts anyone, or sends a notice.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Certificate status filter (default active)" },
        state: { type: "string", description: "Two-letter state filter (optional)" }
      }
    }
  },

  get_tax_certificate_record: {
    name: "get_tax_certificate_record",
    description: "Get one tax certificate from this account's book (use the certificate id from get_tax_certificates_book): status, amounts, county/state, sale and redemption dates, the deadline's source and the current redemption amount. The result carries a coverage statement. Read-only: this never records anything or sends a notice.",
    parameters: {
      type: "object",
      properties: {
        certificate_id: { type: "string", description: "The certificate id from get_tax_certificates_book (a long identifier, not the printed certificate number)" }
      },
      required: ["certificate_id"]
    }
  },

  get_tax_certificate_clock_view: {
    name: "get_tax_certificate_clock_view",
    description: "Get the redemption clock for one tax certificate in this account: the deadline and the rule it rests on, countdown, alert dates, next action, and a cross-check against the county's recorded procedure. A redemption deadline is a legal fact — report the basis shown; where the clock says no rule is encoded or the county procedure disagrees, say so and never invent a date. Read-only.",
    parameters: {
      type: "object",
      properties: {
        certificate_id: { type: "string", description: "The certificate id from get_tax_certificates_book" }
      },
      required: ["certificate_id"]
    }
  },

  get_tax_certificate_ledger_view: {
    name: "get_tax_certificate_ledger_view",
    description: "Get the ledger for one tax certificate in this account: lien amount, rate, subsequent taxes paid, interest, redemption notices recorded and the foreclosure-filing deadline. The result carries a notice-simulation statement: a notice recorded in test mode was NOT mailed — never say it went out. Read-only: this never records an entry or sends a notice.",
    parameters: {
      type: "object",
      properties: {
        certificate_id: { type: "string", description: "The certificate id from get_tax_certificates_book" }
      },
      required: ["certificate_id"]
    }
  },

  get_rent_roll_view: {
    name: "get_rent_roll_view",
    description: "Read this account's rent roll: occupancy over its rental units (a never-leased unit counts as vacant; an empty roll is reported as empty, never as fully paid or fully occupied), one line per unit with its active lease and open/overdue balance. The result carries a coverage statement naming what it reads and what it does not: state that coverage when you summarize it. No tenant names or contact details are on it. Read-only: this never records anything or contacts anyone.",
    parameters: {
      type: "object",
      properties: {}
    }
  },

  get_rental_leases_view: {
    name: "get_rental_leases_view",
    description: "List this account's rental leases (unit label, status, dates, monthly rent, deposit) — tenant names are NOT on this list. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Lease status filter (optional; default every status)" }
      }
    }
  },

  get_lease_ledger_view: {
    name: "get_lease_ledger_view",
    description: "Read the ledger of ONE lease in this account (use the lease id from get_rental_leases_view): charges, payments, allocations and late posture, with totals. It shows what is recorded, not money that moved outside Eighty Chains and was never recorded. The result carries a coverage statement. Read-only: this never records a payment or generates a charge.",
    parameters: {
      type: "object",
      properties: {
        lease_id: { type: "string", description: "The lease id from get_rental_leases_view (a long identifier, not the unit label)" }
      },
      required: ["lease_id"]
    }
  },

  get_lease_abstract_view: {
    name: "get_lease_abstract_view",
    description: "Read one lease's abstract in this account (use the lease id from the customer's own records): the lease, its commercial terms exactly as recorded (rentable area, lease type, CAM share and estimate, base-year stop, percentage-rent terms, contractual late-fee terms), its rent-step count, and per-square-foot figures. A lease with no commercial terms recorded is reported as having none. The result carries a coverage statement: state that coverage when you summarize it. No tenant names or contact details are on it. Read-only: this never records anything or contacts anyone.",
    parameters: {
      type: "object",
      properties: {
        lease_id: { type: "string", description: "The lease id (a long identifier, not the unit label)" }
      },
      required: ["lease_id"]
    }
  },

  get_permit_gates_view: {
    name: "get_permit_gates_view",
    description: "Read the permit checklists and gates recorded for one parent parcel in this account: each gate's status, dates, fee and reference number, exactly as the operator recorded them. The app never files with a county, so a status is the operator's own record, not a county confirmation. A parcel with no checklist is reported as having none. The result carries a coverage statement: state it when you summarize. Read-only: this never records, advances or submits anything.",
    parameters: {
      type: "object",
      properties: { parcel_id: { type: "number", description: "The parent parcel's number in this account" } },
      required: ["parcel_id"]
    }
  },

  get_subdivision_decision_view: {
    name: "get_subdivision_decision_view",
    description: "Read one parent parcel's subdivision decision desk in this account exactly as stored: the latest screen run, the recorded pursue / pass decisions, pricing locks and the critical path over recorded permit gates. If no decision is recorded, the result says so — never imply one was made. The result carries a coverage statement: state it when you summarize. Read-only.",
    parameters: {
      type: "object",
      properties: { parcel_id: { type: "number", description: "The parent parcel's number in this account" } },
      required: ["parcel_id"]
    }
  },

  get_lot_pricing_view: {
    name: "get_lot_pricing_view",
    description: "Read one parent parcel's stored lot-pricing ruleset and locked grid of asking prices in this account. It computes nothing: with no ruleset or no locked grid the result says so — never quote a lot price that was not set or locked. The result carries a coverage statement: state it when you summarize. Read-only.",
    parameters: {
      type: "object",
      properties: { parcel_id: { type: "number", description: "The parent parcel's number in this account" } },
      required: ["parcel_id"]
    }
  },

  get_rental_underwriting_view: {
    name: "get_rental_underwriting_view",
    description: "Read the latest buy-and-hold or multifamily underwriting decision recorded for one property in this account, exactly as frozen when it was made. If none is recorded, the result says so — never reconstruct one from the property's numbers. It is not a lender determination. Read-only.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property's number in this account" },
        strategy_pack: { type: "string", enum: ["buy_and_hold", "multifamily"], description: "Optional: read only this strategy's decisions" }
      },
      required: ["property_id"]
    }
  },

  get_property_performance_view: {
    name: "get_property_performance_view",
    description: "Read one property's recorded occupancy and trailing-12-month cash-basis T-12 (rent received, operating expenses, NOI) in this account. Each half is reported only if rows are recorded for it; if neither is, the result refuses plainly — never estimate occupancy or a T-12. Not a seller's pro-forma; no DSCR claim. Read-only.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property's number in this account" }
      },
      required: ["property_id"]
    }
  },

  get_lease_rent_steps_view: {
    name: "get_lease_rent_steps_view",
    description: "Read the rent-escalation steps recorded for one lease in this account, in the order they take effect (fixed amounts, fixed percentage bumps, CPI steps with index and collar). A lease with no steps bills at its starting rent and the result says so. Read-only.",
    parameters: {
      type: "object",
      properties: {
        lease_id: { type: "string", description: "The lease id (a long identifier, not the unit label)" }
      },
      required: ["lease_id"]
    }
  },

  get_str_stays_view: {
    name: "get_str_stays_view",
    description: "Read the nightly stays recorded on one property in this account (newest check-in first): channel, dates, nights, status and the recorded amounts. An amount shown as null was not recorded — it is not zero. Guest names are not returned. If no stays are recorded the result says so — never suggest creating a lease per booking. Read-only: this never records or changes a stay.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property number" },
        status: { type: "string", enum: ["booked", "checked_in", "checked_out", "cancelled"], description: "Optional: only stays in this status" }
      },
      required: ["property_id"]
    }
  },

  get_str_performance_view: {
    name: "get_str_performance_view",
    description: "Read a property's short-term-rental occupancy, ADR and RevPAR over a window from the stays recorded in this account (the same calculation as the Bookings tab; cancelled stays excluded). A null is not zero — say why it is null (no rentable unit on record, or no booked night). If some stays in the window have no recorded gross amount the result counts them and says ADR and RevPAR read low. Read-only. Never estimate a figure the result does not hold.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "number", description: "The property number" },
        window_start: { type: "string", description: "First day of the window, YYYY-MM-DD" },
        window_end: { type: "string", description: "End of the window, YYYY-MM-DD (exclusive)" }
      },
      required: ["property_id", "window_start", "window_end"]
    }
  },

  get_str_underwriting_decision_view: {
    name: "get_str_underwriting_decision_view",
    description: "Read the latest short-term-rental underwriting decision recorded for one property in this account: the operator's call, rationale, review date and the engine's frozen predicted metrics. If none is recorded the result says so — never reconstruct one. The engine produces no profit figure — never state one. Read-only.",
    parameters: {
      type: "object",
      properties: { property_id: { type: "number", description: "The property number" } },
      required: ["property_id"]
    }
  },

  get_lease_cam_status_view: {
    name: "get_lease_cam_status_view",
    description: "Read one lease's CAM status in this account: its recorded CAM terms, the expense pools for its property, and every CAM reconciliation statement generated for it. The result carries a coverage disclosure — if the latest statement rests on only some of the period's months, that thin coverage is stated and must be repeated whenever its figures are quoted; if no statement exists, the result says so and no CAM balance may be quoted. Read-only: this never generates a statement or records anything.",
    parameters: {
      type: "object",
      properties: {
        lease_id: { type: "string", description: "The lease id (a long identifier, not the unit label)" }
      },
      required: ["lease_id"]
    }
  },

  get_wholesale_buy_box_view: {
    name: "get_wholesale_buy_box_view",
    description: "Read this account's current wholesale buy box (the criteria saved on the Buy box screen) and its version history. The result carries a coverage statement: state that coverage when you summarize it. Read-only: this never saves or changes a buy box.",
    parameters: {
      type: "object",
      properties: {}
    }
  },

  get_wholesale_triage_view: {
    name: "get_wholesale_triage_view",
    description: "Read whether one deal's property fits this account's wholesale buy box: fits / fails / undetermined / retired, with the named reasons passed, failed and unknown. Unknown means nothing is recorded, never a pass. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },

  get_wholesale_buyers_view: {
    name: "get_wholesale_buyers_view",
    description: "List this account's OWN cash-buyer list (active by default): name, what they buy, price range, financing, last contact. Buyer email addresses and phone numbers are NOT on this list, and it never includes any other account's buyers. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        include_inactive: { type: "boolean", description: "Also list deactivated buyers (default false)" }
      }
    }
  },

  get_wholesale_buyer_matches_view: {
    name: "get_wholesale_buyer_matches_view",
    description: "Read the buyers matched to one deal's property, best score first, with reasons and concerns, plus whether the state's assignment-advertising rule blocks or warns on a blast. Matches come only from THIS account's own buyer list and are the stored scores — asking does not re-run matching and does not send anything. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },

  get_wholesale_assignments_view: {
    name: "get_wholesale_assignments_view",
    description: "Read the contract assignments on one deal in this account, with status, end buyer and assignment fee, and the signed fee total. The fee is a record of the fee in the contract — Eighty Chains holds and moves no money — and only a signed assignment counts toward the total. The result carries a coverage statement. Read-only: this never records an assignment or a payment.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },

  get_commission_summary_view: {
    name: "get_commission_summary_view",
    description: "Read the agent commissions this account's deal-close seam recorded for a year: per agent the deals closed, commission owed, paid, outstanding, and the agent's net after the account's own saved split (only where a split was applied). A commission is a record under the rates the account saved — Eighty Chains holds and moves no money. With no saved rates and no records the result says so — never quote a rate or figure that is not in it. The result carries a coverage statement. Read-only: this never records or pays a commission.",
    parameters: {
      type: "object",
      properties: { year: { type: "number", description: "Calendar year to read (default: the current year)" } },
    },
  },

  get_agent_own_book_decision_view: {
    name: "get_agent_own_book_decision_view",
    description: "Read the latest decision the agent-investor own-book desk recorded for ONE property in this account, as frozen: the choice, rationale, review date, the cited agent_own_book_valuation scenario's figures and every input with its recorded origin — the same read the chat path's get_agent_own_book_decision performs. The figures are an estimate from inputs the operator selected or provided, not a licensed valuation. If none is recorded it says so: never reconstruct one. Read-only.",
    parameters: {
      type: "object",
      properties: {
        property_id: { type: "integer", description: "The property's number from get_properties_view" }
      },
      required: ["property_id"]
    }
  },

  get_dual_agency_record_view: {
    name: "get_dual_agency_record_view",
    description: "Read the book tag (own investment or client) and the dual-agency disclosure tracker the operator recorded on ONE deal in this account — the same read the chat path's get_dual_agency_record performs. Record only: Eighty Chains does not generate, send or e-sign disclosures, an acknowledgement date is not a signature, and this never says whether a disclosure was required, given or sufficient. If nothing is recorded it says so. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "integer", description: "The deal's number from get_deals_view" }
      },
      required: ["deal_id"]
    }
  },

  get_wholesale_decision_view: {
    name: "get_wholesale_decision_view",
    description: "Read the latest wholesale underwriting decision recorded on a deal's property in this account (the max-allowable-offer scenario it cited, its review date) and any outcome recorded against it. Comps and ARV in it are the operator's own inputs. If none is recorded, the result says so — never reconstruct one. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },

  get_wholesale_disposition_packet_view: {
    name: "get_wholesale_disposition_packet_view",
    description: "PREPARE a preview of the disposition packet for one deal in this account. Preview only: it stores and sends nothing, and it is refused in a state whose assignment-advertising rule blocks it, exactly as the buyer blast is. Never offer to send it — sending is the customer's Buyer blast, on their own email identity. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },

  get_wholesale_blasts_view: {
    name: "get_wholesale_blasts_view",
    description: "Read the buyer blasts this account already sent for one deal's property and each recipient's recorded status and reply notes. A record of what happened — it cannot send or re-send a blast, and recording a buyer's reply is not available on this path. The result carries a coverage statement. Read-only.",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "number", description: "The deal's number in this account" }
      },
      required: ["deal_id"]
    }
  },


  draft_customer_response: {
    name: "draft_customer_response",
    description: "Draft a customer-facing response before escalating. The draft and confidence score determine if the support flow can auto-resolve or if internal review is needed.",
    parameters: {
      type: "object",
      properties: {
        response_text: { type: "string" },
        confidence_score: { type: "number", description: "0-100 confidence this resolves the issue" },
        resolution_type: { type: "string", enum: ["answer_question", "apply_fix", "escalate_phone", "apply_credit", "custom"] }
      },
      required: ["response_text", "confidence_score", "resolution_type"]
    }
  },

  escalate_to_human: {
    name: "escalate_to_human",
    description: "Escalate the ticket to a human support agent with automatic diagnostic bundle. Gathers system state, recent activity, and issue context automatically.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why this needs human attention" },
        include_diagnostic_bundle: { type: "boolean", description: "Auto-gather and attach diagnostic info (default: true)" },
        priority: { type: "string", enum: ["normal", "high", "urgent"], description: "Escalation priority" },
        summary: { type: "string", description: "Summary of what was tried and the current state" }
      },
      required: ["reason", "summary"]
    }
  },
  
  create_followup_task: {
    name: "create_followup_task",
    description: "Create a follow-up task for the support team or for the customer.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Task title" },
        description: { type: "string", description: "Task description" },
        assignee: { type: "string", enum: ["support_team", "customer", "engineering"], description: "Who should follow up" },
        due_days: { type: "number", description: "Days from now for the due date" }
      },
      required: ["title", "description", "assignee"]
    }
  },
  
  log_resolution: {
    name: "log_resolution",
    description: "Log how an issue was resolved for future learning. ALWAYS use this after resolving an issue to improve future support.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { type: "string", description: "Category of the issue" },
        resolution_approach: { type: "string", description: "How the issue was resolved" },
        was_successful: { type: "boolean", description: "Whether the resolution worked" },
        lesson_learned: { type: "string", description: "Any insights for future similar issues" },
        tools_used: { 
          type: "array", 
          items: { type: "string" },
          description: "List of tools that were used to resolve this issue" 
        },
        resolution_time_minutes: { type: "number", description: "Approximate time taken to resolve" }
      },
      required: ["issue_type", "resolution_approach", "was_successful"]
    }
  },
  
  search_resolved_tickets: {
    name: "search_resolved_tickets",
    description: "Search past resolved support tickets to find solutions for similar issues. Returns successful resolutions with their approaches and lessons learned.",
    parameters: {
      type: "object",
      properties: {
        search_query: { type: "string", description: "Keywords to search for in past resolutions" },
        issue_type: { type: "string", description: "Filter by issue type/category" },
        only_successful: { type: "boolean", description: "Only return successful resolutions (default: true)" },
        limit: { type: "number", description: "Maximum results to return (default: 5)" }
      },
      required: ["search_query"]
    }
  },
  
  record_customer_feedback: {
    name: "record_customer_feedback",
    description: "Record customer feedback about the support interaction. Use this when the customer indicates satisfaction or dissatisfaction.",
    parameters: {
      type: "object",
      properties: {
        rating: { 
          type: "number", 
          description: "Customer satisfaction rating 1-5 (1=very dissatisfied, 5=very satisfied)" 
        },
        feedback_text: { type: "string", description: "Any feedback comments from the customer" },
        resolution_helpful: { type: "boolean", description: "Whether the resolution was helpful" },
        would_recommend: { type: "boolean", description: "Whether customer would recommend our support" }
      },
      required: ["rating"]
    }
  },
  
  get_resolution_stats: {
    name: "get_resolution_stats",
    description: "Get statistics about resolution success rates by issue type. Helps identify which issues are hardest to resolve and where to improve.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { type: "string", description: "Filter stats for specific issue type, or omit for all types" },
        time_period: { type: "string", enum: ["7d", "30d", "90d", "all"], description: "Time period for stats" }
      }
    }
  },
  
  get_best_resolution_approach: {
    name: "get_best_resolution_approach",
    description: "Find the best-performing resolution approach for a specific issue type using A/B testing data. Returns approaches ranked by success rate.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { type: "string", description: "The issue type to find best approach for" }
      },
      required: ["issue_type"]
    }
  },
  
  log_resolution_variant: {
    name: "log_resolution_variant",
    description: "Log a resolution with a specific variant/approach label for A/B testing. Use this instead of log_resolution when testing different approaches.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { type: "string", description: "Category of the issue" },
        variant_name: { type: "string", description: "Name of the resolution variant/approach being tested (e.g., 'cache_clear_first', 'escalate_early', 'retry_then_reset')" },
        resolution_approach: { type: "string", description: "Detailed description of how the issue was resolved" },
        was_successful: { type: "boolean", description: "Whether the resolution worked" },
        lesson_learned: { type: "string", description: "Any insights for future similar issues" },
        customer_effort_score: { type: "number", description: "How much effort required from customer (1=none, 5=significant)" },
        tools_used: { type: "array", items: { type: "string" } }
      },
      required: ["issue_type", "variant_name", "resolution_approach", "was_successful"]
    }
  },
  
  predict_potential_issues: {
    name: "predict_potential_issues",
    description: "Run predictive analysis to identify potential issues before they escalate. Uses activity patterns, error trends, and quota usage to predict problems.",
    parameters: {
      type: "object",
      properties: {
        check_types: { 
          type: "array", 
          items: { type: "string", enum: ["activity_drop", "error_pattern", "quota_usage", "data_integrity", "all"] },
          description: "Types of predictive checks to run (default: all)"
        }
      }
    }
  },
  
  send_proactive_warning: {
    name: "send_proactive_warning",
    description: "Post a proactive warning about a predicted issue as an in-app alert on the user's account, before it becomes critical. It appears in the app; it is not emailed or texted. Use this when anomalies are detected.",
    parameters: {
      type: "object",
      properties: {
        warning_type: { type: "string", description: "Type of warning (e.g., quota_approaching, activity_decline, performance_degradation)" },
        severity: { type: "string", enum: ["info", "warning", "critical"], description: "Severity level" },
        message: { type: "string", description: "Clear explanation of the predicted issue" },
        recommended_action: { type: "string", description: "What the user should do to prevent the issue" },
        auto_resolve_possible: { type: "boolean", description: "Whether Pax can automatically resolve this" }
      },
      required: ["warning_type", "severity", "message", "recommended_action"]
    }
  },
  
  run_account_health_check: {
    name: "run_account_health_check",
    description: "Run a comprehensive health check on the user's account. Checks subscription, data integrity, API health, and identifies any issues requiring attention.",
    parameters: {
      type: "object",
      properties: {
        check_areas: {
          type: "array",
          items: { type: "string", enum: ["subscription", "data_integrity", "api_health", "usage_limits", "integrations", "all"] },
          description: "Areas to check (default: all)"
        }
      }
    }
  },
  
  schedule_proactive_outreach: {
    name: "schedule_proactive_outreach",
    // Email left the enum 2026-12-19: nothing behind it sent or queued an
    // email. A stored call that still names "email" or "both" is answered
    // honestly by the case (refused, or posted in-app with "no email sent").
    description: "Post a proactive in-app alert on the user's account about an issue or recommendation. It appears in the app; it is not emailed or texted.",
    parameters: {
      type: "object",
      properties: {
        outreach_type: { type: "string", enum: ["in_app_notification"], description: "How to reach the user — an in-app alert is the only channel" },
        subject: { type: "string", description: "Subject of the outreach" },
        message: { type: "string", description: "Message content" },
        urgency: { type: "string", enum: ["low", "medium", "high"], description: "Urgency level" },
        issue_type: { type: "string", description: "Type of issue this outreach is about" }
      },
      required: ["outreach_type", "subject", "message", "urgency"]
    }
  },
  
  get_account_health_score: {
    name: "get_account_health_score",
    description: "Get an overall health score (0-100) for the user's account based on various factors.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  generate_tutorial: {
    name: "generate_tutorial",
    description: "Generate a step-by-step tutorial for a specific workflow or feature. Returns structured steps with page paths, UI elements, and expected outcomes.",
    parameters: {
      type: "object",
      properties: {
        topic: { 
          type: "string", 
          enum: ["add_lead", "create_property", "manage_deals", "send_campaign", "track_payments", "use_ai_agents", "import_data", "export_reports", "configure_settings", "manage_team"],
          description: "Topic to generate tutorial for" 
        },
        user_context: { type: "string", description: "Additional context about what the user is trying to accomplish" },
        skill_level: { type: "string", enum: ["beginner", "intermediate", "advanced"], description: "User's skill level" }
      },
      required: ["topic"]
    }
  },
  
  get_feature_walkthrough: {
    name: "get_feature_walkthrough",
    description: "Get an interactive walkthrough for a specific feature including page navigation, key actions, and tips.",
    parameters: {
      type: "object",
      properties: {
        feature: { type: "string", description: "Name of the feature to walkthrough" },
        current_page: { type: "string", description: "Page the user is currently on" }
      },
      required: ["feature"]
    }
  },
  
  suggest_next_steps: {
    name: "suggest_next_steps",
    description: "Based on user's current progress and goals, suggest the most relevant next steps they should take.",
    parameters: {
      type: "object",
      properties: {
        current_task: { type: "string", description: "What the user is currently trying to do" },
        goal: { type: "string", description: "User's overall goal" }
      }
    }
  },
  
  learn_from_human_resolution: {
    name: "learn_from_human_resolution",
    description: "When a human (founder/admin) resolves a ticket that Pax escalated, use this to extract and learn the solution for future similar issues.",
    parameters: {
      type: "object",
      properties: {
        ticket_id: { type: "number", description: "The resolved ticket ID to learn from" }
      },
      required: ["ticket_id"]
    }
  },
  
  trace_root_cause: {
    name: "trace_root_cause",
    description: "Perform deep root cause analysis tracing through frontend → API → database → external services to find the true source of an issue.",
    parameters: {
      type: "object",
      properties: {
        symptoms: { 
          type: "array", 
          items: { type: "string" },
          description: "List of symptoms/errors the user is experiencing" 
        },
        error_context: { type: "object", description: "Browser/console error context" }
      },
      required: ["symptoms"]
    }
  },
  
  detect_bulk_issue: {
    name: "detect_bulk_issue",
    description: "Check if the current issue is affecting multiple users (systemic issue) that should be resolved in bulk.",
    parameters: {
      type: "object",
      properties: {
        issue_pattern: { type: "string", description: "The issue pattern to check across users" }
      },
      required: ["issue_pattern"]
    }
  },
  
  apply_bulk_fix: {
    name: "apply_bulk_fix",
    // `resync_data` left the enum 2026-12-19: the only thing behind it was a
    // platform-wide health check that resynced nothing (applyBulkFix now
    // reports it as not applied if a stored call still names it).
    description: "Apply a fix for a systemic issue to this account. Reports per account whether the fix changed anything; a fix with nothing to do is reported as not applied.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { type: "string", description: "Type of issue being fixed" },
        fix_action: { 
          type: "string", 
          enum: ["clear_cache", "retry_failed_jobs"],
          description: "clear_cache drops Pax's cached summary of the account so it is rebuilt from the records; retry_failed_jobs queues this account's failed background jobs to run again" 
        },
        affected_org_ids: { 
          type: "array", 
          items: { type: "number" },
          description: "Organization IDs to apply the fix to" 
        }
      },
      required: ["issue_type", "fix_action", "affected_org_ids"]
    }
  },
  
  check_external_service_status: {
    name: "check_external_service_status",
    description: "Check the health status of external services (Stripe, Twilio, Lob, OpenAI, Regrid) to identify if an outage is causing the user's issue.",
    parameters: {
      type: "object",
      properties: {
        service: { 
          type: "string", 
          enum: ["stripe", "twilio", "lob", "openai", "regrid", "all"],
          description: "Which service to check, or 'all' for all services" 
        }
      },
      required: ["service"]
    }
  },
  
  analyze_screenshot: {
    name: "analyze_screenshot",
    description: "Analyze a screenshot attached by the user to understand visual/UI issues. Uses AI vision to identify problems.",
    parameters: {
      type: "object",
      properties: {
        image_url: { type: "string", description: "URL or base64 of the screenshot" },
        user_description: { type: "string", description: "User's description of what's wrong" }
      },
      required: ["image_url"]
    }
  },
  
  analyze_user_sentiment: {
    name: "analyze_user_sentiment",
    description: "Analyze the user's messages to detect frustration level and adjust support approach accordingly.",
    parameters: {
      type: "object",
      properties: {
        messages: { 
          type: "array", 
          items: { type: "string" },
          description: "Recent user messages to analyze" 
        }
      },
      required: ["messages"]
    }
  },
  
  get_contextual_suggestions: {
    name: "get_contextual_suggestions",
    description: "Get auto-suggestions for common issues based on user's current page, history, and partial input.",
    parameters: {
      type: "object",
      properties: {
        current_page: { type: "string", description: "Page the user is currently on" },
        partial_input: { type: "string", description: "What the user has typed so far" }
      },
      required: ["current_page"]
    }
  },
  
  predict_user_issues: {
    name: "predict_user_issues",
    description: "Predict potential issues the user might face based on their usage patterns and proactively address them.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  detect_data_integrity_issues: {
    name: "detect_data_integrity_issues",
    description: "Scan for data integrity issues like orphaned records, duplicate entries, or broken references.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  fix_data_integrity_issue: {
    name: "fix_data_integrity_issue",
    description: "Re-check a detected data integrity issue on this account and report how many records have it. Records are changed only when a safe automatic repair exists; deals not linked to a property are never changed automatically (a person re-links them), and the result says when nothing was changed.",
    parameters: {
      type: "object",
      properties: {
        issue_type: { 
          type: "string", 
          enum: ["orphaned_deals", "duplicate_leads", "broken_references"],
          description: "Type of data integrity issue to fix" 
        }
      },
      required: ["issue_type"]
    }
  },
  
  check_integration_health: {
    name: "check_integration_health",
    description: "Check the customer's own connected accounts (their Stripe account, Twilio number, Lob, Regrid and SendGrid keys, and connected mailboxes). Each one that is broken or unfinished comes back with where in the app the customer reconnects it; give them that place. Never claim to reconnect it for them.",
    parameters: {
      type: "object",
      properties: {
        integration: { 
          type: "string", 
          enum: ["stripe", "twilio", "lob", "regrid", "sendgrid", "mailbox", "all"],
          description: "Which integration to check" 
        }
      },
      required: ["integration"]
    }
  },
  
  detect_onboarding_stuck: {
    name: "detect_onboarding_stuck",
    description: "Check if the user is stuck in onboarding and offer proactive help.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  apply_self_healing_fix: {
    name: "apply_self_healing_fix",
    description: "Automatically apply a known fix for a recognized issue pattern without manual intervention.",
    parameters: {
      type: "object",
      properties: {
        issue_pattern: { type: "string", description: "The issue pattern to fix" }
      },
      required: ["issue_pattern"]
    }
  },
  
  get_active_alerts: {
    name: "get_active_alerts",
    description: "Get all active system alerts for the customer's organization. This helps identify proactively detected issues.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  resolve_alert: {
    name: "resolve_alert",
    description: "Mark a system alert as resolved after fixing the underlying issue.",
    parameters: {
      type: "object",
      properties: {
        alert_id: { type: "number", description: "The ID of the alert to resolve" },
        resolution_details: { type: "string", description: "How the alert was resolved" }
      },
      required: ["alert_id", "resolution_details"]
    }
  },
  
  retry_failed_jobs: {
    name: "retry_failed_jobs",
    description: "Retry failed background jobs for the customer's organization (email sends, webhooks, sync jobs).",
    parameters: {
      type: "object",
      properties: {
        job_type: { 
          type: "string", 
          enum: ["email", "webhook", "payment_sync", "notification", "all"],
          description: "Type of jobs to retry" 
        },
        max_retries: { type: "number", description: "Maximum number of jobs to retry (default: 10)" }
      },
      required: ["job_type"]
    }
  },

  resync_stripe: {
    name: "resync_stripe",
    description: "Force a re-sync of the customer's Stripe subscription and payment data.",
    parameters: {
      type: "object",
      properties: {
        sync_type: { 
          type: "string", 
          enum: ["subscription", "payments", "customer", "all"],
          description: "What to sync from Stripe" 
        }
      },
      required: ["sync_type"]
    }
  },
  
  get_subscription_details: {
    name: "get_subscription_details",
    description: "Get detailed information about the customer's current subscription including plan, billing cycle, and status.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  get_payment_history: {
    name: "get_payment_history",
    description: "Get the customer's recent payment history from Stripe including successful and failed payments.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum payments to retrieve (default: 10)" },
        include_failed: { type: "boolean", description: "Include failed payment attempts (default: true)" }
      }
    }
  },
  
  get_billing_issues: {
    name: "get_billing_issues",
    description: "Check for any billing issues like failed payments, expiring cards, or past due invoices.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  apply_billing_fix: {
    name: "apply_billing_fix",
    // "Requires customer confirmation" is TRUE (2026-09-02): apply_billing_fix
    // is in ALWAYS_ASK_SUPPORT_TOOLS, so every call freezes as an ask the
    // customer taps, at every stance. Credits are not offered here at all — a
    // concession on what the customer pays Eighty Chains is the founder's pricing
    // hard-stop, not a support fix (paxSupportNoPricing.test.ts).
    description: "Apply a common billing fix such as retrying a failed payment or updating payment method. Requires customer confirmation — the fix waits for the customer's tap before anything is applied.",
    parameters: {
      type: "object",
      properties: {
        fix_type: { 
          type: "string", 
          enum: ["retry_payment", "send_update_payment_link"],
          description: "Type of billing fix to apply" 
        },
        invoice_id: { type: "string", description: "Invoice ID for payment retry (if applicable)" },
        reason: { type: "string", description: "Reason for the billing fix" }
      },
      required: ["fix_type", "reason"]
    }
  },
  
  check_service_health: {
    name: "check_service_health",
    description: "Check the health status of external services (database, Stripe, OpenAI, etc.).",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  
  get_similar_resolutions: {
    name: "get_similar_resolutions",
    description: "Find similar past issues and their successful resolutions to inform your approach. Use this before trying to fix an issue to learn from past successes.",
    parameters: {
      type: "object",
      properties: {
        issue_keywords: { 
          type: "array", 
          items: { type: "string" },
          description: "Keywords from the current issue to match against past resolutions" 
        },
        issue_type: { 
          type: "string", 
          description: "Category of issue (billing, technical, data, ai, integration, etc.)" 
        }
      },
      required: ["issue_keywords"]
    }
  },
  
  query_user_data: {
    name: "query_user_data",
    description: "Query the customer's data directly to investigate issues. This is READ-ONLY and helps diagnose data-related problems without guessing. Use specific queries to find records, check relationships, and verify data integrity.",
    parameters: {
      type: "object",
      properties: {
        entity: { 
          type: "string", 
          enum: ["leads", "properties", "deals", "notes", "tasks", "campaigns", "payments", "team_members"],
          description: "Which entity type to query" 
        },
        query_type: {
          type: "string",
          enum: ["count", "recent", "by_id", "by_status", "search", "relationships"],
          description: "Type of query: count (totals), recent (latest records), by_id (specific record), by_status (filter by status), search (text search), relationships (check linked records)"
        },
        filters: {
          type: "object",
          description: "Optional filters: { id?: number, status?: string, search_term?: string, limit?: number, include_details?: boolean }",
          properties: {
            id: { type: "number" },
            status: { type: "string" },
            search_term: { type: "string" },
            limit: { type: "number" },
            include_details: { type: "boolean" }
          }
        }
      },
      required: ["entity", "query_type"]
    }
  },
  
  search_logs: {
    name: "search_logs",
    description: "Search application logs for errors, warnings, and events related to the customer's issue. Useful for finding error patterns, failed API calls, and debugging information.",
    parameters: {
      type: "object",
      properties: {
        log_type: {
          type: "string",
          enum: ["errors", "api_calls", "auth_events", "sync_events", "ai_operations", "all"],
          description: "Type of logs to search"
        },
        time_range: {
          type: "string",
          enum: ["1h", "6h", "24h", "7d"],
          description: "How far back to search"
        },
        search_pattern: {
          type: "string",
          description: "Optional text pattern to search for in logs"
        },
        severity: {
          type: "string",
          enum: ["error", "warn", "info", "all"],
          description: "Minimum severity level"
        }
      },
      required: ["log_type", "time_range"]
    }
  },
  
  get_user_activity: {
    name: "get_user_activity",
    description: "Get the customer's recent activity history including page visits, actions taken, and API calls. Helps understand what led up to the reported issue.",
    parameters: {
      type: "object",
      properties: {
        activity_type: {
          type: "string",
          enum: ["all", "data_changes", "ai_operations", "billing_events", "login_events"],
          description: "Type of activity to retrieve"
        },
        time_range: {
          type: "string",
          enum: ["1h", "6h", "24h", "7d"],
          description: "How far back to look"
        },
        limit: {
          type: "number",
          description: "Maximum number of activities to return (default: 20)"
        }
      },
      required: ["activity_type", "time_range"]
    }
  },
  
  estimate_resolution_confidence: {
    name: "estimate_resolution_confidence",
    description: "Estimate your confidence level in resolving this issue based on available information and past success rates. Use this to decide whether to attempt a fix or escalate.",
    parameters: {
      type: "object",
      properties: {
        issue_category: {
          type: "string",
          description: "Category of the issue (billing, technical, data, ai, integration, etc.)"
        },
        available_context: {
          type: "array",
          items: { type: "string" },
          description: "What context you have (e.g., 'error_logs', 'user_data', 'similar_resolutions', 'kb_articles')"
        },
        attempted_tools: {
          type: "array",
          items: { type: "string" },
          description: "Tools already used in this session"
        }
      },
      required: ["issue_category", "available_context"]
    }
  },
  
  get_troubleshooting_steps: {
    name: "get_troubleshooting_steps",
    description: "Get structured troubleshooting steps (decision tree) for a specific issue type. ALWAYS use this first when you identify the issue category to get the optimal diagnostic path. This returns a step-by-step guide with specific tools to use and conditions to check.",
    parameters: {
      type: "object",
      properties: {
        issue_type: {
          type: "string",
          enum: ["login_auth", "sync_refresh", "billing_payment", "missing_data", "ai_pax", "map_gis", "slow_performance", "export_import", "notifications", "permissions"],
          description: "The type of issue to get troubleshooting steps for"
        },
        user_reported_symptom: {
          type: "string",
          description: "Brief description of what the user reported to help tailor the steps"
        }
      },
      required: ["issue_type"]
    }
  },
  
  recall_user_memory: {
    name: "recall_user_memory",
    description: "Recall memories about this user from past support interactions. ALWAYS use this at the start of a conversation to remember: past issues, solutions tried, user preferences, and escalation history. This helps provide personalized support.",
    parameters: {
      type: "object",
      properties: {
        memory_types: {
          type: "array",
          items: { 
            type: "string", 
            enum: ["issue_history", "preference", "solution_tried", "escalation", "context", "all"]
          },
          description: "Types of memories to recall. Use 'all' for comprehensive recall."
        },
        limit: {
          type: "number",
          description: "Maximum number of memories to return (default: 10)"
        }
      },
      required: ["memory_types"]
    }
  },
  
  save_user_memory: {
    name: "save_user_memory",
    description: "Save important information about this user for future support sessions. Use this to remember: what issues they had, what solutions worked/failed, their preferences, and any escalation notes.",
    parameters: {
      type: "object",
      properties: {
        memory_type: {
          type: "string",
          enum: ["issue_history", "preference", "solution_tried", "escalation", "context"],
          description: "Type of memory to save"
        },
        key: {
          type: "string",
          description: "A descriptive key for this memory (e.g., 'billing_issue_jan_2024', 'prefers_email_contact')"
        },
        summary: {
          type: "string",
          description: "Brief summary of the memory"
        },
        details: {
          type: "object",
          description: "Additional structured details about the memory"
        },
        importance: {
          type: "number",
          description: "Importance level 1-10 (10=most important). Higher importance memories are prioritized in recall."
        },
        expires_in_days: {
          type: "number",
          description: "Optional: number of days until this memory expires. Leave empty for permanent memories."
        }
      },
      required: ["memory_type", "key", "summary"]
    }
  },
  
  // DELETED 2026-08-20 — invalidate_user_sessions, refresh_auth_tokens and
  // trigger_data_resync. All three wrote an activity_log row and returned a
  // message telling the customer the effect had happened: "All sessions ... have
  // been invalidated. The user will need to log in again", "OAuth tokens will be
  // automatically refreshed", "Successfully triggered resync ... Data will
  // refresh on next load". None of them touched a session store, a token store
  // or a cache — trigger_data_resync pushed invented cache NAMES
  // ("leads_cache", "dashboard_metrics") into a local array and logged those.
  //
  // Deleted rather than made to refuse, following ledger 39
  // (schedule_background_job): the capability does not exist anywhere, so there
  // is nothing to gate. A tool that refuses is right when the capability is real
  // and ungranted; a tool that reports a fictional effect is just a lie with a
  // schema. If session invalidation is genuinely wanted, wire it and bring the
  // tool back.

  
  reset_user_preferences: {
    name: "reset_user_preferences",
    description: "Reset user UI/display preferences to defaults. Useful when users report UI issues or want to start fresh.",
    parameters: {
      type: "object",
      properties: {
        preference_type: {
          type: "string",
          enum: ["dashboard", "notifications", "ai_settings", "all"],
          description: "Which preference category to reset"
        }
      },
      required: ["preference_type"]
    }
  },
  
  unlock_stuck_jobs: {
    name: "unlock_stuck_jobs",
    description: "Find this account's background jobs that have been running longer than a threshold. It reports them and does not restart them: a job that may still be running cannot be safely restarted from here, so stuck jobs go to a person.",
    parameters: {
      type: "object",
      properties: {
        job_type: {
          type: "string",
          enum: ["email", "webhook", "sync", "all"],
          description: "Type of jobs to look for"
        },
        older_than_minutes: {
          type: "number",
          description: "Only report jobs that have been running for longer than this many minutes. Default is 30."
        }
      },
      required: ["job_type"]
    }
  },

  // ─── Land Data Tools (free public APIs) ──────────────────────────────────
  lookup_flood_zone: {
    name: "lookup_flood_zone",
    description: "Look up FEMA flood zone for a property coordinate. Returns zone (e.g. Zone AE) and risk level (low/medium/high). Free FEMA NFHL API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number", description: "Decimal latitude (WGS84)" },
        longitude: { type: "number", description: "Decimal longitude (WGS84)" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_soil_data: {
    name: "lookup_soil_data",
    description: "Get USDA NRCS SSURGO soil type, drainage class, and hydrologic group for a coordinate. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_wetlands: {
    name: "lookup_wetlands",
    description: "Check USFWS National Wetlands Inventory for wetlands presence at a coordinate. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_demographics: {
    name: "lookup_demographics",
    description: "Get Census ACS 5-year estimates (population, median income, home value, unemployment) for the census tract at a coordinate. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
        state: { type: "string", description: "Two-letter state code (optional)" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_elevation: {
    name: "lookup_elevation",
    description: "Get precise elevation in feet and meters from USGS 3DEP National Elevation Dataset. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_climate: {
    name: "lookup_climate",
    description: "Get 30-year climate normals (1991-2020): avg high/low temps (°F) and annual precipitation (inches). Uses Open-Meteo ERA5 — free, no API key.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_agricultural_values: {
    name: "lookup_agricultural_values",
    description: "Get USDA farm real estate land values per acre at county, state, and national levels. Great for pricing land in agricultural areas. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
        state: { type: "string", description: "Two-letter state code" },
        county: { type: "string", description: "County name" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_land_cover: {
    name: "lookup_land_cover",
    description: "Get USGS NLCD 2021 land cover class (cropland, forest, wetland, developed, grassland, etc.) for a coordinate. Free ArcGIS REST API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_public_lands: {
    name: "lookup_public_lands",
    description: "Check if a coordinate is on BLM, NPS, or USFS managed land. Returns managing agency and unit name. Free API — no cost.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  enrich_property_coordinates: {
    name: "enrich_property_coordinates",
    description: "Run a full free-data enrichment on a lat/lng: flood zone, wetlands, soil, EPA TRI + FRS, infrastructure, hazards, demographics, public lands, transportation, water, elevation, climate, ag values, land cover, crop type (USDA CDL), and storm risk — all from free public APIs in one call.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number", description: "Decimal latitude (WGS84)" },
        longitude: { type: "number", description: "Decimal longitude (WGS84)" },
        state: { type: "string", description: "Two-letter state code (optional)" },
        county: { type: "string", description: "County name (optional)" },
        apn: { type: "string", description: "Assessor Parcel Number (optional)" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_cropland: {
    name: "lookup_cropland",
    description: "Identify the crop type at a coordinate using USDA NASS CropScape Cropland Data Layer (CDL) 2023. Returns crop code, crop name, and land use classification. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number", description: "Decimal latitude (WGS84)" },
        longitude: { type: "number", description: "Decimal longitude (WGS84)" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_epa_facilities: {
    name: "lookup_epa_facilities",
    description: "Find all EPA-registered facilities within 5 miles using EPA FRS — covers Superfund, Clean Air Act, Clean Water Act, RCRA hazardous waste, and more. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_storm_history: {
    name: "lookup_storm_history",
    description: "Get storm risk estimates (tornado, hurricane, hail) for a coordinate based on geographic NOAA patterns. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
        state: { type: "string", description: "Two-letter state abbreviation (optional)" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_plss: {
    name: "lookup_plss",
    description: "Look up the Public Land Survey System (PLSS) legal description for a coordinate using BLM CadNSDI. Returns section, township, range, and formatted legal description. Critical for rural land title research. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_watershed: {
    name: "lookup_watershed",
    description: "Get the NHD Plus watershed name and HUC-8/HUC-12 hydrologic unit codes for a coordinate using EPA WATERS. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_fema_nri: {
    name: "lookup_fema_nri",
    description: "Get official FEMA National Risk Index hazard ratings for a location — composite risk score plus ratings for riverine flood, hurricane, tornado, hail, wildfire, lightning, earthquake, and drought at county level. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  lookup_usda_clu: {
    name: "lookup_usda_clu",
    description: "Retrieve USDA FSA Common Land Unit (CLU) farm records for a coordinate — farm number, tract number, CLU ID, and officially calculated acreage. Free — no key required.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },

  geocode_address: {
    name: "geocode_address",
    description: "Convert a street address or place name to latitude/longitude using Nominatim (OpenStreetMap). Free — no API key needed.",
    parameters: {
      type: "object",
      properties: {
        address: { type: "string", description: "Street address, city, or place name" },
      },
      required: ["address"],
    },
  },

  reverse_geocode: {
    name: "reverse_geocode",
    description: "Convert lat/lng to a street address using Nominatim (OpenStreetMap). Free — no API key needed.",
    parameters: {
      type: "object",
      properties: {
        latitude: { type: "number" },
        longitude: { type: "number" },
      },
      required: ["latitude", "longitude"],
    },
  },
};

/**
 * Support tools that stay available while Pax is paused: read-only lookups,
 * diagnostics, drafts, the support system's own bookkeeping, and escalation
 * to a human. Everything NOT on this list is refused while paused — a new
 * tool added without classification is gated by default, and
 * paxPauseSupportGate.test.ts forces every case label in this file's switch
 * to be classified explicitly.
 *
 * Nested sub-switch labels (by_id, stripe, twilio, …) are included so the
 * test's flat case-label extraction stays simple; only top-level tool names
 * ever arrive as `toolName` at runtime.
 */
export const PAUSE_SAFE_SUPPORT_TOOLS: ReadonlySet<string> = new Set([
  "analyze_screenshot",
  "analyze_user_sentiment",
  "by_id",
  "by_status",
  "check_data_integrity",
  "check_external_service_status",
  "check_integration_health",
  "check_service_health",
  "count",
  "detect_bulk_issue",
  "detect_data_integrity_issues",
  "detect_onboarding_stuck",
  "diagnose_account",
  // Drafting stays available while paused, exactly like tools.ts — "Pax
  // will still draft and ask, it just won't act."
  "draft_customer_response",
  // A paused org must always be able to reach a person.
  "escalate_to_human",
  "estimate_resolution_confidence",
  "generate_tutorial",
  "geocode_address",
  "get_account_health_score",
  "get_account_summary",
  // PF-11 Slice 1b: the account/core read variants (chat twins in the
  // register) — read-only reads of this account, like get_account_summary.
  "get_credits_view",
  "quote_outbound_cost_view",
  "get_campaigns_view",
  "get_inbox_replies_view",
  "get_team_activity_view",
  "get_finance_summary_view",
  "get_plan_limits_view",
  "get_sending_identity_status_view",
  "get_product_facts_view",
  "get_dashboard_stats_view",
  "get_pipeline_summary_view",
  "get_system_context_view",
  // PF-11 Slice 1b batch 2: the rehab/flip read variants (chat twins in
  // the register) — read-only reads of this account's fix-and-flip records.
  "get_rehab_projects_view",
  "get_rehab_detail_view",
  "get_flip_analysis_view",
  "calculate_amortization_view",
  "calculate_roi_view",
  "calculate_payment_schedule_view",
  // PF-11 Slice 1b batch 4: the CRM leads read variants (chat twins in
  // the register) — read-only reads of this account's own lead records.
  "get_leads_view",
  "get_lead_details_view",
  "get_stale_leads_view",
  // PF-11 Slice 1b batch 5: the portfolio read variants (chat twins in
  // the register) — read-only reads of this account's properties, deals,
  // tasks and note cashflow.
  "get_properties_view",
  "get_property_details_view",
  "get_cashflow_summary_view",
  "get_deals_view",
  "get_tasks_view",
  "get_active_alerts",
  "get_best_resolution_approach",
  "get_billing_issues",
  "get_contextual_suggestions",
  "get_feature_walkthrough",
  "get_land_listing_view",
  "get_land_listings_view",
  "get_land_payoff_quote_view",
  "get_note_acquisitions_view",
  "get_note_acquisition_view",
  "get_note_delinquency_ladder_view",
  "get_note_workout_analysis_view",
  "get_note_origination_records_view",
  "get_creative_finance_decision_view",
  "structure_creative_finance_terms_view",
  "get_lease_ledger_view",
  "get_listing_paste_text_view",
  "get_parcel_passport_view",
  "get_lease_abstract_view",
  "get_lease_cam_status_view",
  "get_permit_gates_view",
  "get_subdivision_decision_view",
  "get_lot_pricing_view",
  "get_lease_rent_steps_view",
  "get_str_stays_view",
  "get_str_performance_view",
  "get_str_underwriting_decision_view",
  "get_note_delinquency_ladder_book",
  "get_notes_book",
  "get_payment_history",
  "get_rent_roll_view",
  "get_rental_leases_view",
  "get_rental_underwriting_view",
  "get_property_performance_view",
  "get_resolution_stats",
  "get_similar_resolutions",
  "get_subscription_details",
  "get_tax_certificate_clock_view",
  "get_tax_certificate_ledger_view",
  "get_tax_certificate_record",
  "get_tax_certificates_book",
  "get_troubleshooting_steps",
  "get_user_activity",
  "get_commission_summary_view",
  "get_agent_own_book_decision_view",
  "get_dual_agency_record_view",
  "get_wholesale_assignments_view",
  "get_wholesale_blasts_view",
  "get_wholesale_buy_box_view",
  "get_wholesale_buyer_matches_view",
  "get_wholesale_buyers_view",
  "get_wholesale_decision_view",
  "get_wholesale_disposition_packet_view",
  "get_wholesale_triage_view",
  // The support system's own bookkeeping — internal records of the
  // conversation, not automation acting on the customer's business.
  "learn_from_human_resolution",
  "log_resolution",
  "log_resolution_variant",
  "record_customer_feedback",
  "save_user_memory",
  "lookup_agricultural_values",
  "lookup_climate",
  "lookup_cropland",
  "lookup_demographics",
  "lookup_elevation",
  "lookup_epa_facilities",
  "lookup_fema_nri",
  "lookup_flood_zone",
  "lookup_land_cover",
  "lookup_plss",
  "lookup_public_lands",
  "lookup_soil_data",
  "lookup_storm_history",
  "lookup_usda_clu",
  "lookup_watershed",
  "lookup_wetlands",
  "predict_potential_issues",
  "predict_user_issues",
  "query_user_data",
  "recall_user_memory",
  "recent",
  "relationships",
  "reverse_geocode",
  "run_account_health_check",
  "search",
  "search_knowledge_base",
  "search_logs",
  "search_resolved_tickets",
  "suggest_next_steps",
  "trace_root_cause",
  // Reads the job queue and restarts nothing (2026-12-20): a diagnose read.
  "unlock_stuck_jobs",
]);

/**
 * The one sentence the support agent says when a credit is asked for. A
 * concession on what the customer pays Eighty Chains is the founder's pricing
 * hard-stop (CLAUDE.md DO-NOT-DO list; founder decision 8, 2026-09-02): it
 * is not a customer approval and not a model decision, so it is refused
 * before ANY gate — at every stance and every pause state — and routed to a
 * person. Nothing is written, nothing is asked.
 */
export const APPLY_CREDIT_REFUSAL =
  "A credit on your Eighty Chains bill isn't something Pax can apply or queue — a person will review this. " +
  "Nothing was changed on your account.";

/**
 * The sentence for a request to VOID one of the customer's Eighty Chains invoices.
 *
 * Voiding an invoice forgives what the customer owes Eighty Chains — a concession on
 * price exactly like a credit, and so the same founder-only hard-stop. Until
 * 2026-10-20 `cancel_pending_invoice` passed a model-supplied invoice_id
 * straight to `stripe.invoices.voidInvoice` with no check that the invoice
 * was even this customer's. It is now model-unreachable, like apply_credit.
 */
export const VOID_INVOICE_REFUSAL =
  "Cancelling an Eighty Chains invoice isn't something Pax can do or queue — a person will review this. " +
  "Nothing was changed on your account.";

/** True when a call asks to void an Eighty Chains invoice — the second model-unreachable billing fix. */
function asksToVoidInvoice(toolName: string, args: Record<string, any>): boolean {
  return toolName === "apply_billing_fix" && args?.fix_type === "cancel_pending_invoice";
}

/** True when a call is asking for the one billing fix the model may never reach. */
function asksForCredit(toolName: string, args: Record<string, any>): boolean {
  return toolName === "apply_billing_fix" && args?.fix_type === "apply_credit";
}

type SupportToolResult = { success: boolean; data?: any; error?: string; reachabilitySummary?: unknown; matchingTotal?: number; coverage?: string; refusal?: RefusalParts; requiredScope?: string };

/** "Cochise County" / " cochise " → "cochise", so a county filter matches how people type it.
 * PF-11 Slice 1b batch 4: a verbatim local copy of the tools.ts helper of the
 * same name — the support executor does not runtime-import the chat executor
 * module, and get_leads_view must normalize exactly as get_leads does. The
 * batch-4 suite pins the behaviour on the typed variants. */
function normalizeCountyName(v: unknown): string {
  return typeof v === "string" ? removeCountySuffix(v.trim().toLowerCase()).trim() : "";
}

const VIEWER_ROLE_RANK: Record<ViewerRole, number> = { viewer: 0, va: 1, member: 2, admin: 3, owner: 4 };

/**
 * Who a support tool is answering, for team-roster projection: the user the
 * call acts for, at the LEAST privileged role of everyone the call answers to
 * (`userId` and, when set, `alsoRequireUserId`). An unidentified caller, or a
 * role that cannot be resolved, gets the least-privileged view.
 */
async function supportTeamViewer(
  org: Organization,
  options?: ExecuteToolOptions,
): Promise<{ userId: string; role: ViewerRole }> {
  const ids = [options?.userId, options?.alsoRequireUserId].filter((x): x is string => typeof x === "string" && x.length > 0);
  if (ids.length === 0) return { userId: "", role: "viewer" };
  let role: ViewerRole = "owner";
  for (const id of ids) {
    let r: ViewerRole = "viewer";
    try {
      const context = await getUserPermissionContext({ id }, org);
      r = context ? (context.role as ViewerRole) : org.ownerId === id ? "owner" : "viewer";
    } catch (err) {
      logger.warn("[support-agent] role lookup failed; serving the least-privileged team view", {
        orgId: org.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if ((VIEWER_ROLE_RANK[r] ?? 0) < VIEWER_ROLE_RANK[role]) role = r;
  }
  return { userId: ids[0], role };
}

export async function executeSupportTool(
  toolName: string,
  args: Record<string, any>,
  org: Organization,
  ticketId?: number,
  options?: ExecuteToolOptions
): Promise<SupportToolResult> {
  try {
    // ── Pricing hard-stop — before any gate ───────────────────────────────
    if (asksForCredit(toolName, args)) {
      logger.warn("[executeSupportTool] Refused apply_credit — pricing hard-stop, routed to a person", {
        orgId: org.id,
        metadata: { ticketId: ticketId ?? null },
      });
      return { success: false as const, error: APPLY_CREDIT_REFUSAL };
    }
    if (asksToVoidInvoice(toolName, args)) {
      logger.warn("[executeSupportTool] Refused cancel_pending_invoice — pricing hard-stop, routed to a person", {
        orgId: org.id,
        metadata: { ticketId: ticketId ?? null },
      });
      return { success: false as const, error: VOID_INVOICE_REFUSAL };
    }

    const trustedApproval = options?.trustedApproval === true;
    const origin = options?.origin ?? "support";
    const pauseSafe = PAUSE_SAFE_SUPPORT_TOOLS.has(toolName);

    // ── The ticket must belong to the caller's organization ───────────────
    // Three cases on this switch read or WRITE `support_tickets` keyed on
    // nothing but the `ticketId` parameter — `update_ticket_status`,
    // `draft_customer_response` and `record_customer_feedback`. The function
    // takes an `org`, so it looks scoped; it was not.
    //
    // Nothing was live: all three call sites happen to check first. But that
    // is a property of the CALLERS, and this function is the confused-deputy
    // chokepoint — a model drives it, and a fourth caller that forgets is a
    // cross-tenant write to a paying customer's ticket. The check belongs
    // here, where it cannot be forgotten, exactly like the permission ladder
    // below it.
    //
    // Founders keep cross-org access, which is the rule the pax-resolve route
    // already applies (`ticket.organizationId !== org.id && !org.isFounder`);
    // this states it once instead of once per door. One primary-key read per
    // invocation, against a model call.
    if (typeof ticketId === "number" && !org.isFounder) {
      const [owner] = await db
        .select({ organizationId: supportTickets.organizationId })
        .from(supportTickets)
        .where(eq(supportTickets.id, ticketId))
        .limit(1);
      if (!owner || owner.organizationId !== org.id) {
        logger.warn("[executeSupportTool] Refused — ticket belongs to another organization", {
          orgId: org.id,
          metadata: { toolName, ticketId, ticketOrgId: owner?.organizationId ?? null },
        });
        return toolRefusal({
          what: `Nothing was run for ticket #${ticketId}`,
          why: "That ticket is not in this account's support history",
          unlock: "Use a ticket number from this account's own support history",
        });
      }
    }

    // ── The org's Pax controls — ONE read per invocation (spec §4.2, §4.3) ─
    // This switch is a dispatch path a model drives while talking to a
    // paying customer — the population blind spot CLAUDE.md documents. It
    // reads the SAME controls executeTool reads, through the same reader,
    // failing CLOSED. Skipped for the two cases the controls never gate:
    // pause-safe tools (read-only lookups, drafts, the support system's own
    // bookkeeping, escalation to a human — pausing the machine must never
    // block reaching a person) and the human-approved replay.
    //
    // PX-3: judged on the EFFECTIVE controls — the org's rails and limits
    // narrowed by the calling member's own override, exactly as executeTool does
    // (an unidentified caller acts under the org's own grant, unchanged).
    const orgControls: PaxControlsState | null =
      !pauseSafe && !trustedApproval ? await getPaxControls(org.id) : null;
    const controls: PaxControlsState | null = orgControls
      ? effectiveControlsForMember(orgControls, options?.userId)
      : null;

    // A failed read is not a stance: nothing proceeds, not even as an ask.
    if (controls?.checkFailed) {
      logger.warn("[executeSupportTool] Refused — Pax controls could not be verified (failing closed)", {
        orgId: org.id,
        metadata: { toolName, origin, ticketId: ticketId ?? null },
      });
      return { success: false, error: paxControlsRefusalMessage(controls) };
    }

    // ── The approval kernel, support half (spec §4.3) ─────────────────────
    // What requires a tap here:
    //   - ALWAYS_ASK_SUPPORT_TOOLS (billing fixes, Stripe resync, preference
    //     resets, bulk / common-issue fixes) at EVERY stance — so "Requires
    //     customer confirmation" in the tool description is true;
    //   - at "Ask before everything", every non-pause-safe case.
    // The frozen row replays through executeSupportTool with
    // { trustedApproval: true } after the customer taps (paxAskExecutors).
    //
    // Per-capability rails (PX-2): the SAME decision executeTool consults
    // (server/services/paxRails.ts). A rail only narrows — it can never lift a
    // tool out of ALWAYS_ASK_SUPPORT_TOOLS or past the stance.
    const railDecision = controls ? decidePaxCall(controls, toolName) : null;
    if (railDecision?.kind === "refuse" && railDecision.why === "rail_watch") {
      logger.info("[executeSupportTool] Refused — the rail for this kind of change is on Watch", {
        orgId: org.id,
        metadata: { toolName, origin, ticketId: ticketId ?? null },
      });
      return { success: false, error: paxRailWatchRefusalMessage(toolName) };
    }
    const requiresAsk =
      ALWAYS_ASK_SUPPORT_TOOLS.has(toolName) ||
      (controls?.stance === "ask_before_everything" && !pauseSafe) ||
      railDecision?.kind === "ask" ||
      railDecision?.kind === "draft";
    if (requiresAsk && !trustedApproval) {
      // PX-3 — the daily asks cap, immediately before an ask is parked. Support
      // fixes are not send-priced (sendPricing.paxSendCost names no support
      // tool), so only the asks cap applies on this switch.
      if (controls) {
        const askLimit = await checkPaxLimit({
          orgId: org.id,
          limits: controls.limits,
          toolName,
          args,
          stage: "ask",
          timezone: controls.timezone,
        });
        if (!askLimit.allowed) {
          await recordPaxLimitDenied({
            orgId: org.id,
            toolName,
            verdict: askLimit,
            origin,
            stance: controls.stance,
            userId: options?.userId ?? null,
          });
          return { success: false, error: paxLimitRefusalMessage(askLimit.kind) };
        }
      }
      const pending = await proposePendingAction({
        organizationId: org.id,
        toolName,
        args,
        createdByUserId: options?.userId ?? null,
        origin,
        sourceRef: typeof ticketId === "number" ? { ticketId } : null,
        reason: typeof args.reason === "string" && args.reason.length > 0 ? args.reason : null,
      });
      return { success: true, data: pendingActionArtifact(pending) };
    }

    // ── Pax pause gate (2026-09-01) ──────────────────────────────────────
    // Tools NOT on the PAUSE_SAFE allowlist are refused while paused, so a
    // new tool added without classification is gated by default (fail
    // closed). After the kernel, like tools.ts: an always-ask fix has already
    // been frozen as an ask above — asks keep accumulating while paused.
    if (controls?.paused) {
      logger.info(
        "[executeSupportTool] Refused side-effecting support tool — Pax is paused for this org",
        {
          orgId: org.id,
          metadata: {
            toolName,
            origin,
            pausedUntil: controls.pausedUntil?.toISOString() ?? null,
          },
        },
      );
      return { success: false, error: paxControlsRefusalMessage(controls) };
    }

    // ── The permission ladder, on THIS switch too (2026-09-04) ────────────
    // tools.ts gates every intent on the scope it declares, and its comment
    // says why: the REST door for an operation could require a permission
    // while the Pax door for the SAME operation required nothing, and a
    // member could reach it by typing a sentence. That gate was installed on
    // ONE dispatch switch. This is the other one — and it is reachable by any
    // authenticated org member through POST /api/support/tickets/:id/
    // pax-resolve, which runs the ticket end-to-end through the resolver.
    //
    // Pax resolving a ticket acts ON BEHALF OF the person who filed it, so
    // the ladder is checked against THAT person: the resolver passes the
    // ticket's userId. Pax must never be able to do more for someone than
    // they could do themselves.
    //
    // Read-only tools (the pause-safe set) are ungated. A side-effecting tool
    // with NO declared scope is REFUSED, so adding a case without classifying
    // it fails closed rather than shipping ungated.
    if (!pauseSafe) {
      const declaredScope = supportScopeFor(toolName);
      if (!declaredScope) {
        logger.warn("[executeSupportTool] Refused — side-effecting tool with no declared scope", {
          orgId: org.id,
          metadata: { toolName, ticketId: ticketId ?? null },
        });
        return { success: false, error: undeclaredSupportScopeMessage(toolName) };
      }
      // The ladder is checked against EVERY human this action is attributed
      // to, and it is an intersection, not a choice. `userId` is the person
      // the work is done for — the ticket's author, so Pax cannot exceed what
      // they could do themselves. `alsoRequireUserId` is the person who ASKED
      // for it, which on the resolve endpoint is a different human: that route
      // authorises the organization and nothing else, and `/api/support/` is
      // exempt from the viewer read-only gate, so without this a read-only
      // viewer could resolve a ticket the OWNER filed and borrow the owner's
      // financial and settings authority through it.
      const subjects = [options?.userId ?? null, options?.alsoRequireUserId ?? null].filter(
        (id, i, all) => id != null && all.indexOf(id) === i,
      ) as string[];
      // No identified human at all is not "allow" — userHasScope returns false
      // for a null caller, and an empty list must behave the same way.
      const permitted =
        subjects.length > 0 &&
        (
          await Promise.all(
            subjects.map((id) =>
              userHasScope({ id: org.id, ownerId: org.ownerId ?? null }, id, declaredScope),
            ),
          )
        ).every(Boolean);
      if (!permitted) {
        logger.warn("[executeSupportTool] Refused — caller lacks the tool's declared scope", {
          orgId: org.id,
          metadata: { toolName, declaredScope, subjectCount: subjects.length },
        });
        return { success: false, error: supportScopeRefusalMessage(toolName, declaredScope), requiredScope: declaredScope };
      }
    }

    // ── Dispatch, then the receipt (spec §4.7) ─────────────────────────────
    // Same shape as executeTool: the switch runs inside a closure so one
    // post-dispatch hook sees every case's result and writes the generic
    // receipt — only on success, only when the case did not, never on the
    // human-approved replay (the executor writes that one).
    let receiptWritten = false;
    const outcome: SupportToolResult = await (async (): Promise<SupportToolResult> => {
    switch (toolName) {
      case "search_knowledge_base": {
        const { query, category } = args;
        
        const conditions = [eq(knowledgeBaseArticles.isPublished, true)];
        if (category) {
          conditions.push(eq(knowledgeBaseArticles.category, category));
        }
        
        const articles = await db.select()
          .from(knowledgeBaseArticles)
          .where(and(...conditions))
          .limit(10);
        
        const queryLower = query.toLowerCase();
        const scored = articles.map(article => {
          let score = 0;
          if (article.title.toLowerCase().includes(queryLower)) score += 10;
          if (article.summary?.toLowerCase().includes(queryLower)) score += 5;
          const keywords = (article.keywords as string[] || []);
          keywords.forEach(kw => {
            if (queryLower.includes(kw.toLowerCase())) score += 3;
          });
          const relatedIssues = (article.relatedIssues as string[] || []);
          relatedIssues.forEach(issue => {
            if (queryLower.includes(issue.toLowerCase())) score += 5;
          });
          return { article, score };
        });
        
        const results = scored
          .filter(s => s.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5)
          .map(s => ({
            id: s.article.id,
            title: s.article.title,
            summary: s.article.summary,
            category: s.article.category,
            canAutoFix: s.article.canAutoFix,
            relevanceScore: s.score
          }));
        
        return { success: true, data: { articles: results, totalFound: results.length } };
      }
      
      case "diagnose_account": {
        const { check_type } = args;
        const issues: string[] = [];
        const recommendations: string[] = [];
        
        if (check_type === "full" || check_type === "subscription") {
          if (!org.stripeCustomerId) {
            issues.push("No payment method configured");
            recommendations.push("Set up billing to unlock premium features");
          }
          if (org.subscriptionStatus !== "active" && org.subscriptionTier !== "free") {
            issues.push(`Subscription status is ${org.subscriptionStatus}`);
            recommendations.push("Check payment method and resolve any billing issues");
          }
          const credits = parseFloat(org.creditBalance || "0");
          if (credits < 100 && !org.isFounder) {
            issues.push(`Low credit balance: $${(credits / 100).toFixed(2)}`);
            recommendations.push("Add credits to continue using AI features");
          }
        }
        
        if (check_type === "full" || check_type === "data_integrity") {
          const leadCount = await db.select({ count: sql<number>`count(*)` })
            .from(leads)
            .where(and(eq(leads.organizationId, org.id), isNull(leads.deletedAt)));
          const propertyCount = await db.select({ count: sql<number>`count(*)` })
            .from(properties)
            .where(eq(properties.organizationId, org.id));
          
          if (leadCount[0].count === 0) {
            recommendations.push("No leads in CRM - import leads to get started");
          }
          if (propertyCount[0].count === 0) {
            recommendations.push("No properties in inventory - add properties to track deals");
          }
        }
        
        if (check_type === "full" || check_type === "permissions") {
          const settings = org.settings as any || {};
          if (!settings.aiSettings) {
            recommendations.push("AI settings not configured - customize your AI experience");
          }
        }
        
        return {
          success: true,
          data: {
            checkType: check_type,
            issuesFound: issues.length,
            issues,
            recommendations,
            accountHealth: issues.length === 0 ? "healthy" : issues.length < 3 ? "needs_attention" : "critical"
          }
        };
      }
      
      case "check_data_integrity": {
        const { module } = args;
        const issues: Array<{ module: string; issue: string; count: number; canAutoFix: boolean }> = [];
        
        if (module === "all" || module === "leads") {
          const leadsWithNoName = await db.select({ count: sql<number>`count(*)` })
            .from(leads)
            .where(and(
              eq(leads.organizationId, org.id),
              or(eq(leads.firstName, ""), sql`${leads.firstName} IS NULL`),
              isNull(leads.deletedAt),
            ));
          if (leadsWithNoName[0].count > 0) {
            issues.push({
              module: "leads",
              issue: "Leads with missing names",
              count: leadsWithNoName[0].count,
              canAutoFix: false
            });
          }
        }
        
        if (module === "all" || module === "properties") {
          const propertiesNoAPN = await db.select({ count: sql<number>`count(*)` })
            .from(properties)
            .where(and(
              eq(properties.organizationId, org.id),
              or(eq(properties.apn, ""), sql`${properties.apn} IS NULL`)
            ));
          if (propertiesNoAPN[0].count > 0) {
            issues.push({
              module: "properties",
              issue: "Properties missing APN",
              count: propertiesNoAPN[0].count,
              canAutoFix: false
            });
          }
        }
        
        if (module === "all" || module === "deals") {
          const dealsNoProperty = await db.select({ count: sql<number>`count(*)` })
            .from(deals)
            .where(and(
              eq(deals.organizationId, org.id),
              sql`${deals.propertyId} IS NULL`
            ));
          if (dealsNoProperty[0].count > 0) {
            issues.push({
              module: "deals",
              issue: "Deals not linked to properties",
              count: dealsNoProperty[0].count,
              canAutoFix: false
            });
          }
        }
        
        // Moved here 2026-08-20 from repair_orphaned_records, which surveyed
        // this and then DELETED the rows it found. Unlike the three checks
        // above, this predicate is not vacuous: `tasks.entityId` is nullable and
        // the entity it points at can genuinely be gone. Read-only and
        // org-scoped, like everything else in this handler.
        if (module === "all" || module === "tasks") {
          const orphanedTasks = await db.select({ count: sql<number>`count(*)` })
            .from(tasks)
            .where(and(
              eq(tasks.organizationId, org.id),
              sql`${tasks.entityId} IS NOT NULL`,
              sql`${tasks.entityType} IS NOT NULL`,
              sql`NOT EXISTS (
                SELECT 1 FROM leads WHERE leads.id = ${tasks.entityId} AND ${tasks.entityType} = 'lead'
                UNION
                SELECT 1 FROM properties WHERE properties.id = ${tasks.entityId} AND ${tasks.entityType} = 'property'
                UNION
                SELECT 1 FROM deals WHERE deals.id = ${tasks.entityId} AND ${tasks.entityType} = 'deal'
              )`
            ));
          if (orphanedTasks[0].count > 0) {
            issues.push({
              module: "tasks",
              issue: "Tasks linked to an entity that no longer exists",
              count: orphanedTasks[0].count,
              canAutoFix: false
            });
          }
        }
        
        return {
          success: true,
          data: {
            modulesChecked: module === "all" ? ["leads", "properties", "deals", "tasks"] : [module],
            issuesFound: issues.length,
            issues,
            overallStatus: issues.length === 0 ? "clean" : "issues_found"
          }
        };
      }
      
      case "fix_common_issue": {
        const { issue_type, confirm } = args;
        
        if (!confirm) {
          return toolRefusal({ what: "The fix was not applied", why: "It changes your account, so it needs your go-ahead first", unlock: "Say yes to apply it, and I will run it" });
        }
        
        let fixResult = { applied: false, description: "" };
        
        switch (issue_type) {
          case "reset_onboarding":
            await db.update(organizations)
              .set({ 
                onboardingCompleted: false, 
                onboardingStep: 0,
                onboardingData: null 
              })
              .where(eq(organizations.id, org.id));
            fixResult = { applied: true, description: "Onboarding wizard has been reset. Customer can restart the setup process." };
            break;
            
          // recalculate_credit_balance DELETED 2026-08-20. It set
          // `applied: true` with the description "Credit balance has been
          // recalculated from transaction history" and executed no statement at
          // all — while every sibling branch in this switch performs a real
          // update. An unrecognised fix now falls through to the default below
          // rather than reporting success.
          
          case "reset_notification_preferences":
            await db.update(organizations)
              .set({ 
                settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{notificationsConfigured}', 'false')` 
              })
              .where(eq(organizations.id, org.id));
            fixResult = { applied: true, description: "Notification preferences have been reset to defaults." };
            break;
            
          case "reset_ai_settings":
            await db.update(organizations)
              .set({ 
                settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{aiSettings}', '{"responseStyle":"balanced","autoSuggestions":true}')` 
              })
              .where(eq(organizations.id, org.id));
            fixResult = { applied: true, description: "AI settings have been reset to defaults." };
            break;
            
          default:
            return toolRefusal({ what: "That fix was not applied", why: "It is not one of the fixes I can run myself", unlock: "Reply here and a person on our team will look at it" });
        }
        
        return { success: true, data: fixResult };
      }
      
      case "get_account_summary": {
        const [leadCount] = await db.select({ count: sql<number>`count(*)` })
          .from(leads).where(and(eq(leads.organizationId, org.id), isNull(leads.deletedAt)));
        const [propertyCount] = await db.select({ count: sql<number>`count(*)` })
          .from(properties).where(eq(properties.organizationId, org.id));
        const [dealCount] = await db.select({ count: sql<number>`count(*)` })
          .from(deals).where(eq(deals.organizationId, org.id));
        const [taskCount] = await db.select({ count: sql<number>`count(*)` })
          .from(tasks).where(and(eq(tasks.organizationId, org.id), eq(tasks.status, "pending")));
        
        return {
          success: true,
          data: {
            organization: {
              name: org.name,
              tier: org.subscriptionTier,
              status: org.subscriptionStatus,
              isFounder: org.isFounder,
              creditBalance: org.creditBalance
            },
            usage: {
              totalLeads: leadCount.count,
              totalProperties: propertyCount.count,
              totalDeals: dealCount.count,
              pendingTasks: taskCount.count
            },
            settings: {
              onboardingCompleted: org.onboardingCompleted,
              onboardingStep: org.onboardingStep
            }
          }
        };
      }
      
      case "get_credits_view": {
        // PF-11 Slice 1b: the support path's credits read — the SAME
        // org-pinned unit the chat path's get_credits delegates to.
        // Read-only.
        const { readCreditsForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readCreditsForPax(org.id, { limit: args.limit }) };
      }

      case "quote_outbound_cost_view": {
        // PF-11 Slice 1b: a send-cost QUOTE, same shared pricing unit as
        // the chat path's quote_outbound_cost. A quote only — nothing is
        // sent and nothing is charged on this path or the chat path.
        const { quoteOutboundSend } = await import("../services/sendPricing");
        const { readSendRails } = await import("../services/paxAccountReads");
        const channel = String(args.channel ?? "");
        if (!["postcard", "letter", "email", "sms", "mms"].includes(channel)) {
          return toolRefusal({ what: "No price was quoted", why: "That is not a way Eighty Chains sends", unlock: "Ask for a postcard, a letter, an email, a text, or a picture text" });
        }
        const rails = await readSendRails(org.id);
        const quote = quoteOutboundSend({
          channel: channel as "postcard" | "letter" | "email" | "sms" | "mms",
          recipients: Number(args.recipients),
          pieceType: typeof args.piece_type === "string" ? args.piece_type : null,
          rails,
        });
        return { success: true, data: quote };
      }

      case "get_campaigns_view": {
        // PF-11 Slice 1b: this account's campaigns, same org-pinned unit
        // as the chat path's get_campaigns. Read-only.
        const { readCampaignsForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readCampaignsForPax(org.id, { status: args.status, limit: args.limit }) };
      }

      case "get_inbox_replies_view": {
        // PF-11 Slice 1b: recent inbox replies, same org-pinned unit as
        // the chat path's get_inbox_replies. Read-only — replying stays
        // off this path.
        const { readInboxRepliesForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readInboxRepliesForPax(org.id, { days: args.days, limit: args.limit }) };
      }

      case "get_team_activity_view": {
        // PF-11 Slice 1b: team list + activity, same org-pinned unit as
        // the chat path's get_team_activity (the caller's own user id is
        // the org owner's, exactly as the chat path passes it). Read-only.
        const { readTeamActivityForPax } = await import("../services/paxAccountReads");
        return {
          success: true,
          data: await readTeamActivityForPax(org.id, { days: args.days, role: args.role, ownerUserId: org.ownerId ?? null }),
        };
      }

      case "get_finance_summary_view": {
        // PF-11 Slice 1b: the recorded finance summary, same org-pinned
        // unit as the chat path's get_finance_summary. Read-only.
        const { readFinanceSummaryForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readFinanceSummaryForPax(org.id, { period: args.period }) };
      }

      case "get_plan_limits_view": {
        // PF-11 Slice 1b: plan caps and usage, same org-pinned unit as
        // the chat path's get_plan_limits. Read-only.
        const { readPlanLimitsForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readPlanLimitsForPax(org.id) };
      }

      case "get_sending_identity_status_view": {
        // PF-11 Slice 1b: sending-identity status, same org-pinned unit
        // as the chat path's get_sending_identity_status. Read-only.
        const { readSendingIdentityForPax } = await import("../services/paxAccountReads");
        return { success: true, data: await readSendingIdentityForPax(org.id, org.subscriptionTier ?? null) };
      }

      case "get_product_facts_view": {
        // PF-11 Slice 1b: the authoritative product facts, same unit as
        // the chat path's get_product_facts. Read-only.
        const { getPaxProductFacts } = await import("../services/paxProductFacts");
        return { success: true, data: await getPaxProductFacts(typeof args.topic === "string" ? args.topic : null) };
      }

      case "get_dashboard_stats_view": {
        // PF-11 Slice 1b: dashboard metrics, the same storage read the
        // chat path's get_dashboard_stats performs, org-scoped. Read-only.
        const stats = await storage.getDashboardStats(org.id);
        return { success: true, data: stats };
      }

      case "get_pipeline_summary_view": {
        // PF-11 Slice 1b: pipeline counts counted in SQL over every lead
        // (the same whole-book unit the chat path's get_pipeline_summary
        // uses — never a capped list length). Read-only.
        const { leadCountsByStatusAndType } = await import("../storage/bookAggregates");
        return { success: true, data: await leadCountsByStatusAndType(org.id) };
      }

      case "get_system_context_view": {
        // PF-11 Slice 1b: the system-context overview, same shared unit
        // as the chat path's get_system_context. Read-only.
        const { getSystemContext, formatContextForAI } = await import("../services/aiContextAggregator");
        const context = await getSystemContext(org.id);
        const formatted = formatContextForAI(context);
        return { success: true, data: { summary: formatted, raw: context } };
      }

      case "get_rehab_projects_view": {
        // PF-11 Slice 1b batch 2: the support path's rehab-projects read
        // — the SAME org-pinned unit the chat path's get_rehab_projects
        // delegates to. Read-only.
        const { paxGetRehabProjects, flipOutcomeToResult } = await import("./flipTools");
        return flipOutcomeToResult(await paxGetRehabProjects(org.id, { status: args.status }));
      }

      case "get_rehab_detail_view": {
        // PF-11 Slice 1b batch 2: one rehab in full — the SAME org-pinned
        // unit the chat path's get_rehab_detail delegates to. Read-only.
        const { paxGetRehabDetail, flipOutcomeToResult } = await import("./flipTools");
        return flipOutcomeToResult(await paxGetRehabDetail(org.id, args.rehab_id));
      }

      case "get_flip_analysis_view": {
        // PF-11 Slice 1b batch 2: the recorded flip analysis — the SAME
        // org-pinned unit the chat path's get_flip_analysis delegates to.
        // Read-only.
        const { paxGetFlipAnalysis, flipOutcomeToResult } = await import("./flipTools");
        return flipOutcomeToResult(await paxGetFlipAnalysis(org.id, { property_id: args.property_id, rehab_id: args.rehab_id }));
      }

      case "calculate_amortization_view": {
        // PF-11 Slice 1b batch 3: the amortization calculation — the same
        // pure computation the chat path's calculate_amortization performs.
        // Argument-only math: it reads nothing from the account and
        // records nothing. Read-only.
        const { principal, annual_rate, term_months, down_payment = 0 } = args;
        const loanAmount = principal - down_payment;
        const monthlyRate = annual_rate / 100 / 12;

        let amortData: Record<string, number>;
        if (monthlyRate === 0) {
          const payment = loanAmount / term_months;
          amortData = {
            loanAmount,
            monthlyPayment: Math.round(payment * 100) / 100,
            totalPayments: Math.round(loanAmount * 100) / 100,
            totalInterest: 0,
            effectiveRate: 0,
            termMonths: term_months
          };
        } else {
          const payment = loanAmount * (monthlyRate * Math.pow(1 + monthlyRate, term_months))
                         / (Math.pow(1 + monthlyRate, term_months) - 1);
          const totalPayments = payment * term_months;
          const totalInterest = totalPayments - loanAmount;
          amortData = {
            loanAmount,
            monthlyPayment: Math.round(payment * 100) / 100,
            totalPayments: Math.round(totalPayments * 100) / 100,
            totalInterest: Math.round(totalInterest * 100) / 100,
            effectiveRate: annual_rate,
            termMonths: term_months
          };
        }

        const amortValidation = validateAtlasOutput(AtlasOutputType.AMORTIZATION_SCHEDULE, {
          loanAmount: amortData.loanAmount,
          interestRate: amortData.effectiveRate,
          termMonths: amortData.termMonths,
          monthlyPayment: amortData.monthlyPayment,
        });
        if (!amortValidation.valid) {
          logger.warn("[calculate_amortization] Validation failed", { metadata: { errors: amortValidation.errors } });
          return toolRefusal({ what: "The payment schedule was not worked out", why: "The loan amount, rate or term given do not add up to a schedule that checks out", unlock: "Check the principal, the yearly rate and the number of months, then ask again" });
        }
        if (amortValidation.warnings.length > 0) {
          logger.warn("[calculate_amortization] Validation warnings", { metadata: { warnings: amortValidation.warnings } });
        }

        return { success: true, data: amortData };
      }

      case "calculate_roi_view": {
        // PF-11 Slice 1b batch 3: the ROI calculation — the same pure
        // computation the chat path's calculate_roi performs.
        // Argument-only math: it reads nothing from the account and
        // records nothing. Read-only.
        const { purchase_price, estimated_sale_price, holding_costs = 0, improvement_costs = 0, holding_months = 6 } = args;

        const totalInvestment = purchase_price + improvement_costs + (holding_costs * holding_months);
        const profit = estimated_sale_price - totalInvestment;
        const roi = (profit / totalInvestment) * 100;
        const annualizedRoi = (roi / holding_months) * 12;
        const cashOnCash = (profit / purchase_price) * 100;

        const roiData = {
          purchasePrice: purchase_price,
          estimatedSalePrice: estimated_sale_price,
          totalInvestment: Math.round(totalInvestment * 100) / 100,
          profit: Math.round(profit * 100) / 100,
          roiPercent: Math.round(roi * 100) / 100,
          annualizedRoiPercent: Math.round(annualizedRoi * 100) / 100,
          cashOnCashPercent: Math.round(cashOnCash * 100) / 100,
          holdingMonths: holding_months,
          holdingCostsTotal: holding_costs * holding_months,
          improvementCosts: improvement_costs,
        };

        const roiValidation = validateAtlasOutput(AtlasOutputType.ROI_ANALYSIS, {
          purchasePrice: roiData.purchasePrice,
          salePrice: roiData.estimatedSalePrice,
          holdingCosts: roiData.holdingCostsTotal + roiData.improvementCosts,
          grossProfit: roiData.estimatedSalePrice - roiData.purchasePrice,
          netProfit: roiData.profit,
          roiPercent: roiData.roiPercent,
          annualizedRoi: roiData.annualizedRoiPercent,
        });
        if (!roiValidation.valid) {
          logger.warn("[calculate_roi] Validation failed", { metadata: { errors: roiValidation.errors } });
          return toolRefusal({ what: "The return was not worked out", why: "The figures given do not add up to a return that checks out", unlock: "Check the purchase price, costs and sale price, then ask again" });
        }
        if (roiValidation.warnings.length > 0) {
          logger.warn("[calculate_roi] Validation warnings", { metadata: { warnings: roiValidation.warnings } });
        }

        return { success: true, data: roiData };
      }

      case "calculate_payment_schedule_view": {
        // PF-11 Slice 1b batch 3: the payment-schedule calculation — the
        // same pure computation the chat path's calculate_payment_schedule
        // performs. Argument-only math: it reads nothing from the account
        // and records nothing. Read-only.
        const { principal, interest_rate, term_months, down_payment = 0 } = args;
        const loanAmount = principal - down_payment;
        const monthlyRate = interest_rate / 100 / 12;

        let monthlyPayment: number;
        let totalInterest: number;

        if (monthlyRate === 0) {
          monthlyPayment = loanAmount / term_months;
          totalInterest = 0;
        } else {
          monthlyPayment = loanAmount * (monthlyRate * Math.pow(1 + monthlyRate, term_months))
                         / (Math.pow(1 + monthlyRate, term_months) - 1);
          totalInterest = (monthlyPayment * term_months) - loanAmount;
        }

        const schedule: Array<{ month: number; payment: number; principal: number; interest: number; balance: number }> = [];
        let balance = loanAmount;

        for (let month = 1; month <= Math.min(term_months, 12); month++) {
          const interestPayment = balance * monthlyRate;
          const principalPayment = monthlyPayment - interestPayment;
          balance -= principalPayment;
          schedule.push({
            month,
            payment: Math.round(monthlyPayment * 100) / 100,
            principal: Math.round(principalPayment * 100) / 100,
            interest: Math.round(interestPayment * 100) / 100,
            balance: Math.round(Math.max(0, balance) * 100) / 100,
          });
        }

        const scheduleData = {
          loanAmount: Math.round(loanAmount * 100) / 100,
          downPayment: down_payment,
          monthlyPayment: Math.round(monthlyPayment * 100) / 100,
          totalPayments: Math.round(monthlyPayment * term_months * 100) / 100,
          totalInterest: Math.round(totalInterest * 100) / 100,
          interestRate: interest_rate,
          termMonths: term_months,
          firstYearSchedule: schedule,
        };

        const scheduleValidation = validateAtlasOutput(AtlasOutputType.AMORTIZATION_SCHEDULE, {
          loanAmount: scheduleData.loanAmount,
          interestRate: scheduleData.interestRate,
          termMonths: scheduleData.termMonths,
          monthlyPayment: scheduleData.monthlyPayment,
          schedule: scheduleData.firstYearSchedule,
        });
        if (!scheduleValidation.valid) {
          logger.warn("[calculate_payment_schedule] Validation failed", { metadata: { errors: scheduleValidation.errors } });
          return toolRefusal({ what: "The payment schedule was not worked out", why: "The loan terms given do not add up to a schedule that checks out", unlock: "Check the principal, the yearly rate and the number of months, then ask again" });
        }
        if (scheduleValidation.warnings.length > 0) {
          logger.warn("[calculate_payment_schedule] Validation warnings", { metadata: { warnings: scheduleValidation.warnings } });
        }

        return { success: true, data: scheduleData };
      }

      case "get_leads_view": {
        // PF-11 Slice 1b batch 4: this account's CRM leads — the SAME read
        // the chat path's get_leads performs (same filters, same projection,
        // same reachability), under a support-only name because the
        // registries key one dispatch per tool name. Read-only.
        const { leadReachabilityForPax, summarizeReachabilityForPax } = await import("../services/paxLeadReachability");
        // Whole book (DEFECT-0171): status and type are matched in SQL over
        // every live lead; the county keeps this file's normalisation as the
        // only rule, applied here to a SQL superset of its matches. The
        // count is of every match; the list is the newest of them.
        const { leadsThatCanMatchForPax, PAX_LEAD_LIST_MAX } = await import("../storage/paxLeadList");
        const countyWanted = typeof args.county === "string" && args.county.trim() ? normalizeCountyName(args.county) : null;
        let matching = await leadsThatCanMatchForPax(org.id, {
          status: args.status || undefined,
          type: args.type || undefined,
          countyNormalized: countyWanted || undefined,
        });
        if (countyWanted !== null) {
          matching = matching.filter(l => normalizeCountyName(l.county) === countyWanted);
        }
        const filtered = matching.slice(0, args.limit ? Math.min(args.limit, PAX_LEAD_LIST_MAX) : PAX_LEAD_LIST_MAX);
        return { success: true, data: filtered.map(l => ({
          id: l.id,
          name: `${l.firstName} ${l.lastName}`,
          firstName: l.firstName,
          lastName: l.lastName,
          email: l.email,
          phone: l.phone,
          status: l.status,
          type: l.type,
          source: l.source,
          county: l.county ?? null,
          state: l.state ?? null,
          score: l.score ?? null,
          nurturingStage: l.nurturingStage ?? null,
          doNotContact: Boolean(l.doNotContact),
          tcpaConsent: Boolean(l.tcpaConsent),
          // Which channels can actually reach this lead now (consent + DNC +
          // a number/address to send to), by the send paths' own predicates.
          reachability: leadReachabilityForPax(l),
          notes: l.notes
        })),
          matchingTotal: matching.length,
          ...(filtered.length < matching.length
            ? { coverage: `Listed the newest ${filtered.length} of ${matching.length} matching leads; the reachability summary covers the listed ones` }
            : {}),
          reachabilitySummary: summarizeReachabilityForPax(filtered.map(leadReachabilityForPax)) };
      }

      case "get_lead_details_view": {
        // PF-11 Slice 1b batch 4: one lead in full — the SAME read the chat
        // path's get_lead_details performs, including its secret-column
        // omission: the registered secret columns (taxId ciphertext,
        // taxIdType) never enter the model's context, because the tool
        // result goes to the model provider verbatim. Read-only.
        const { leadReachabilityForPax } = await import("../services/paxLeadReachability");
        const lead = await storage.getLead(org.id, args.lead_id);
        if (!lead) return toolRefusal({ what: "No lead with that number is in this account", why: "It may have been deleted, merged, or the number came from another list", unlock: "Search your leads by name or address to find the one you mean" });
        const { omitSecretColumns } = await import("../utils/secretColumns");
        const { leads: leadsTable } = await import("@shared/schema");
        return { success: true, data: {
          ...omitSecretColumns(leadsTable, lead),
          name: `${lead.firstName} ${lead.lastName}`,
          reachability: leadReachabilityForPax(lead),
        }};
      }

      case "get_stale_leads_view": {
        // PF-11 Slice 1b batch 4: leads with no recent contact — the SAME
        // read the chat path's get_stale_leads performs, on the same clock
        // util the chat case imports, so the cutoff cannot drift between
        // paths. Read-only.
        const daysSinceContact = Number(args.daysSinceContact) || 14;
        const cutoffDate = clock.now();
        cutoffDate.setDate(cutoffDate.getDate() - daysSinceContact);

        // DEFECT-0171: the stale leads are the OLDEST leads, exactly the rows
        // the 5000-row capped list dropped. Counted over the whole book; the
        // list is the longest-waiting, at most the cap.
        const { staleLeadsForPax } = await import("../storage/paxToolReads");
        const { count: staleCount, rows: staleLeads } = await staleLeadsForPax(org.id, cutoffDate);

        return {
          success: true,
          data: {
            daysSinceContact,
            staleCount,
            listed: staleLeads.length,
            staleLeads: staleLeads.map(l => ({
              id: l.id,
              name: `${l.firstName} ${l.lastName}`,
              email: l.email,
              phone: l.phone,
              status: l.status,
              lastContactedAt: l.lastContactedAt || null,
              createdAt: l.createdAt,
              daysSinceContact: Math.floor(
                (clock.nowMs() - new Date(l.lastContactedAt || l.createdAt || clock.now()).getTime()) / (1000 * 60 * 60 * 24)
              ),
            })).sort((a, b) => b.daysSinceContact - a.daysSinceContact),
            message: staleCount > 0
              ? `Found ${staleCount} leads with no contact in the last ${daysSinceContact} days${staleLeads.length < staleCount ? ` (listing the ${staleLeads.length} waiting longest)` : ""}.`
              : `All leads have been contacted within the last ${daysSinceContact} days.`,
          }
        };
      }

      case "get_properties_view": {
        // PF-11 Slice 1b batch 5: this account's property inventory — the
        // SAME read the chat path's get_properties performs (same filters,
        // same projection), under a support-only name because the
        // registries key one dispatch per tool name. Read-only.
        // DEFECT-0171: filtered in SQL over every parcel, not after the 5000-row cap.
        const { listPropertiesForPax } = await import("../storage/paxToolReads");
        const filtered = await listPropertiesForPax(org.id, { status: args.status, limit: args.limit });
        return { success: true, data: filtered.map(p => ({
          id: p.id,
          apn: p.apn,
          address: p.address,
          county: p.county,
          state: p.state,
          sizeAcres: p.sizeAcres,
          listPrice: p.listPrice,
          marketValue: p.marketValue,
          status: p.status
        })) };
      }

      case "get_property_details_view": {
        // PF-11 Slice 1b batch 5: one property in full — the SAME read
        // the chat path's get_property_details performs, with the same
        // refusal when the number is not in this account. Read-only.
        const property = await storage.getProperty(org.id, args.property_id);
        if (!property) return toolRefusal({ what: "No property with that number is in this account", why: "It may have been deleted, or the number came from another list", unlock: "Search your properties by APN or address to find the one you mean" });
        return { success: true, data: property };
      }

      case "get_cashflow_summary_view": {
        // PF-11 Slice 1b batch 5: the note books' cashflow summary — the
        // SAME read the chat path's get_cashflow_summary performs (the
        // same org-pinned SQL aggregate units over both books, the same
        // labelled payload, the same arithmetic validation and refusal).
        // Read-only.
        const { activeNoteTotals } = await import("../storage/bookAggregates");
        const { activeAcquiredNoteTotals } = await import("../services/notes/acquiredBookRead");
        const [t, aq] = await Promise.all([activeNoteTotals(org.id), activeAcquiredNoteTotals(org.id)]);
        const monthlyCashflow = t.monthlyCashflow;
        const totalBalance = t.totalOutstandingBalance;
        const cashflowData = {
          // Serviced-book figures (pre-existing fields, unchanged meaning).
          activeNotesCount: t.activeNotesCount,
          totalOutstandingBalance: Math.round(totalBalance * 100) / 100,
          monthlyCashflow: Math.round(monthlyCashflow * 100) / 100,
          annualCashflow: Math.round(monthlyCashflow * 12 * 100) / 100,
          // HYB-DEF-5: the acquired book rides alongside, labelled — the
          // serviced figures above were previously the whole answer.
          acquiredLiveNotesCount: aq.liveAcquiredNotesCount,
          acquiredTotalOutstandingBalance: aq.totalOutstandingBalance,
          acquiredMonthlyCashflow: aq.monthlyCashflow,
          booksLabelled: "activeNotesCount/totalOutstandingBalance/monthlyCashflow/annualCashflow are the SERVICED book (originated notes); acquired* fields are the ACQUIRED book (bought notes). Never merge them into one unlabelled total.",
        };

        const cfValidation = validateAtlasOutput(AtlasOutputType.CASH_FLOW, {
          monthlyIncome: cashflowData.monthlyCashflow,
          monthlyExpenses: 0,
          netMonthly: cashflowData.monthlyCashflow,
          annualNOI: cashflowData.annualCashflow,
        });
        if (!cfValidation.valid) {
          logger.warn("[get_cashflow_summary] Validation failed", { metadata: { errors: cfValidation.errors } });
          return toolRefusal({ what: "The cash-flow summary was not produced", why: "The note totals did not pass the arithmetic check, so showing them could mislead you", unlock: "Open Finance → Notes to see each note's balance and payment, or try again in a minute" });
        }
        if (cfValidation.warnings.length > 0) {
          logger.warn("[get_cashflow_summary] Validation warnings", { metadata: { warnings: cfValidation.warnings } });
        }

        return { success: true, data: cashflowData };
      }

      case "get_deals_view": {
        // PF-11 Slice 1b batch 5: this account's deal pipeline — the SAME
        // read the chat path's get_deals performs (same filters, same
        // projection), under a support-only name. Read-only.
        // DEFECT-0171: filtered in SQL over every deal, not after the 5000-row cap.
        const { listDealsForPax } = await import("../storage/paxToolReads");
        const filtered = await listDealsForPax(org.id, { type: args.type, status: args.status, limit: args.limit });
        return { success: true, data: filtered.map(d => ({
          id: d.id,
          type: d.type,
          status: d.status,
          offerAmount: d.offerAmount,
          acceptedAmount: d.acceptedAmount ?? null,
          propertyId: d.propertyId,
        })) };
      }

      case "get_tasks_view": {
        // PF-11 Slice 1b batch 5: this account's tasks — the SAME read
        // the chat path's get_tasks performs (same filters, same
        // projection), under a support-only name. Read-only.
        const tasks = await storage.getTasks(org.id);
        let filtered = tasks;
        if (args.status) filtered = filtered.filter(t => t.status === args.status);
        if (args.priority) filtered = filtered.filter(t => t.priority === args.priority);
        if (args.limit) filtered = filtered.slice(0, args.limit);
        return { success: true, data: filtered.map(t => ({
          id: t.id,
          title: t.title,
          description: t.description,
          status: t.status,
          priority: t.priority,
          dueDate: t.dueDate,
        })) };
      }

      case "get_parcel_passport_view": {
        // LD-DEF-1 cure: the support path's parcel-passport read — the SAME
        // read the chat path's get_parcel_passport performs (#744), under a
        // support-only name because the registries key one dispatch per
        // tool name. Read-only; coverage- and gap-stated by the shared
        // helper; Pax never runs a fresh lookup here.
        const { paxGetParcelPassport, landOutcomeToResult } = await import("./landTools");
        return landOutcomeToResult(await paxGetParcelPassport(org.id, args.property_id));
      }

      case "get_land_listings_view": {
        // LD-DEF-1 cure: this account's own land listings, same shared #744
        // read as the chat path's get_land_listings. Read-only.
        const { paxGetLandListings, landOutcomeToResult } = await import("./landTools");
        return landOutcomeToResult(await paxGetLandListings(org.id, { status: args.status }));
      }

      case "get_land_listing_view": {
        // LD-DEF-1 cure: one listing with its recorded channel status, same
        // shared #744 read as the chat path's get_land_listing. Read-only —
        // marking a listing as listed stays on the chat path; nothing here
        // records the operator's word or changes a status.
        const { paxGetLandListing, landOutcomeToResult } = await import("./landTools");
        return landOutcomeToResult(await paxGetLandListing(org.id, args.listing_id));
      }

      case "get_listing_paste_text_view": {
        // LD-DEF-1 cure: the ready-to-paste Craigslist text, same shared
        // #744 read as the chat path's get_listing_paste_text. It returns
        // text only — Eighty Chains posts nothing on this path or any path.
        // Read-only.
        const { paxGetListingPasteText, landOutcomeToResult } = await import("./landTools");
        return landOutcomeToResult(await paxGetListingPasteText(org.id, args.listing_id));
      }

      case "get_land_payoff_quote_view": {
        // LD-DEF-1 cure: the indicative serviced-note payoff, same shared
        // #744 read as the chat path's get_land_payoff_quote — the
        // non-recording calculator behind the payoff route. Read-only: no
        // quote row is recorded and no payment is taken here.
        const { paxGetLandPayoffQuote, landOutcomeToResult } = await import("./landTools");
        return landOutcomeToResult(await paxGetLandPayoffQuote(org.id, { note_id: args.note_id, payoff_date: args.payoff_date }));
      }

      case "get_note_acquisitions_view": {
        // N6: the support path's note-pipeline read — the SAME read the
        // chat path's get_note_acquisitions performs, under a support-only
        // name because the registries key one dispatch per tool name.
        // Read-only; coverage-stated by the shared helper.
        const { paxGetNoteAcquisitions, notesOutcomeToResult } = await import("./notesTools");
        return notesOutcomeToResult(await paxGetNoteAcquisitions(org.id, { stage: args.stage }));
      }

      case "get_note_acquisition_view": {
        // N6: one pipeline item, same shared read as the chat path.
        const { paxGetNoteAcquisition, notesOutcomeToResult } = await import("./notesTools");
        return notesOutcomeToResult(await paxGetNoteAcquisition(org.id, args.acquisition_id));
      }

      case "get_note_delinquency_ladder_view": {
        // N6: the delinquency ladder for one acquired note, same shared
        // read as the chat path. Reports recorded aging only; sends
        // nothing to the borrower. Read-only.
        const { paxGetNoteDelinquencyLadder, notesOutcomeToResult } = await import("./notesTools");
        return notesOutcomeToResult(await paxGetNoteDelinquencyLadder(org.id, args.note_id));
      }

      case "get_note_origination_records_view": {
        // Creative finance (c): the recorded origination / gate records for one
        // originated note, same shared read as the chat path. Records only —
        // no determination, no checker run, nothing signed or sent. Read-only.
        const { paxGetNoteOriginationRecords, creativeFinanceOutcomeToResult } = await import("./creativeFinanceTools");
        return creativeFinanceOutcomeToResult(await paxGetNoteOriginationRecords(org.id, args.note_id));
      }

      case "get_creative_finance_decision_view": {
        // Creative finance (c): the terms desk's recorded decision for one
        // property, same shared read as the chat path — as frozen, or an
        // explicit statement that none is recorded. Read-only.
        const { paxGetCreativeFinanceDecision, creativeFinanceOutcomeToResult } = await import("./creativeFinanceTools");
        return creativeFinanceOutcomeToResult(await paxGetCreativeFinanceDecision(org.id, { property_id: args.property_id }));
      }

      case "structure_creative_finance_terms_view": {
        // Creative finance (c): the desk's own engine on stated terms, same
        // shared function as the chat path. Computes; records nothing.
        const { paxStructureCreativeFinanceTerms, creativeFinanceOutcomeToResult } = await import("./creativeFinanceTools");
        return creativeFinanceOutcomeToResult(await paxStructureCreativeFinanceTerms(args));
      }

      case "get_note_workout_analysis_view": {
        // N6: recorded workout runs for one acquired note, same shared
        // read as the chat path. Pax never runs the engine here either.
        const { paxGetNoteWorkoutAnalysis, notesOutcomeToResult } = await import("./notesTools");
        return notesOutcomeToResult(await paxGetNoteWorkoutAnalysis(org.id, args.note_id));
      }

      case "get_tax_certificates_book": {
        // T9-DEF-1 cure: the support path's tax-certificate book read — the
        // SAME read the chat path's get_tax_certificates performs (T7),
        // under a support-only name because the registries key one dispatch
        // per tool name. Read-only; coverage-stated by the shared helper.
        const { paxGetTaxCertificates, taxOutcomeToResult } = await import("./taxCertificateTools");
        return taxOutcomeToResult(await paxGetTaxCertificates(org.id, { status: args.status, state: args.state }));
      }

      case "get_tax_certificate_record": {
        // T9-DEF-1 cure: one certificate, same shared T7 read as the chat
        // path's get_tax_certificate. Read-only.
        const { paxGetTaxCertificate, taxOutcomeToResult } = await import("./taxCertificateTools");
        return taxOutcomeToResult(await paxGetTaxCertificate(org.id, args.certificate_id));
      }

      case "get_tax_certificate_clock_view": {
        // T9-DEF-1 cure: the redemption clock for one certificate, same
        // shared T7 read as the chat path's get_tax_certificate_clock —
        // basis-stated, never an improvised date. Read-only.
        const { paxGetTaxCertificateClock, taxOutcomeToResult } = await import("./taxCertificateTools");
        return taxOutcomeToResult(await paxGetTaxCertificateClock(org.id, args.certificate_id));
      }

      case "get_tax_certificate_ledger_view": {
        // T9-DEF-1 cure: the ledger for one certificate, same shared T7
        // read as the chat path's get_tax_certificate_ledger, carrying the
        // notice-simulation statement (a test-mode notice was NOT mailed).
        // Read-only — recording an entry stays on the chat path; sending a
        // notice stays ask-before-sending (FD5) and is not part of this cure.
        const { paxGetTaxCertificateLedger, taxOutcomeToResult } = await import("./taxCertificateTools");
        return taxOutcomeToResult(await paxGetTaxCertificateLedger(org.id, args.certificate_id));
      }

      case "get_rent_roll_view": {
        // BH-DEF-1 cure: the support path's rent-roll read — the SAME read
        // the chat path's get_rent_roll performs (#737), under a support-only
        // name because the registries key one dispatch per tool name.
        // Read-only; coverage-stated by the shared helper.
        const { paxGetRentRoll, buyHoldOutcomeToResult } = await import("./buyHoldTools");
        return buyHoldOutcomeToResult(await paxGetRentRoll(org.id));
      }

      case "get_rental_leases_view": {
        // BH-DEF-1 cure: this account's leases, same shared #737 read as the
        // chat path's get_rental_leases. No tenant PII is shaped here.
        // Read-only.
        const { paxGetRentalLeases, buyHoldOutcomeToResult } = await import("./buyHoldTools");
        return buyHoldOutcomeToResult(await paxGetRentalLeases(org.id, { status: args.status }));
      }

      case "get_lease_ledger_view": {
        // BH-DEF-1 cure: one lease's ledger, same shared #737 read as the
        // chat path's get_lease_ledger. Read-only — recording a payment stays
        // on the chat path; nothing here generates a charge either.
        const { paxGetLeaseLedger, buyHoldOutcomeToResult } = await import("./buyHoldTools");
        return buyHoldOutcomeToResult(await paxGetLeaseLedger(org.id, args.lease_id));
      }

      case "get_rental_underwriting_view": {
        // BH-DEF-1 cure: the recorded buy-and-hold underwriting decision for
        // one property, same shared #737 read as the chat path's
        // get_rental_underwriting_decision — the decision as frozen, or an
        // explicit statement that none is recorded. Read-only.
        const { paxGetRentalUnderwritingDecision, buyHoldOutcomeToResult } = await import("./buyHoldTools");
        return buyHoldOutcomeToResult(await paxGetRentalUnderwritingDecision(org.id, { property_id: args.property_id, strategy_pack: args.strategy_pack }));
      }

      case "get_property_performance_view": {
        // One property's recorded occupancy and cash-basis T-12 — the same
        // derivations as the property analytics screen; refuses when nothing
        // is recorded. Read-only.
        const { paxGetPropertyPerformance, buyHoldOutcomeToResult } = await import("./buyHoldTools");
        return buyHoldOutcomeToResult(await paxGetPropertyPerformance(org.id, { property_id: args.property_id }));
      }
      
      case "get_lease_abstract_view": {
        // The support path's lease-abstract read — the SAME read the chat
        // path's get_lease_abstract performs, under a support-only name
        // because the registries key one dispatch per tool name. Read-only;
        // coverage-stated by the shared helper; no tenant PII is shaped.
        const { paxGetLeaseAbstract, commercialLeaseOutcomeToResult } = await import("./commercialLeaseTools");
        return commercialLeaseOutcomeToResult(await paxGetLeaseAbstract(org.id, args.lease_id));
      }

      case "get_permit_gates_view": {
        // The support path's read — the SAME shared helper as the chat path's
        // get_permit_gates. Read-only; coverage-stated; nothing is filed or estimated.
        const { paxGetPermitGates, subdivisionOutcomeToResult } = await import("./subdivisionTools");
        return subdivisionOutcomeToResult(await paxGetPermitGates(org.id, args.parcel_id));
      }

      case "get_subdivision_decision_view": {
        // The support path's read — the SAME shared helper as the chat path's
        // get_subdivision_decision. Read-only; coverage-stated; nothing is filed or estimated.
        const { paxGetSubdivisionDecision, subdivisionOutcomeToResult } = await import("./subdivisionTools");
        return subdivisionOutcomeToResult(await paxGetSubdivisionDecision(org.id, args.parcel_id));
      }

      case "get_lot_pricing_view": {
        // The support path's read — the SAME shared helper as the chat path's
        // get_lot_pricing. Read-only; coverage-stated; nothing is filed or estimated.
        const { paxGetLotPricing, subdivisionOutcomeToResult } = await import("./subdivisionTools");
        return subdivisionOutcomeToResult(await paxGetLotPricing(org.id, args.parcel_id));
      }

      case "get_lease_rent_steps_view": {
        // The support path's rent-steps read — the SAME shared read as the
        // chat path's get_lease_rent_steps. Read-only.
        const { paxGetLeaseRentSteps, commercialLeaseOutcomeToResult } = await import("./commercialLeaseTools");
        return commercialLeaseOutcomeToResult(await paxGetLeaseRentSteps(org.id, args.lease_id));
      }

      case "get_lease_cam_status_view": {
        // The support path's CAM-status read — the SAME shared read as the
        // chat path's get_lease_cam_status, including its thin-coverage
        // disclosure. Read-only — recording a sales report stays on the
        // chat path; nothing here generates a statement either.
        const { paxGetLeaseCamStatus, commercialLeaseOutcomeToResult } = await import("./commercialLeaseTools");
        return commercialLeaseOutcomeToResult(await paxGetLeaseCamStatus(org.id, args.lease_id));
      }

      case "get_str_stays_view": {
        // The support path's STR stays read — the SAME shared read as the chat
        // path's get_str_stays. Read-only; coverage-stated; no guest PII.
        const { paxGetStrStays, strOutcomeToResult } = await import("./strTools");
        return strOutcomeToResult(await paxGetStrStays(org.id, { property_id: args.property_id, status: args.status }));
      }

      case "get_str_performance_view": {
        // The SAME shared read as the chat path's get_str_performance.
        const { paxGetStrPerformance, strOutcomeToResult } = await import("./strTools");
        return strOutcomeToResult(await paxGetStrPerformance(org.id, {
          property_id: args.property_id,
          window_start: args.window_start,
          window_end: args.window_end,
        }));
      }

      case "get_str_underwriting_decision_view": {
        // The SAME shared read as the chat path's get_str_underwriting_decision.
        const { paxGetStrUnderwritingDecision, strOutcomeToResult } = await import("./strTools");
        return strOutcomeToResult(await paxGetStrUnderwritingDecision(org.id, { property_id: args.property_id }));
      }

      case "get_wholesale_buy_box_view": {
        // WS-DEF-1 cure: the support path's wholesale buy-box read — the SAME
        // shared read the chat path's get_wholesale_buy_box performs (#753),
        // under a support-only name because the registries key one dispatch
        // per tool name. Read-only; coverage-stated by the shared helper.
        const { paxGetWholesaleBuyBox, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleBuyBox(org.id));
      }

      case "get_wholesale_triage_view": {
        // WS-DEF-1 cure: one deal scored against the buy box, same shared
        // #753 read as the chat path's get_wholesale_triage. Read-only.
        const { paxGetWholesaleTriage, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleTriage(org.id, { deal_id: args.deal_id }));
      }

      case "get_wholesale_buyers_view": {
        // WS-DEF-1 cure: this account's OWN buyer list, same shared #753
        // read as the chat path's get_wholesale_buyers. The helper shapes
        // names only — no buyer email or phone leaves on either path.
        // Read-only.
        const { paxGetWholesaleBuyers, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleBuyers(org.id, { include_inactive: args.include_inactive }));
      }

      case "get_wholesale_buyer_matches_view": {
        // WS-DEF-1 cure: the stored matches for one deal's property, same
        // shared #753 read as the chat path's get_wholesale_buyer_matches —
        // including the assignment-advertising gate view the helper itself
        // runs (previewOnly, with the caller's user id exactly as the chat
        // path passes it). Read-only; asking never re-runs matching.
        const { paxGetWholesaleBuyerMatches, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleBuyerMatches(org.id, options?.userId ?? null, { deal_id: args.deal_id }));
      }

      case "get_wholesale_assignments_view": {
        // WS-DEF-1 cure: one deal's assignments and the signed fee total,
        // same shared #753 read as the chat path's get_wholesale_assignments.
        // The fee is a record — no money moves on either path. Read-only.
        const { paxGetWholesaleAssignments, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleAssignments(org.id, { deal_id: args.deal_id }));
      }

      case "get_commission_summary_view": {
        // AI-DEF-3 cure: the recorded commissions, same shared read as the
        // chat path's get_commission_summary. A record, never a payment.
        const { paxGetCommissionSummary } = await import("./commissionTools");
        const { wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetCommissionSummary(org.id, { year: args.year }));
      }

      case "get_agent_own_book_decision_view": {
        // Agent-investor (c): the own-book desk's recorded decision for one
        // property, same shared read as the chat path — as frozen, or an
        // explicit statement that none is recorded. Read-only.
        const { paxGetAgentOwnBookDecision, agentInvestorOutcomeToResult } = await import("./agentInvestorTools");
        return agentInvestorOutcomeToResult(await paxGetAgentOwnBookDecision(org.id, { property_id: args.property_id }));
      }

      case "get_dual_agency_record_view": {
        // Agent-investor (c): the book tag and dual-agency tracker recorded on
        // one deal, same shared read as the chat path. Record only, read-only.
        const { paxGetDualAgencyRecord, agentInvestorOutcomeToResult } = await import("./agentInvestorTools");
        return agentInvestorOutcomeToResult(await paxGetDualAgencyRecord(org.id, { deal_id: args.deal_id }));
      }

      case "get_wholesale_decision_view": {
        // WS-DEF-1 cure: the recorded wholesale underwriting decision for
        // one deal's property, same shared #753 read as the chat path's
        // get_wholesale_decision — the decision as recorded, or an explicit
        // statement that none is recorded. Read-only.
        const { paxGetWholesaleDecision, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleDecision(org.id, { deal_id: args.deal_id }));
      }

      case "get_wholesale_disposition_packet_view": {
        // WS-DEF-1 cure: a PREVIEW of the disposition packet, same shared
        // #753 read as the chat path's get_wholesale_disposition_packet —
        // the helper runs the state compliance gate FIRST and refuses
        // before deriving anything, exactly as on the chat path. It stores
        // nothing and sends nothing. Read-only.
        const { paxGetWholesaleDispositionPacket, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleDispositionPacket(org.id, options?.userId ?? null, { deal_id: args.deal_id }));
      }

      case "get_wholesale_blasts_view": {
        // WS-DEF-1 cure: the blasts already sent for one deal's property
        // and each recipient's recorded status, same shared #753 read as
        // the chat path's get_wholesale_blasts. Read-only — recording a
        // buyer's reply (record_buyer_blast_response) stays on the chat
        // path; no support variant of that write exists.
        const { paxGetWholesaleBlasts, wholesaleOutcomeToResult } = await import("./wholesaleTools");
        return wholesaleOutcomeToResult(await paxGetWholesaleBlasts(org.id, { deal_id: args.deal_id }));
      }


      case "get_notes_book": {
        // N9-DEF-1 cure: the support path's two-book notes read — the SAME
        // read the chat path's get_notes performs (HYB-DEF-5/6), under a
        // support-only name because the registries key one dispatch per
        // tool name. Read-only; borrower contact comes from the linked lead.
        const {
          listAcquiredNotesForPax,
          shapeAcquiredNoteForPax,
          borrowerContactFromLead,
          borrowerContactForAcquiredNote,
          sliceNotesBooks,
          NOTE_STATUSES_BY_BOOK,
        } = await import("../services/notes/acquiredBookRead");
        // Whole book (DEFECT-0171): every serviced note, and each borrower's
        // lead read by id, not looked up in the newest 5000 leads.
        const { servicedNotesForPax, borrowerLeadsById } = await import("../storage/paxNotesBook");
        const [notes, acquiredRows] = await Promise.all([
          servicedNotesForPax(org.id),
          listAcquiredNotesForPax(org.id),
        ]);
        const leadById = await borrowerLeadsById(org.id, [
          ...notes.map(n => n.borrowerId),
          ...acquiredRows.map(r => r.borrowerId),
        ]);
        // N9-DEF-2: the rows and the statement about them come from one
        // slice. A filtered answer says it is filtered and how many of each
        // book it lists; a status word neither book uses is refused.
        const slice = sliceNotesBooks(notes, acquiredRows, args.status);
        if (slice === "unknown_status") {
          return toolRefusal({
            what: "No notes were looked up",
            why: `That is not a note status. ${NOTE_STATUSES_BY_BOOK}`,
            unlock: "Ask again with one of those statuses, or with no status to see both books",
          });
        }
        const { serviced, acquired } = slice;
        return { success: true, data: {
          coverage: slice.coverage,
          serviced: serviced.map(n => ({
            id: n.id,
            book: "serviced",
            propertyId: n.propertyId,
            borrowerId: n.borrowerId,
            borrowerContact: borrowerContactFromLead(n.borrowerId != null ? leadById.get(n.borrowerId) : undefined),
            originalPrincipal: n.originalPrincipal,
            currentBalance: n.currentBalance,
            interestRate: n.interestRate,
            monthlyPayment: n.monthlyPayment,
            termMonths: n.termMonths,
            status: n.status,
            startDate: n.startDate,
            nextPaymentDate: n.nextPaymentDate
          })),
          acquired: acquired.map(r => shapeAcquiredNoteForPax(
            r,
            borrowerContactForAcquiredNote(r, r.borrowerId != null ? leadById.get(r.borrowerId) : undefined),
          )),
        } };
      }

      case "get_note_delinquency_ladder_book": {
        // N9-DEF-1 cure: the ladder read the delinquency route serves
        // (buildLadderView) — current stage derived live, recorded stages,
        // and the plain reason when there is no stage. Read-only.
        const { buildLadderView } = await import("../services/notes/delinquencyLadder");
        const view = await buildLadderView(org.id, String(args.note_id ?? ""));
        if (!view) {
          return toolRefusal({ what: "No ladder was read", why: "That note is not in this account's acquired book", unlock: "Use a note id from this account's acquired book" });
        }
        return { success: true, data: view };
      }

      case "escalate_to_human": {
        const { reason, priority, summary, include_diagnostic_bundle = true } = args;
        
        // Auto-gather diagnostic bundle
        let diagnosticBundle: any = null;
        if (include_diagnostic_bundle) {
          try {
            const { proactiveMonitor } = await import("../services/proactiveMonitor");
            const { healthCheckService } = await import("../services/healthCheck");
            const { getAllUsageLimits } = await import("../services/usageLimits");
            
            // Gather recent activity
            const recentActivity = await db.select()
              .from(activityLog)
              .where(eq(activityLog.organizationId, org.id))
              .orderBy(desc(activityLog.createdAt))
              .limit(20);
            
            // Gather active alerts
            const alerts = await proactiveMonitor.getActiveAlerts(org.id);
            
            // Gather service health
            const healthResults = await healthCheckService.checkAll();
            
            // Gather usage limits
            const usageLimits = await getAllUsageLimits(org.id);
            
            // Gather recent API calls from logs (simplified)
            const recentApiErrors = await db.select()
              .from(apiUsageLogs)
              .where(eq(apiUsageLogs.organizationId, org.id))
              .orderBy(desc(apiUsageLogs.createdAt))
              .limit(10);
            
            // Gather user memories for context
            const userMemories = await db.select()
              .from(paxMemory)
              .where(eq(paxMemory.organizationId, org.id))
              .orderBy(desc(paxMemory.createdAt))
              .limit(10);
            
            // Gather data counts
            const [leadCount, propertyCount, dealCount] = await Promise.all([
              db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, org.id), isNull(leads.deletedAt))),
              db.select({ count: count() }).from(properties).where(eq(properties.organizationId, org.id)),
              db.select({ count: count() }).from(deals).where(eq(deals.organizationId, org.id))
            ]);
            
            diagnosticBundle = {
              gatheredAt: clock.now().toISOString(),
              organization: {
                id: org.id,
                name: org.name,
                tier: org.subscriptionTier,
                status: org.subscriptionStatus,
                isFounder: org.isFounder,
                creditBalance: org.creditBalance,
                stripeCustomerId: org.stripeCustomerId ? "configured" : "not_configured"
              },
              dataCounts: {
                leads: leadCount[0]?.count || 0,
                properties: propertyCount[0]?.count || 0,
                deals: dealCount[0]?.count || 0
              },
              usageLimits: {
                tier: usageLimits.tier,
                isFounder: usageLimits.isFounder,
                usage: Object.entries(usageLimits.usage).map(([key, val]) => ({
                  resource: key,
                  current: val.current,
                  limit: val.limit,
                  percentage: val.percentage
                }))
              },
              activeAlerts: alerts.map(a => ({
                type: a.type || a.alertType,
                severity: a.severity,
                title: a.title,
                createdAt: a.createdAt
              })),
              serviceHealth: {
                overall: healthResults.overall,
                services: healthResults.services.map(s => ({
                  name: s.name,
                  status: s.status,
                  latency: s.latency
                }))
              },
              recentActivity: recentActivity.slice(0, 10).map(a => ({
                action: a.action,
                entityType: a.entityType,
                createdAt: a.createdAt
              })),
              recentApiErrors: recentApiErrors.map(e => ({
                service: e.service,
                action: e.action,
                createdAt: e.createdAt
              })),
              previousIssues: userMemories.filter(m => m.memoryType === "issue_history").slice(0, 5).map(m => ({
                key: m.key,
                summary: (m.value as any)?.summary
              })),
              solutionsTried: userMemories.filter(m => m.memoryType === "solution_tried").slice(0, 5).map(m => ({
                key: m.key,
                wasSuccessful: (m.value as any)?.wasSuccessful,
                summary: (m.value as any)?.summary
              }))
            };
          } catch (err) {
            logger.error("[pax] Error gathering diagnostic bundle", err);
            diagnosticBundle = { error: "Failed to gather full diagnostics", partial: true };
          }
        }
        
        if (ticketId) {
          // "in_progress", not "waiting_on_customer": escalation puts the
          // ball with support, not the customer (the old value parked
          // escalated tickets in a status nothing else set or read).
          await db.update(supportTickets)
            .set({
              status: "in_progress",
              assignedAgent: null,
              priority: priority,
              escalationBundle: diagnosticBundle,
              updatedAt: clock.now()
            })
            .where(eq(supportTickets.id, ticketId));
          
          // Create detailed escalation message
          let escalationContent = `Ticket escalated to human support.\n\nReason: ${reason}\n\nSummary: ${summary}`;
          if (diagnosticBundle && !diagnosticBundle.error) {
            escalationContent += `\n\n--- DIAGNOSTIC BUNDLE ATTACHED ---\n`;
            escalationContent += `Organization: ${diagnosticBundle.organization.name} (${diagnosticBundle.organization.tier})\n`;
            escalationContent += `Data: ${diagnosticBundle.dataCounts.leads} leads, ${diagnosticBundle.dataCounts.properties} properties, ${diagnosticBundle.dataCounts.deals} deals\n`;
            escalationContent += `Active Alerts: ${diagnosticBundle.activeAlerts.length}\n`;
            escalationContent += `Recent API Errors: ${diagnosticBundle.recentApiErrors.length}\n`;
            escalationContent += `Service Health: ${diagnosticBundle.serviceHealth.overall}\n`;
            escalationContent += `\nFull diagnostic data attached to ticket.`;
          }
          
          await db.insert(supportTicketMessages).values({
            ticketId,
            role: "system",
            content: escalationContent,
            agentName: "Pax"
          });
        }
        
        // Create Decisions Inbox item (may auto-resolve if confidence threshold met)
        if (ticketId) {
          const sophieAnalysis = `Escalation: ${reason}. Summary: ${summary}`;
          // Try to find a draft response from Sophie's last draft_customer_response tool call
          decisionsInboxService.createFromEscalation(ticketId, {
            sophieAnalysis,
            confidenceScore: 0, // conservative — no draft attached at this escalation point
            category: (org as any).category,
            actionPayload: {
              ticketId,
              reason,
              summary,
              diagnosticBundle: diagnosticBundle ? "attached" : "none",
            },
          }).catch((err: any) => logger.error("[sophie] decisions inbox create error", err));
        }

        // Save escalation to memory for future context
        await db.insert(paxMemory).values({
          organizationId: org.id,
          userId: org.ownerId,
          memoryType: "escalation",
          key: `escalation_${clock.nowMs()}`,
          value: {
            summary: `Escalated: ${reason}`,
            priority,
            hasDiagnosticBundle: !!diagnosticBundle,
            timestamp: clock.now().toISOString()
          } as any,
          importance: 9,
          sourceTicketId: ticketId
        });
        
        return {
          success: true,
          data: {
            escalated: true,
            priority,
            diagnosticBundleAttached: !!diagnosticBundle && !diagnosticBundle.error,
            bundleSummary: diagnosticBundle ? {
              activeAlerts: diagnosticBundle.activeAlerts?.length || 0,
              recentApiErrors: diagnosticBundle.recentApiErrors?.length || 0,
              serviceHealth: diagnosticBundle.serviceHealth?.overall,
              previousIssuesRecorded: diagnosticBundle.previousIssues?.length || 0
            } : null,
            // No response-time promise: nothing tracks or enforces an SLA on
            // escalations (the truth-sweep found the old "within 24 hours"
            // claim had no mechanism behind it).
            message: "This ticket has been escalated with full diagnostic context and is now in the support review queue. You'll hear back as soon as it's picked up."
          }
        };
      }
      
      case "draft_customer_response": {
        const { response_text, confidence_score, resolution_type } = args;
        // If confidence is high enough, attempt auto-resolution via decisionsInboxService
        if (ticketId) {
          const ticket = await db.query.supportTickets.findFirst({ where: eq(supportTickets.id, ticketId) });
          const autoResult = await decisionsInboxService.createFromEscalation(ticketId, {
            sophieAnalysis: `Sophie drafted a ${resolution_type} response with ${confidence_score}% confidence.`,
            draftResponse: response_text,
            confidenceScore: confidence_score,
            category: ticket?.category,
          });
          if (autoResult.autoResolved) {
            return {
              success: true,
              data: {
                drafted: true,
                autoResolved: true,
                resolution_type,
                confidence_score,
                message: "Auto-resolved: response sent to customer directly.",
              },
            };
          }
        }
        return {
          success: true,
          data: {
            drafted: true,
            autoResolved: false,
            resolution_type,
            confidence_score,
            message: "Draft queued for founder review in Decisions Inbox.",
          },
        };
      }

      case "create_followup_task": {
        const { title, description, assignee, due_days = 3 } = args;
        const dueDate = clock.now();
        dueDate.setDate(dueDate.getDate() + due_days);

        // Wired 2026-08-20. This returned `taskCreated: true` and created no
        // task: a customer told "I've created a follow-up task for you" had
        // nothing in their task list. `storage.createTask` is the canonical
        // owner and already existed, so this was a wiring gap, not a missing
        // capability.
        //
        // `assignee` names a routing lane (support_team / customer /
        // engineering). `tasks.assignedTo` references teamMembers.id and there
        // is no lane-to-member mapping, so the lane is recorded in the task
        // body and the task is left genuinely unassigned rather than pointed at
        // an invented member id.
        const task = await storage.createTask({
          organizationId: org.id,
          title,
          description: `${description}\n\nFollow-up lane: ${assignee}`,
          dueDate,
          priority: assignee === "engineering" ? "high" : "medium",
          status: "pending",
          createdBy: "support-agent",
          entityType: "none",
        });

        return {
          success: true,
          data: {
            taskId: task.id,
            title: task.title,
            assignee,
            assigned: false,
            dueDate: task.dueDate ? task.dueDate.toISOString() : null
          }
        };
      }
      
      case "log_resolution": {
        const { issue_type, resolution_approach, was_successful, lesson_learned, tools_used, resolution_time_minutes } = args;
        
        await db.insert(supportResolutionHistory).values({
          organizationId: org.id,
          ticketId: ticketId || null,
          issueType: issue_type,
          resolutionApproach: resolution_approach,
          wasSuccessful: was_successful,
          lessonLearned: lesson_learned || null,
          toolsUsed: tools_used || null
        });
        
        // Also save to user memory for personalized future support
        if (was_successful) {
          await db.insert(paxMemory).values({
            organizationId: org.id,
            userId: org.ownerId,
            memoryType: "solution_tried",
            key: `resolved_${issue_type}_${clock.nowMs()}`,
            value: { 
              summary: `Resolved ${issue_type} issue with: ${resolution_approach}`,
              issueType: issue_type,
              toolsUsed: tools_used,
              wasSuccessful: true,
              resolutionTimeMinutes: resolution_time_minutes,
              timestamp: clock.now().toISOString()
            } as any,
            importance: 7,
            sourceTicketId: ticketId
          });
        }
        
        return {
          success: true,
          data: { 
            logged: true, 
            issueType: issue_type,
            memorySaved: was_successful,
            message: `Resolution logged.${was_successful ? " This solution will be remembered for future similar issues." : ""}`
          }
        };
      }
      
      case "search_resolved_tickets": {
        const { search_query, issue_type, only_successful = true, limit = 5 } = args;

        // TENANT SCOPE. `support_resolution_history` rows carry
        // `resolutionApproach` and `lessonLearned` — free text an AI wrote
        // about ONE organization's ticket, which can name that org, its
        // people, its properties. Read across tenants it lands in the context
        // of a model that is at that moment talking to a DIFFERENT paying
        // customer. This query had no organization predicate, and the tenancy
        // lint had never been able to read this function at all (its walkers
        // desynchronised on a nested template literal in the same file), so
        // nothing flagged it. Pax learns from THIS org's history.
        const conditions = [];
        if (only_successful) {
          conditions.push(eq(supportResolutionHistory.wasSuccessful, true));
        }
        if (issue_type) {
          conditions.push(eq(supportResolutionHistory.issueType, issue_type));
        }
        
        // Get resolutions, optionally filtered. The `conditions.length > 0`
        // ternary is gone: the array now always carries the organization
        // predicate, so `undefined` — a WHERE-less read of every tenant's
        // rows — is no longer a state this query can reach.
        const resolutions = await db.select()
          .from(supportResolutionHistory)
          .where(and(eq(supportResolutionHistory.organizationId, org.id), ...conditions))
          .orderBy(desc(supportResolutionHistory.createdAt))
          .limit(100);
        
        // Score by search query match
        const queryLower = search_query.toLowerCase();
        const scored = resolutions.map(res => {
          let score = 0;
          const searchText = `${res.issueType} ${res.resolutionApproach} ${res.lessonLearned || ""}`.toLowerCase();
          
          const queryWords = queryLower.split(/\s+/);
          for (const word of queryWords as string[]) {
            if (word.length > 2 && searchText.includes(word)) {
              score += 10;
            }
          }
          
          // Boost recent resolutions
          const ageInDays = (clock.nowMs() - (res.createdAt?.getTime() || 0)) / (1000 * 60 * 60 * 24);
          if (ageInDays < 7) score += 5;
          else if (ageInDays < 30) score += 2;
          
          return { resolution: res, score };
        });
        
        const topMatches = scored
          .filter(s => s.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        
        return {
          success: true,
          data: {
            matchCount: topMatches.length,
            searchQuery: search_query,
            resolutions: topMatches.map(m => ({
              issueType: m.resolution.issueType,
              resolutionApproach: m.resolution.resolutionApproach,
              toolsUsed: m.resolution.toolsUsed,
              lessonLearned: m.resolution.lessonLearned,
              wasSuccessful: m.resolution.wasSuccessful,
              relevanceScore: m.score
            })),
            tip: topMatches.length > 0
              ? "These past resolutions may help. Try the highest-scoring approaches first."
              : "No matching resolutions found. Consider documenting this case for future reference."
          }
        };
      }
      
      case "record_customer_feedback": {
        const { rating, feedback_text, resolution_helpful, would_recommend } = args;
        
        // Update the ticket with feedback
        if (ticketId) {
          await db.update(supportTickets)
            .set({
              customerRating: rating,
              customerFeedback: feedback_text || null,
              updatedAt: clock.now()
            })
            .where(eq(supportTickets.id, ticketId));
        }
        
        // Also save as a memory preference
        await db.insert(paxMemory).values({
          organizationId: org.id,
          userId: org.ownerId,
          memoryType: "preference",
          key: `feedback_${clock.nowMs()}`,
          value: {
            summary: `Customer rated support ${rating}/5`,
            details: { rating, feedbackText: feedback_text, resolutionHelpful: resolution_helpful, wouldRecommend: would_recommend },
            timestamp: clock.now().toISOString()
          } as any,
          importance: rating <= 2 ? 9 : rating >= 4 ? 6 : 7, // Higher importance for negative feedback
          sourceTicketId: ticketId
        });
        
        const feedbackMessage = rating >= 4 
          ? "Thank you for the positive feedback! We're glad we could help."
          : rating <= 2
            ? "We're sorry we didn't meet your expectations. Your feedback helps us improve."
            : "Thank you for your feedback. We'll use it to improve our support.";
        
        return {
          success: true,
          data: {
            rating,
            feedbackRecorded: true,
            message: feedbackMessage,
            // States only what happened: the rating is stored on the ticket,
            // where support staff read it. Nothing else is triggered.
            followUp: rating <= 2 ? "Your rating and comments are saved on this ticket, where the support team can see them." : null
          }
        };
      }
      
      case "get_resolution_stats": {
        const { issue_type, time_period = "30d" } = args;
        
        // Calculate time filter
        const now = clock.now();
        const timeFilters: Record<string, Date> = {
          "7d": new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
          "30d": new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
          "90d": new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000),
          "all": new Date(0)
        };
        const startDate = timeFilters[time_period] || timeFilters["30d"];
        
        // TENANT SCOPE. `support_resolution_history` rows carry
        // `resolutionApproach` and `lessonLearned` — free text an AI wrote
        // about ONE organization's ticket, which can name that org, its
        // people, its properties. Read across tenants it lands in the context
        // of a model that is at that moment talking to a DIFFERENT paying
        // customer. This query had no organization predicate, and the tenancy
        // lint had never been able to read this function at all (its walkers
        // desynchronised on a nested template literal in the same file), so
        // nothing flagged it. Aggregates are no safer: platform-wide volumes and success
        // rates are Eighty Chains' numbers, not this customer's.
        const conditions = [gte(supportResolutionHistory.createdAt, startDate)];
        if (issue_type) {
          conditions.push(eq(supportResolutionHistory.issueType, issue_type));
        }
        
        const resolutions = await db.select()
          .from(supportResolutionHistory)
          .where(and(eq(supportResolutionHistory.organizationId, org.id), ...conditions));
        
        // Calculate stats
        const total = resolutions.length;
        const successful = resolutions.filter(r => r.wasSuccessful).length;
        const successRate = total > 0 ? Math.round((successful / total) * 100) : 0;
        
        // Group by issue type
        const byIssueType: Record<string, { total: number; successful: number }> = {};
        for (const res of resolutions) {
          if (!byIssueType[res.issueType]) {
            byIssueType[res.issueType] = { total: 0, successful: 0 };
          }
          byIssueType[res.issueType].total++;
          if (res.wasSuccessful) byIssueType[res.issueType].successful++;
        }
        
        // Find most common tools used
        const toolCounts: Record<string, number> = {};
        for (const res of resolutions.filter(r => r.wasSuccessful)) {
          const tools = (res.toolsUsed as string[]) || [];
          for (const tool of tools) {
            toolCounts[tool] = (toolCounts[tool] || 0) + 1;
          }
        }
        const topTools = Object.entries(toolCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([tool, count]) => ({ tool, count }));
        
        return {
          success: true,
          data: {
            timePeriod: time_period,
            issueTypeFilter: issue_type || "all",
            totalResolutions: total,
            successfulResolutions: successful,
            successRate: `${successRate}%`,
            byIssueType: Object.entries(byIssueType).map(([type, stats]) => ({
              issueType: type,
              total: stats.total,
              successful: stats.successful,
              successRate: `${Math.round((stats.successful / stats.total) * 100)}%`
            })),
            topToolsUsed: topTools,
            insights: successRate < 70 
              ? "Resolution rate is below target. Consider reviewing escalation patterns and common failure points."
              : successRate < 85
                ? "Resolution rate is good but could be improved. Look at issue types with lowest success rates."
                : "Excellent resolution rate! Keep up the good work."
          }
        };
      }
      
      case "get_best_resolution_approach": {
        const { issue_type } = args;
        
        // Get all resolutions for this issue type with variants
        const resolutions = await db.select()
        // TENANT SCOPE. `support_resolution_history` rows carry
        // `resolutionApproach` and `lessonLearned` — free text an AI wrote
        // about ONE organization's ticket, which can name that org, its
        // people, its properties. Read across tenants it lands in the context
        // of a model that is at that moment talking to a DIFFERENT paying
        // customer. This query had no organization predicate, and the tenancy
        // lint had never been able to read this function at all (its walkers
        // desynchronised on a nested template literal in the same file), so
        // nothing flagged it. Pax learns from THIS org's history.
          .from(supportResolutionHistory)
          .where(and(
            eq(supportResolutionHistory.organizationId, org.id),
            eq(supportResolutionHistory.issueType, issue_type),
          ))
          .orderBy(desc(supportResolutionHistory.createdAt));
        
        // Group by variant name
        const variantStats: Record<string, {
          total: number;
          successful: number;
          avgEffortScore: number;
          effortScoreCount: number;
          recentExample: string;
        }> = {};
        
        for (const res of resolutions) {
          const variant = res.variantName || "standard";
          if (!variantStats[variant]) {
            variantStats[variant] = { total: 0, successful: 0, avgEffortScore: 0, effortScoreCount: 0, recentExample: res.resolutionApproach };
          }
          variantStats[variant].total++;
          if (res.wasSuccessful) variantStats[variant].successful++;
          if (res.customerEffortScore) {
            variantStats[variant].avgEffortScore = 
              (variantStats[variant].avgEffortScore * variantStats[variant].effortScoreCount + res.customerEffortScore) / 
              (variantStats[variant].effortScoreCount + 1);
            variantStats[variant].effortScoreCount++;
          }
        }
        
        // Calculate success rates and rank
        const rankedVariants = Object.entries(variantStats)
          .map(([name, stats]) => ({
            variantName: name,
            successRate: stats.total > 0 ? Math.round((stats.successful / stats.total) * 100) : 0,
            totalAttempts: stats.total,
            successfulAttempts: stats.successful,
            avgCustomerEffort: stats.effortScoreCount > 0 ? Math.round(stats.avgEffortScore * 10) / 10 : null,
            sampleApproach: stats.recentExample
          }))
          .sort((a, b) => {
            // Primary: success rate, secondary: lower effort
            if (b.successRate !== a.successRate) return b.successRate - a.successRate;
            if (a.avgCustomerEffort && b.avgCustomerEffort) {
              return a.avgCustomerEffort - b.avgCustomerEffort;
            }
            return b.totalAttempts - a.totalAttempts; // Prefer more data
          });
        
        const bestVariant = rankedVariants[0];
        const minDataPoints = 5;
        
        return {
          success: true,
          data: {
            issueType: issue_type,
            totalResolutions: resolutions.length,
            rankedApproaches: rankedVariants,
            recommendation: bestVariant 
              ? bestVariant.totalAttempts >= minDataPoints
                ? `Best approach: "${bestVariant.variantName}" with ${bestVariant.successRate}% success rate (${bestVariant.totalAttempts} attempts)`
                : `Preliminary data suggests "${bestVariant.variantName}" but more data needed (only ${bestVariant.totalAttempts} attempts)`
              : "No resolution data available for this issue type yet",
            tip: "Use log_resolution_variant to track which approach you use for A/B testing"
          }
        };
      }
      
      case "log_resolution_variant": {
        const { issue_type, variant_name, resolution_approach, was_successful, lesson_learned, customer_effort_score, tools_used } = args;
        
        await db.insert(supportResolutionHistory).values({
          organizationId: org.id,
          ticketId: ticketId || null,
          issueType: issue_type,
          variantName: variant_name,
          resolutionApproach: resolution_approach,
          wasSuccessful: was_successful,
          lessonLearned: lesson_learned || null,
          customerEffortScore: customer_effort_score || null,
          toolsUsed: tools_used || null
        });
        
        // Also save to user memory
        await db.insert(paxMemory).values({
          organizationId: org.id,
          userId: org.ownerId,
          memoryType: "solution_tried",
          key: `variant_${variant_name}_${issue_type}_${clock.nowMs()}`,
          value: { 
            summary: `Tried ${variant_name} approach for ${issue_type}: ${was_successful ? "SUCCESS" : "FAILED"}`,
            issueType: issue_type,
            variantName: variant_name,
            toolsUsed: tools_used,
            wasSuccessful: was_successful,
            customerEffortScore: customer_effort_score,
            timestamp: clock.now().toISOString()
          } as any,
          importance: was_successful ? 7 : 8, // Higher importance for failures to avoid repeating
          sourceTicketId: ticketId
        });
        
        return {
          success: true,
          data: { 
            logged: true, 
            issueType: issue_type,
            variantName: variant_name,
            wasSuccessful: was_successful,
            message: `A/B test resolution logged for variant "${variant_name}". This helps optimize future resolutions.`
          }
        };
      }
      
      case "predict_potential_issues": {
        const { check_types = ["all"] } = args;
        const { proactiveMonitor } = await import("../services/proactiveMonitor");
        const { getAllUsageLimits } = await import("../services/usageLimits");
        
        const predictions: any[] = [];
        const shouldCheck = (type: string) => check_types.includes("all") || check_types.includes(type);
        
        // Check activity drop
        if (shouldCheck("activity_drop")) {
          const activityResult = await proactiveMonitor.checkActivityDrop(org.id);
          if (activityResult.hasAnomaly) {
            predictions.push({
              type: "activity_drop",
              severity: "warning",
              prediction: "User engagement is declining significantly",
              details: activityResult.details,
              recommendation: "Check if the user is experiencing issues or needs assistance"
            });
          }
        }
        
        // Check error patterns
        if (shouldCheck("error_pattern")) {
          const errorResult = await proactiveMonitor.checkErrorPatterns(org.id);
          if (errorResult.hasPattern) {
            predictions.push({
              type: "error_pattern",
              severity: "warning",
              prediction: "Unusual error pattern detected",
              details: errorResult.details,
              recommendation: "Investigate recent errors and consider proactive outreach"
            });
          }
        }
        
        // Check quota usage
        if (shouldCheck("quota_usage")) {
          const usageLimits = await getAllUsageLimits(org.id);
          for (const [resource, usage] of Object.entries(usageLimits.usage)) {
            if (usage.percentage && usage.percentage >= 75) {
              predictions.push({
                type: "quota_approaching",
                severity: usage.percentage >= 90 ? "critical" : "warning",
                prediction: `${resource} usage at ${usage.percentage}%`,
                details: { resource, current: usage.current, limit: usage.limit, percentage: usage.percentage },
                recommendation: usage.percentage >= 90 
                  ? "User is about to hit their limit - suggest upgrading"
                  : "Proactively inform user about usage levels"
              });
            }
          }
        }
        
        // Check data integrity
        if (shouldCheck("data_integrity")) {
          const integrityIssues = await proactiveMonitor.checkDataIntegrity(org.id);
          for (const issue of integrityIssues) {
            predictions.push({
              type: "data_integrity",
              severity: issue.count > 10 ? "warning" : "info",
              prediction: issue.description,
              details: issue,
              recommendation: "Run check_data_integrity for the org-scoped detail. These are reported, not auto-repaired — data deletion is a founder-only action, so escalate if a repair is actually needed."
            });
          }
        }
        
        return {
          success: true,
          data: {
            predictionCount: predictions.length,
            predictions,
            summary: predictions.length > 0
              ? `Found ${predictions.length} potential issue(s) that may need attention`
              : "No potential issues detected at this time",
            tip: "Use send_proactive_warning to alert the user about critical predictions"
          }
        };
      }
      
      case "send_proactive_warning": {
        const { warning_type, severity, message, recommended_action, auto_resolve_possible } = args;
        
        // Create an alert in the system directly
        await db.insert(systemAlerts).values({
          organizationId: org.id,
          type: warning_type,
          severity: severity,
          title: `Proactive Warning: ${warning_type.replace(/_/g, ' ')}`,
          message: message,
          metadata: { recommendedAction: recommended_action, autoResolvePossible: auto_resolve_possible }
        });
        
        // Also save to memory for context
        await db.insert(paxMemory).values({
          organizationId: org.id,
          userId: org.ownerId,
          memoryType: "context",
          key: `proactive_warning_${warning_type}_${clock.nowMs()}`,
          value: {
            summary: `Posted an in-app proactive warning about ${warning_type}`,
            warningType: warning_type,
            severity,
            message,
            recommendedAction: recommended_action,
            timestamp: clock.now().toISOString()
          } as any,
          importance: severity === "critical" ? 9 : severity === "warning" ? 7 : 5,
          sourceTicketId: ticketId
        });
        
        // "Posted in-app", not "sent to user" (2026-12-19): the only effect
        // is the system_alerts row above. Nothing emails or texts it.
        return {
          success: true,
          data: {
            postedInApp: true,
            emailSent: false,
            type: warning_type,
            severity,
            autoResolvePossible: auto_resolve_possible,
            message: `Warning posted in the app as an alert on the account; it was not emailed or texted.${auto_resolve_possible ? " You can offer to auto-resolve this issue." : ""}`
          }
        };
      }
      
      case "run_account_health_check": {
        const { check_areas = ["all"] } = args;
        const shouldCheck = (area: string) => check_areas.includes("all") || check_areas.includes(area);
        
        const healthIssues: any[] = [];
        const healthChecks: any = {};
        
        // Check subscription status
        if (shouldCheck("subscription")) {
          healthChecks.subscription = {
            tier: org.subscriptionTier,
            status: org.subscriptionStatus,
            isFounder: org.isFounder
          };
          
          if (org.subscriptionStatus === "past_due") {
            healthIssues.push({
              area: "subscription",
              severity: "critical",
              issue: "Subscription is past due",
              recommendation: "Payment method needs to be updated"
            });
          } else if (org.subscriptionStatus === "canceled") {
            healthIssues.push({
              area: "subscription",
              severity: "warning",
              issue: "Subscription has been canceled",
              recommendation: "Consider reactivating to maintain access to features"
            });
          }
        }
        
        // Check data integrity
        if (shouldCheck("data_integrity")) {
          const { proactiveMonitor } = await import("../services/proactiveMonitor");
          const integrityIssues = await proactiveMonitor.checkDataIntegrity(org.id);
          
          healthChecks.dataIntegrity = {
            issuesFound: integrityIssues.length,
            issues: integrityIssues
          };
          
          for (const issue of integrityIssues) {
            healthIssues.push({
              area: "data_integrity",
              severity: issue.count > 10 ? "warning" : "info",
              issue: issue.description,
              recommendation: "Run check_data_integrity for detail; escalate to repair — data deletion is founder-only."
            });
          }
        }
        
        // Check API health
        if (shouldCheck("api_health")) {
          const { healthCheckService } = await import("../services/healthCheck");
          const healthResults = await healthCheckService.checkAll();
          
          healthChecks.apiHealth = {
            overall: healthResults.overall,
            services: healthResults.services.map(s => ({
              name: s.name,
              status: s.status,
              latency: s.latency
            }))
          };
          
          const unhealthyServices = healthResults.services.filter(s => s.status !== "healthy");
          for (const svc of unhealthyServices) {
            healthIssues.push({
              area: "api_health",
              severity: (svc.status as string) === "unhealthy" ? "critical" : "warning",
              issue: `${svc.name} service is ${svc.status}`,
              recommendation: `Check ${svc.name} connectivity and configuration`
            });
          }
        }
        
        // Check usage limits
        if (shouldCheck("usage_limits")) {
          const { getAllUsageLimits } = await import("../services/usageLimits");
          const usageLimits = await getAllUsageLimits(org.id);
          
          healthChecks.usageLimits = usageLimits;
          
          for (const [resource, usage] of Object.entries(usageLimits.usage)) {
            if (usage.percentage && usage.percentage >= 90) {
              healthIssues.push({
                area: "usage_limits",
                severity: "critical",
                issue: `${resource} usage at ${usage.percentage}%`,
                recommendation: "Consider upgrading plan or managing usage"
              });
            } else if (usage.percentage && usage.percentage >= 75) {
              healthIssues.push({
                area: "usage_limits",
                severity: "warning",
                issue: `${resource} usage at ${usage.percentage}%`,
                recommendation: "Monitor usage closely"
              });
            }
          }
        }
        
        // Check integrations
        if (shouldCheck("integrations")) {
          healthChecks.integrations = {
            stripeConfigured: !!org.stripeCustomerId,
            onboardingComplete: org.onboardingCompleted
          };
          
          if (!org.onboardingCompleted) {
            healthIssues.push({
              area: "integrations",
              severity: "info",
              issue: "Onboarding not completed",
              recommendation: "Guide user through remaining onboarding steps"
            });
          }
        }
        
        // Calculate overall health score
        let healthScore = 100;
        for (const issue of healthIssues) {
          if (issue.severity === "critical") healthScore -= 25;
          else if (issue.severity === "warning") healthScore -= 10;
          else if (issue.severity === "info") healthScore -= 2;
        }
        healthScore = Math.max(0, healthScore);
        
        return {
          success: true,
          data: {
            healthScore,
            healthGrade: healthScore >= 90 ? "A" : healthScore >= 75 ? "B" : healthScore >= 60 ? "C" : healthScore >= 40 ? "D" : "F",
            issuesFound: healthIssues.length,
            issues: healthIssues,
            checks: healthChecks,
            summary: healthIssues.length === 0 
              ? "Account is in excellent health!"
              : `Found ${healthIssues.length} issue(s) requiring attention`
          }
        };
      }
      
      case "schedule_proactive_outreach": {
        // Says only what is real (2026-12-19, support remedy honesty). The
        // email branch was a comment — "would be handled by a job queue
        // system; for now, we just track the intent" — that pushed "email"
        // into the channel list, so the customer was told outreach was
        // "scheduled via email and in_app_notification" when no email was
        // queued, sent or scheduled anywhere. The one real effect is the
        // in-app alert; email is refused in words, never reported.
        const { outreach_type, subject, message, urgency, issue_type } = args;
        const wantsEmail = outreach_type === "email" || outreach_type === "both";
        const wantsInApp = outreach_type === "in_app_notification" || outreach_type === "both";

        if (!wantsInApp) {
          return toolRefusal({
            what: "No email was sent or scheduled",
            why: "Support cannot email you from here",
            unlock: "Ask me to post it as an alert in the app instead",
          });
        }

        await db.insert(systemAlerts).values({
          organizationId: org.id,
          type: "proactive_outreach",
          severity: urgency === "high" ? "critical" : urgency === "medium" ? "warning" : "info",
          title: subject,
          message: message,
          metadata: { issueType: issue_type, source: "pax_outreach" }
        });

        // Log to memory — what happened, not what was asked for.
        await db.insert(paxMemory).values({
          organizationId: org.id,
          userId: org.ownerId,
          memoryType: "context",
          key: `outreach_${clock.nowMs()}`,
          value: {
            summary: `Posted an in-app alert: ${subject}`,
            outreachType: outreach_type,
            channels: ["in_app_notification"],
            urgency,
            issueType: issue_type,
            timestamp: clock.now().toISOString()
          } as any,
          importance: urgency === "high" ? 8 : urgency === "medium" ? 6 : 4,
          sourceTicketId: ticketId
        });

        return {
          success: true,
          data: {
            postedInApp: true,
            emailSent: false,
            channels: ["in_app_notification"],
            subject,
            urgency,
            message: wantsEmail
              ? "Posted in the app as an alert on the account. No email was sent: support cannot email from here."
              : "Posted in the app as an alert on the account."
          }
        };
      }
      
      case "get_account_health_score": {
        // Quick health score calculation
        let score = 100;
        const factors: any[] = [];
        
        // Subscription health
        if (org.subscriptionStatus === "past_due") {
          score -= 30;
          factors.push({ factor: "subscription_past_due", impact: -30 });
        } else if (org.subscriptionStatus === "canceled") {
          score -= 20;
          factors.push({ factor: "subscription_canceled", impact: -20 });
        }
        
        // Check for active alerts
        const { proactiveMonitor } = await import("../services/proactiveMonitor");
        const alerts = await proactiveMonitor.getActiveAlerts(org.id);
        const criticalAlerts = alerts.filter((a: any) => a.severity === "critical").length;
        const warningAlerts = alerts.filter((a: any) => a.severity === "warning").length;
        
        if (criticalAlerts > 0) {
          score -= criticalAlerts * 15;
          factors.push({ factor: "critical_alerts", count: criticalAlerts, impact: -criticalAlerts * 15 });
        }
        if (warningAlerts > 0) {
          score -= warningAlerts * 5;
          factors.push({ factor: "warning_alerts", count: warningAlerts, impact: -warningAlerts * 5 });
        }
        
        // Check usage limits
        const { getAllUsageLimits } = await import("../services/usageLimits");
        const usageLimits = await getAllUsageLimits(org.id);
        
        for (const [resource, usage] of Object.entries(usageLimits.usage)) {
          if (usage.percentage && usage.percentage >= 95) {
            score -= 10;
            factors.push({ factor: `${resource}_at_limit`, percentage: usage.percentage, impact: -10 });
          } else if (usage.percentage && usage.percentage >= 80) {
            score -= 5;
            factors.push({ factor: `${resource}_high_usage`, percentage: usage.percentage, impact: -5 });
          }
        }
        
        // Onboarding completion bonus
        if (org.onboardingCompleted) {
          factors.push({ factor: "onboarding_complete", impact: 0 });
        } else {
          score -= 5;
          factors.push({ factor: "onboarding_incomplete", impact: -5 });
        }
        
        score = Math.max(0, Math.min(100, score));
        
        return {
          success: true,
          data: {
            healthScore: score,
            healthGrade: score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F",
            factors,
            recommendation: score >= 90 
              ? "Account is healthy! No immediate action needed."
              : score >= 70
                ? "Account has some minor issues. Consider addressing the factors below."
                : "Account needs attention. Please review the critical factors."
          }
        };
      }
      
      case "generate_tutorial": {
        const { topic, user_context, skill_level = "beginner" } = args;
        
        // Tutorial templates for common workflows
        const tutorials: Record<string, any> = {
          add_lead: {
            title: "Adding a New Lead",
            estimatedTime: "2-3 minutes",
            steps: [
              { step: 1, action: "Navigate to the Leads page", path: "/leads", tip: "Click 'Leads' in the sidebar" },
              { step: 2, action: "Click the 'Add Lead' button", element: "button-add-lead", tip: "Located in the top right corner" },
              { step: 3, action: "Fill in the lead details", fields: ["name", "email", "phone", "source"], tip: "At minimum, provide a name and contact method" },
              { step: 4, action: "Set lead status and priority", fields: ["status", "priority"], tip: "Use 'Hot' for high-priority leads" },
              { step: 5, action: "Click 'Save' to create the lead", element: "button-save", expectedResult: "Lead appears in your list" }
            ],
            proTips: skill_level !== "beginner" ? ["Use CSV import for bulk leads", "Set up automation rules for lead assignment"] : []
          },
          create_property: {
            title: "Creating a Property Record",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Navigate to Properties", path: "/properties", tip: "Click 'Properties' in the sidebar" },
              { step: 2, action: "Click 'Add Property'", element: "button-add-property", tip: "Blue button in top right" },
              { step: 3, action: "Enter property address", fields: ["address", "city", "state", "zip"], tip: "Full address helps with map display and boundary lookup" },
              { step: 4, action: "Add property details", fields: ["acreage", "parcel_id", "county"], tip: "APN/Parcel ID is important for county records" },
              { step: 5, action: "Set asking price and market value", fields: ["asking_price", "market_value"], tip: "These help with deal analysis" },
              { step: 6, action: "Save the property", element: "button-save", expectedResult: "Property card appears with map preview" }
            ],
            proTips: skill_level !== "beginner" ? ["Click 'Fetch Boundaries' to auto-load parcel data", "Link properties to deals for tracking"] : []
          },
          manage_deals: {
            title: "Managing Your Deals Pipeline",
            estimatedTime: "3-4 minutes",
            steps: [
              { step: 1, action: "Navigate to Deals", path: "/deals", tip: "Click 'Deals' in the sidebar" },
              { step: 2, action: "View your pipeline", element: "deal-board", tip: "Deals are organized in Kanban columns by stage" },
              { step: 3, action: "Create a new deal", element: "button-add-deal", tip: "Or convert from an existing property" },
              { step: 4, action: "Link to property and set type", fields: ["property", "deal_type", "stage"], tip: "Choose Acquisition or Disposition" },
              { step: 5, action: "Drag deal to update stage", tip: "Move cards between columns to update status" },
              { step: 6, action: "Add notes and documents", tip: "Click on deal card to add details" }
            ],
            proTips: skill_level !== "beginner" ? ["Use Pax AI for deal analysis", "Set up automated follow-ups when deals move stages"] : []
          },
          send_campaign: {
            title: "Sending a Marketing Campaign",
            estimatedTime: "5-7 minutes",
            steps: [
              { step: 1, action: "Navigate to Campaigns", path: "/campaigns", tip: "Under Marketing section" },
              { step: 2, action: "Click 'New Campaign'", element: "button-new-campaign" },
              { step: 3, action: "Select campaign type", options: ["direct_mail", "email", "sms"], tip: "Choose based on your audience" },
              { step: 4, action: "Set target audience", tip: "Filter leads by status, location, or custom criteria" },
              { step: 5, action: "Design your message", tip: "Use templates or create custom content" },
              { step: 6, action: "Review and schedule", tip: "Preview before sending, schedule for optimal timing" },
              { step: 7, action: "Launch campaign", element: "button-launch", expectedResult: "Campaign status shows 'Active'" }
            ],
            proTips: skill_level !== "beginner" ? ["A/B test subject lines", "Track response rates in campaign analytics"] : []
          },
          track_payments: {
            title: "Tracking Payments & Notes",
            estimatedTime: "3-4 minutes",
            steps: [
              { step: 1, action: "Navigate to Finance", path: "/finance", tip: "Click 'Finance' in the sidebar" },
              { step: 2, action: "View your notes portfolio", tip: "See all seller-financed notes in one place" },
              { step: 3, action: "Record a payment", element: "button-record-payment", tip: "Click on a note to record payment" },
              { step: 4, action: "Enter payment details", fields: ["amount", "payment_date", "payment_method"] },
              { step: 5, action: "View amortization schedule", tip: "See remaining balance and payment history" },
              { step: 6, action: "Set up payment reminders", tip: "Automate reminders for upcoming payments" }
            ],
            proTips: skill_level !== "beginner" ? ["Generate promissory notes automatically", "Set up Stripe Connect for automated collection"] : []
          },
          use_ai_agents: {
            title: "Using AI Agents",
            estimatedTime: "4-5 minutes",
            steps: [
              { step: 1, action: "Open Command Center", path: "/ai", tip: "Click the AI icon or navigate to Command Center" },
              { step: 2, action: "Choose your agent", options: ["Pax (Executive)", "Pax (Support)"], tip: "Pax helps with business tasks, Pax with support" },
              { step: 3, action: "Describe what you need", tip: "Be specific: 'Analyze the deal at 123 Main St'" },
              { step: 4, action: "Review agent suggestions", tip: "AI will show analysis, recommendations, or take actions" },
              { step: 5, action: "Approve or modify actions", tip: "Some actions require your approval" },
              { step: 6, action: "View results", tip: "Results are saved and linked to relevant records" }
            ],
            proTips: skill_level !== "beginner" ? ["Chain multiple requests for complex workflows", "Review agent task history in Activity Log"] : []
          },
          import_data: {
            title: "Importing Data",
            estimatedTime: "5-10 minutes",
            steps: [
              { step: 1, action: `Open ${PLACE_TEXT.importExport} (or Deals → Leads → Import CSV for leads)`, path: "/settings" },
              { step: 2, action: "Select data type", options: ["leads", "properties", "contacts"], tip: "Choose what you're importing" },
              { step: 3, action: "Download template", tip: "Use our CSV template for best results" },
              { step: 4, action: "Prepare your file", tip: "Match columns to template headers" },
              { step: 5, action: "Upload CSV file", element: "dropzone-upload" },
              { step: 6, action: "Map columns", tip: "Match your columns to system fields" },
              { step: 7, action: "Review and import", tip: "Check preview before final import" }
            ],
            proTips: skill_level !== "beginner" ? ["Clean data before import to avoid duplicates", "Use bulk update for existing records"] : []
          },
          export_reports: {
            title: "Exporting Reports",
            estimatedTime: "2-3 minutes",
            steps: [
              { step: 1, action: "Navigate to desired data page", tip: "Leads, Properties, Deals, or Finance" },
              { step: 2, action: "Apply any filters", tip: "Filter to get exactly the data you need" },
              { step: 3, action: "Click Export button", element: "button-export" },
              { step: 4, action: "Select format", options: ["CSV", "PDF"], tip: "CSV for spreadsheets, PDF for reports" },
              { step: 5, action: "Download file", expectedResult: "File downloads to your computer" }
            ],
            proTips: skill_level !== "beginner" ? ["Schedule recurring exports", "Use saved views for consistent reporting"] : []
          },
          configure_settings: {
            title: "Configuring Account Settings",
            estimatedTime: "5-8 minutes",
            steps: [
              { step: 1, action: "Navigate to Settings", path: "/settings", tip: "Click Settings in the sidebar" },
              { step: 2, action: "Review Organization settings", tip: "Company name, logo, time zone" },
              { step: 3, action: "Configure Integrations", path: "/settings/integrations", tip: "Connect external services" },
              { step: 4, action: "Set up Team Members", path: "/settings", tip: "Invite team members, assign roles" },
              { step: 5, action: "Review Subscription", path: "/settings", tip: "Manage plan and payment method" }
            ],
            proTips: skill_level !== "beginner" ? ["Set up BYOK for custom API keys", "Configure custom fields for your workflow"] : []
          },
          manage_team: {
            title: "Managing Your Team",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: `Open ${PLACE_TEXT.invite}`, path: "/settings" },
              { step: 2, action: "Find the 'Invite team members' card", element: "input-invite-email" },
              { step: 3, action: "Enter email address", tip: "Eighty Chains emails the invitation when email delivery is set up; otherwise you get a link to send them yourself" },
              { step: 4, action: "Assign role", options: ["Admin", "Member", "Viewer"], tip: "Roles determine what they can access" },
              { step: 5, action: "Click Send invite", element: "button-send-invite", expectedResult: "Member appears in pending invites, with Resend email and New link if they need it" },
              { step: 6, action: "Manage existing members", tip: "Click on member to edit role or remove" }
            ],
            proTips: skill_level !== "beginner" ? ["Use Admin role sparingly", "Set up team dashboards for performance tracking"] : []
          }
        };
        
        const tutorial = tutorials[topic];
        
        if (!tutorial) {
          return toolRefusal({
            what: "There is no walkthrough on that topic",
            why: "It is not one of the guides written so far",
            unlock: "Ask the question in your own words and I will answer it directly, or open Help",
          });
        }
        
        // Enhance with user context if provided
        if (user_context) {
          tutorial.contextNote = `Based on your goal: "${user_context}"`;
        }
        
        return {
          success: true,
          data: {
            topic,
            skillLevel: skill_level,
            tutorial,
            tip: "Follow the steps in order. Click on the 'path' links to navigate directly to each page."
          }
        };
      }
      
      case "get_feature_walkthrough": {
        const { feature, current_page } = args;
        
        // Map features to walkthrough data
        const walkthroughs: Record<string, any> = {
          "map": {
            name: "Interactive Map",
            location: "Properties page and Property Detail",
            keyActions: [
              "Click on map to view property boundaries",
              "Use zoom controls to navigate",
              "Toggle layers (satellite, terrain, parcel boundaries)",
              "Click 'Fetch Boundaries' to load parcel data",
              "Use measurement tools for distance/area"
            ],
            tips: ["Enable satellite view for better context", "Parcel boundaries auto-load when available"]
          },
          "ai_chat": {
            name: "AI Assistant Chat",
            location: "/ai or Command Center",
            keyActions: [
              "Type your request in natural language",
              "Mention specific properties or deals by name",
              "Ask for analysis, research, or actions",
              "Review AI suggestions before approving",
              "Check task history for previous requests"
            ],
            tips: ["Be specific about what you need", "Pax can research, analyze, and take actions"]
          },
          "deal_pipeline": {
            name: "Deal Pipeline",
            location: "/deals",
            keyActions: [
              "Drag cards between columns to update stage",
              "Click card to view deal details",
              "Use filters to find specific deals",
              "Add notes and documents to deals",
              "Track acquisition vs disposition separately"
            ],
            tips: ["Set up automations for stage transitions", "Link deals to properties for full context"]
          },
          "bulk_actions": {
            name: "Bulk Actions",
            location: "Leads and Properties pages",
            keyActions: [
              "Select multiple items using checkboxes",
              "Click 'Bulk Actions' menu",
              "Choose action (update status, assign, delete, export)",
              "Confirm the action",
              "View results in activity log"
            ],
            tips: ["Use filters first to narrow selection", "Some actions can't be undone"]
          },
          "saved_views": {
            name: "Saved Views",
            location: "Leads, Properties, Deals pages",
            keyActions: [
              "Apply filters and column settings",
              "Click 'Save View'",
              "Name your view",
              "Access saved views from dropdown",
              "Share views with team members"
            ],
            tips: ["Create views for common workflows", "Default view is used when page loads"]
          }
        };
        
        const walkthrough = walkthroughs[feature.toLowerCase().replace(/\s+/g, "_")] || walkthroughs[feature.toLowerCase()];
        
        if (!walkthrough) {
          return {
            success: true,
            data: {
              found: false,
              feature,
              message: `No specific walkthrough found for "${feature}". Try asking me about how to use this feature and I'll guide you step by step.`,
              availableWalkthroughs: Object.keys(walkthroughs)
            }
          };
        }
        
        return {
          success: true,
          data: {
            found: true,
            walkthrough,
            currentPage: current_page,
            navigation: walkthrough.location !== current_page 
              ? `Navigate to ${walkthrough.location} to use this feature`
              : "You're already on the right page!"
          }
        };
      }
      
      case "suggest_next_steps": {
        const { current_task, goal } = args;
        
        // Get user's current state
        const [leadCount, propertyCount, dealCount] = await Promise.all([
          db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, org.id), isNull(leads.deletedAt))),
          db.select({ count: count() }).from(properties).where(eq(properties.organizationId, org.id)),
          db.select({ count: count() }).from(deals).where(eq(deals.organizationId, org.id))
        ]);
        
        const suggestions: any[] = [];
        
        // Suggest based on current state
        if (leadCount[0]?.count === 0) {
          suggestions.push({
            priority: 1,
            action: "Add your first leads",
            reason: "Leads are the foundation of your pipeline",
            tutorialTopic: "add_lead"
          });
        }
        
        if (propertyCount[0]?.count === 0) {
          suggestions.push({
            priority: 2,
            action: "Create property records",
            reason: "Track the properties you're working with",
            tutorialTopic: "create_property"
          });
        }
        
        if (dealCount[0]?.count === 0 && propertyCount[0]?.count > 0) {
          suggestions.push({
            priority: 1,
            action: "Create your first deal",
            reason: "Move properties through your acquisition or disposition pipeline",
            tutorialTopic: "manage_deals"
          });
        }
        
        if (!org.onboardingCompleted) {
          suggestions.push({
            priority: 1,
            action: "Complete onboarding",
            reason: "Unlock all features and get personalized setup",
            path: "/onboarding"
          });
        }
        
        // Goal-based suggestions
        if (goal) {
          const goalLower = goal.toLowerCase();
          if (goalLower.includes("market") || goalLower.includes("campaign") || goalLower.includes("mail")) {
            suggestions.push({
              priority: 1,
              action: "Set up a marketing campaign",
              reason: "Reach potential sellers with targeted outreach",
              tutorialTopic: "send_campaign"
            });
          }
          if (goalLower.includes("payment") || goalLower.includes("note") || goalLower.includes("finance")) {
            suggestions.push({
              priority: 1,
              action: "Set up payment tracking",
              reason: "Track seller-financed notes and payments",
              tutorialTopic: "track_payments"
            });
          }
          if (goalLower.includes("ai") || goalLower.includes("automat") || goalLower.includes("agent")) {
            suggestions.push({
              priority: 1,
              action: "Try the AI agents",
              reason: "Get AI-powered analysis and automation",
              tutorialTopic: "use_ai_agents"
            });
          }
        }
        
        // Sort by priority
        suggestions.sort((a, b) => a.priority - b.priority);
        
        return {
          success: true,
          data: {
            currentTask: current_task,
            goal,
            suggestions: suggestions.slice(0, 5),
            dataSnapshot: {
              leads: leadCount[0]?.count || 0,
              properties: propertyCount[0]?.count || 0,
              deals: dealCount[0]?.count || 0,
              onboardingComplete: org.onboardingCompleted
            },
            tip: suggestions.length > 0 
              ? "Use generate_tutorial to get detailed steps for any suggestion"
              : "You're making great progress! Keep exploring features or ask me for help with specific tasks."
          }
        };
      }
      
      case "learn_from_human_resolution": {
        // `ticket_id` is an LLM tool argument — a number the MODEL chooses, from
        // inside a customer-facing chat, which makes it attacker-influencable by
        // prompt injection. `org` is the authenticated caller's organization and
        // is what bounds it; the service now refuses a ticket outside it.
        const { ticket_id } = args;
        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.learnFromHumanResolution(org.id, ticket_id);
        
        return {
          success: result.learned,
          data: result.learned 
            ? { message: "Successfully learned from human resolution", entry: result.learningEntry }
            : { reason: "Nothing was learned from that ticket; it may not have a person's resolution on it yet." }
        };
      }
      
      case "trace_root_cause": {
        const { symptoms, error_context } = args;
        const { paxLearningService } = await import("../services/paxLearning");
        const trace = await paxLearningService.traceRootCause(org.id, error_context || {}, symptoms);
        
        return {
          success: true,
          data: {
            rootCause: trace.rootCause,
            confidence: trace.confidence,
            affectedLayers: trace.affectedLayers,
            trace: trace.trace,
            suggestedFix: trace.suggestedFix
          }
        };
      }
      
      case "detect_bulk_issue": {
        // `issue_pattern` is model-authored from the user's own message, so it
        // is attacker-influencable. `org` is the authenticated caller's
        // organization and is what bounds the search — see the note on
        // detectBulkIssue. Without it this returned other tenants' org ids to
        // the user, which is the enumeration DEFECT-0030 patched downstream.
        const { issue_pattern } = args;
        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.detectBulkIssue(org.id, issue_pattern);
        
        return {
          success: true,
          data: {
            isSystemic: result.isSystemic,
            affectedCount: result.affectedCount,
            affectedOrgs: result.affectedOrgs,
            pattern: result.pattern,
            recommendedAction: result.recommendedAction
          }
        };
      }
      
      case "apply_bulk_fix": {
        const { issue_type, fix_action, affected_org_ids } = args;

        // DEFECT-0030: Validate that affected_org_ids only contains the authenticated user's org
        const unauthorizedOrgIds = (affected_org_ids as number[]).filter((id: number) => id !== org.id);
        if (unauthorizedOrgIds.length > 0) {
          logger.warn("apply_bulk_fix rejected: cross-org access attempt", {
            requestedOrgIds: affected_org_ids,
            authenticatedOrgId: org.id,
            unauthorizedOrgIds,
          });
          return toolRefusal({
            what: "The fix was not applied",
            why: "It named accounts other than yours, and a fix here only ever touches your own account",
            unlock: "Ask for the fix on your own account only",
          });
        }

        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.applyBulkFix(issue_type, fix_action, affected_org_ids);

        // Report what the fix DID (2026-12-19): only an org whose action
        // changed something counts as fixed, and a fix that changed nothing
        // says so instead of "Successfully applied". The old message also
        // carried a `notifications` count that nothing ever sent.
        if (result.failedOrgs.length > 0) {
          return toolFailure("The fix did not finish", "Try again in a minute, or reply here and a person on our team will look at it");
        }
        if (!result.success) {
          return {
            ...toolRefusal({
              what: "Nothing was changed by that fix",
              why: "There was nothing for it to do on your account, or it is not a fix support can run from here",
              unlock: "Reply here and a person on our team will look at it",
            }),
            data: {
              fixedCount: result.fixedCount,
              applied: false,
              outcomes: result.outcomes,
            },
          };
        }
        return {
          success: true,
          data: {
            fixedCount: result.fixedCount,
            applied: true,
            outcomes: result.outcomes,
            message: result.outcomes.map((o) => o.detail).join(" "),
          }
        };
      }
      
      case "check_external_service_status": {
        const { service } = args;
        const { externalStatusMonitor } = await import("../services/externalStatusMonitor");
        
        if (service === "all") {
          const statuses = await externalStatusMonitor.getAllStatuses();
          const outages = await externalStatusMonitor.detectOutages();
          
          return {
            success: true,
            data: {
              services: statuses,
              outages: outages.map(o => ({
                service: o.service,
                status: o.status.status,
                impact: o.impact,
                message: o.status.message
              })),
              hasOutages: outages.length > 0
            }
          };
        } else {
          const status = await externalStatusMonitor.getServiceStatus(service);
          return {
            success: true,
            data: {
              service,
              status: status.status,
              latency: status.latency,
              message: status.message,
              isHealthy: status.status === "operational"
            }
          };
        }
      }
      
      case "analyze_screenshot": {
        const { image_url, user_description } = args;
        
        try {
          const openai = getOpenAIClient();
          const response = await meteredChatCompletion(openai, {
            model: "openai/gpt-4o",
            messages: [
              {
                role: "system",
                content: `You are a UI/UX analyst for Eighty Chains, a real estate management platform. 
                Analyze the screenshot to identify:
                1. What page/feature is shown
                2. Any visible errors or issues
                3. UI elements that appear broken or misaligned
                4. Suggestions for what might be causing the user's problem
                
                Return JSON: { page: string, issues: string[], possibleCauses: string[], suggestedActions: string[] }`
              },
              {
                role: "user",
                content: [
                  { type: "text", text: `User's description: ${user_description || "No description provided"}` },
                  { type: "image_url", image_url: { url: image_url } }
                ]
              }
            ],
            response_format: { type: "json_object" },
            max_tokens: 1000
          }, { taskType: "support_chat", orgId: org.id, origin: "customer" });
          
          const analysis = JSON.parse(response.choices[0].message.content || "{}");
          
          return {
            success: true,
            data: {
              page: analysis.page,
              issues: analysis.issues || [],
              possibleCauses: analysis.possibleCauses || [],
              suggestedActions: analysis.suggestedActions || []
            }
          };
        } catch (error: any) {
          logger.warn("[support-tool] screenshot analysis failed", { metadata: { err: error instanceof Error ? error.message : String(error) } });
          return toolFailure("The screenshot was not read");
        }
      }
      
      case "analyze_user_sentiment": {
        const { messages } = args;
        
        const frustrationIndicators = [
          "not working", "broken", "terrible", "awful", "frustrated", "angry",
          "waste", "useless", "worst", "hate", "ridiculous", "unacceptable",
          "still not", "again", "how many times", "nothing works", "give up"
        ];
        
        const combinedText = messages.join(" ").toLowerCase();
        const matchedIndicators = frustrationIndicators.filter(i => combinedText.includes(i));
        
        const exclamationCount = (messages.join("").match(/!/g) || []).length;
        const capsRatio = (messages.join("").match(/[A-Z]/g) || []).length / 
                         (messages.join("").length || 1);
        
        let frustrationLevel: "low" | "medium" | "high" | "critical" = "low";
        let score = matchedIndicators.length * 15 + exclamationCount * 5 + (capsRatio > 0.3 ? 20 : 0);
        
        if (score >= 50) frustrationLevel = "critical";
        else if (score >= 30) frustrationLevel = "high";
        else if (score >= 15) frustrationLevel = "medium";
        
        const approaches: Record<string, string> = {
          low: "Standard helpful approach - provide clear solutions",
          medium: "Empathetic approach - acknowledge frustration, provide extra care",
          high: "Priority approach - immediate action, consider escalation",
          critical: "Escalation recommended - user needs immediate human attention"
        };
        
        return {
          success: true,
          data: {
            frustrationLevel,
            score,
            indicators: matchedIndicators,
            recommendedApproach: approaches[frustrationLevel],
            shouldEscalate: frustrationLevel === "critical"
          }
        };
      }
      
      case "get_contextual_suggestions": {
        const { current_page, partial_input } = args;
        
        const pageSuggestions: Record<string, string[]> = {
          "/leads": [
            "How do I add a new lead?",
            "Why isn't my lead list loading?",
            "How do I import leads from a CSV?",
            "How do I filter leads by status?",
            "How do I bulk update leads?"
          ],
          "/properties": [
            "How do I add a property?",
            "Why aren't parcel boundaries showing?",
            "How do I fetch property data?",
            "How do I export property list?",
            "How do I link a property to a deal?"
          ],
          "/deals": [
            "How do I create a deal?",
            "How do I move deals between stages?",
            "How do I track deal metrics?",
            "What's the difference between acquisition and disposition?",
            "How do I add notes to a deal?"
          ],
          "/finance": [
            "How do I record a payment?",
            "How do I view the amortization schedule?",
            "How do I set up payment reminders?",
            "How do I generate a promissory note?",
            "How do I connect Stripe for payments?"
          ],
          "/ai": [
            "What can Pax help me with?",
            "How do I use AI agents?",
            "How do I research a property with AI?",
            "How do I generate an offer letter?",
            "How do I analyze comps?"
          ],
          "/campaigns": [
            "How do I create a direct mail campaign?",
            "How do I set up email campaigns?",
            "How do I track campaign performance?",
            "Why isn't my campaign sending?",
            "How do I target specific leads?"
          ]
        };
        
        let suggestions = pageSuggestions[current_page] || [
          "How do I get started?",
          "What features are available?",
          "How do I contact support?",
          "How do I upgrade my account?",
          "Where can I find tutorials?"
        ];
        
        if (partial_input && partial_input.length > 2) {
          const inputLower = partial_input.toLowerCase();
          suggestions = suggestions.filter(s => 
            s.toLowerCase().includes(inputLower) ||
            inputLower.split(" ").some((word: string) => s.toLowerCase().includes(word))
          );
        }
        
        return {
          success: true,
          data: {
            currentPage: current_page,
            suggestions: suggestions.slice(0, 5),
            partialInput: partial_input
          }
        };
      }
      
      case "predict_user_issues": {
        const { paxLearningService } = await import("../services/paxLearning");
        const predictions = await paxLearningService.predictUserIssues(org.id);
        
        return {
          success: true,
          data: {
            predictions,
            hasUrgent: predictions.some(p => p.urgency === "high"),
            recommendation: predictions.length > 0 
              ? "Address high-urgency predictions first to prevent issues"
              : "No predicted issues at this time"
          }
        };
      }
      
      case "detect_data_integrity_issues": {
        const { paxLearningService } = await import("../services/paxLearning");
        const issues = await paxLearningService.detectDataIntegrityIssues(org.id);
        
        return {
          success: true,
          data: {
            issueCount: issues.length,
            issues,
            autoFixableCount: issues.filter(i => i.autoFixable).length,
            recommendation: issues.length > 0 
              ? "Some data issues detected. Auto-fixable issues can be resolved automatically."
              : "No data integrity issues found"
          }
        };
      }
      
      case "fix_data_integrity_issue": {
        const { issue_type } = args;
        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.fixDataIntegrityIssue(org.id, issue_type);

        // `fixed` is true only when rows changed, and `affectedRecords` is the
        // rows changed (2026-12-19). Nothing to fix is a finished check, not a
        // failure; something found and left alone is said plainly.
        if (!result.checked) {
          return toolRefusal({
            what: "That kind of data problem was not checked or changed",
            why: "It is not one support can repair automatically",
            unlock: "Reply here and a person on our team will look at it",
          });
        }
        if (result.fixed) {
          return {
            success: true,
            data: { fixed: true, affectedRecords: result.affectedRecords, found: result.found, details: result.details },
          };
        }
        if (result.found === 0) {
          return {
            success: true,
            data: { fixed: false, affectedRecords: 0, found: 0, nothingToFix: true, details: result.details },
          };
        }
        return {
          ...toolRefusal({
            what: `Found ${result.found} record(s) with this problem, and none was changed`,
            why: "It cannot be repaired automatically without guessing which record each one belongs with",
            unlock: "Reply here and a person on our team will re-link them with you",
          }),
          data: { fixed: false, affectedRecords: 0, found: result.found, details: result.details },
        };
      }
      
      case "check_integration_health": {
        // The customer's OWN connections, read from the records that hold
        // them (connectedAccountHealth.ts). This used to report Eighty Chains'
        // platform Stripe key as the customer's, read a Twilio column that
        // does not exist (so every customer was told credentials were
        // missing) and count Eighty Chains' env keys as the customer's Lob/Regrid.
        // A broken connection comes back with the place in the app where the
        // customer reconnects it: Eighty Chains never re-authenticates as them.
        const filter = ["stripe", "twilio", "lob", "regrid", "sendgrid", "mailbox"].includes(args.integration)
          ? args.integration
          : "all";
        const { readConnectedAccountHealth } = await import("../services/connectedAccountHealth");
        const health = await readConnectedAccountHealth(org.id, filter);
        return {
          success: true,
          data: {
            accounts: health.accounts,
            needsCustomer: health.needsCustomer,
            reconnect: health.accounts
              .filter((a) => a.state === "needs_reconnect" || a.state === "finish_setup")
              .map((a) => ({ what: a.label, why: a.detail, where: a.fixAt })),
          },
        };
      }
      
      case "detect_onboarding_stuck": {
        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.detectOnboardingStuck(org.id);
        
        return {
          success: true,
          data: {
            isStuck: result.isStuck,
            currentStep: result.currentStep,
            stuckDuration: result.stuckDuration,
            suggestedHelp: result.suggestedHelp,
            message: result.isStuck 
              ? `User appears stuck on onboarding step ${result.currentStep} for ${result.stuckDuration} hours`
              : org.onboardingCompleted 
                ? "Onboarding completed"
                : "User is actively progressing through onboarding"
          }
        };
      }
      
      case "apply_self_healing_fix": {
        const { issue_pattern } = args;
        const { paxLearningService } = await import("../services/paxLearning");
        const result = await paxLearningService.applySelfHealingFix(org.id, issue_pattern);
        
        return {
          success: result.applied,
          data: {
            applied: result.applied,
            action: result.action,
            result: result.result,
            message: result.applied 
              ? `Automatically applied fix: ${result.action}`
              : result.result
          }
        };
      }
      
      case "get_active_alerts": {
        const { proactiveMonitor } = await import("../services/proactiveMonitor");
        const alerts = await proactiveMonitor.getActiveAlerts(org.id);
        
        return {
          success: true,
          data: {
            alertCount: alerts.length,
            alerts: alerts.map(a => ({
              id: a.id,
              type: a.type || a.alertType,
              severity: a.severity,
              title: a.title,
              message: a.message,
              createdAt: a.createdAt
            }))
          }
        };
      }
      
      case "resolve_alert": {
        const { alert_id, resolution_details } = args;
        const { proactiveMonitor } = await import("../services/proactiveMonitor");

        // `alert_id` is MODEL-CHOSEN (it comes out of the tool call), so it is
        // exactly the caller-supplied id the org predicate exists for: Pax may
        // only resolve alerts belonging to the org it is answering for.
        const resolved = await proactiveMonitor.autoResolveAlert(
          Number(alert_id),
          typeof resolution_details === "string" ? resolution_details : "Resolved by Pax",
          "pax",
          { organizationId: org.id },
        );
        
        return {
          success: resolved,
          data: resolved 
            ? { alertId: alert_id, resolved: true, details: resolution_details }
            : { reason: "That alert was not resolved: it is already resolved, or it is not on this account." }
        };
      }
      
      case "retry_failed_jobs": {
        const { job_type, max_retries = 10 } = args;
        const { jobQueueService } = await import("../services/jobQueue");
        
        const jobTypes = job_type === "all" 
          ? ["email", "webhook", "payment_sync", "notification"]
          : [job_type];
        
        let totalRetried = 0;
        const results: any[] = [];
        
        for (const jt of jobTypes) {
          try {
            const retried = await jobQueueService.retryFailedJobs(jt, org.id, max_retries);
            totalRetried += retried;
            results.push({ type: jt, retriedCount: retried });
          } catch (err: any) {
            results.push({ type: jt, error: err.message });
          }
        }
        
        return {
          success: true,
          data: {
            totalRetried,
            results,
            message: totalRetried > 0 
              ? `Successfully queued ${totalRetried} failed jobs for retry.`
              : "No failed jobs found to retry."
          }
        };
      }
      
      // DELETED 2026-08-20 — clear_org_cache. It pushed the literal strings
      // "ai_context", "dashboard_metrics" and "property_boundaries" into a
      // local array and returned "Successfully cleared N cache(s). Fresh data
      // will be loaded on next request." It cleared nothing.
      //
      // Not wired, because no coherent org-scoped operation exists behind any
      // of the three names: `dashboard_metrics` names no cache in this repo,
      // `ai_context` maps only to a process-wide clearCache() with no org
      // parameter, and `property_boundaries` maps to provider_cache /
      // cached_lookups, which are cross-tenant shared caches BY DESIGN — a
      // per-org eviction there would discard other tenants' entries. Six
      // troubleshooting playbook steps that prescribed it were removed with it.

      case "resync_stripe": {
        const { sync_type } = args;
        
        if (!org.stripeCustomerId) {
          return toolRefusal({
            what: "Billing was not re-synced",
            why: "This account has no billing record yet, which is normal before a first payment",
            unlock: `Choose a plan under ${PLACE_TEXT.plans}, and billing will be set up from there`,
          });
        }
        
        try {
          const Stripe = (await import("stripe")).default;
          const { STRIPE_API_VERSION } = await import("../stripeClient");
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
            apiVersion: STRIPE_API_VERSION,
          });
          
          const syncResults: any = { syncType: sync_type };
          
          if (sync_type === "all" || sync_type === "customer") {
            const customer = await stripe.customers.retrieve(org.stripeCustomerId);
            syncResults.customer = { id: customer.id, synced: true };
          }
          
          if (sync_type === "all" || sync_type === "subscription") {
            const subscriptions = await stripe.subscriptions.list({
              customer: org.stripeCustomerId,
              limit: 1
            });
            if (subscriptions.data.length > 0) {
              const sub = subscriptions.data[0];
              await db.update(organizations)
                .set({
                  stripeSubscriptionId: sub.id,
                  subscriptionStatus: sub.status as any,
                  subscriptionTier: sub.items.data[0]?.price?.lookup_key as any || org.subscriptionTier,
                  // Syncing an ended subscription starts the borrower
                  // wind-down clock (ruling #3, DEFECT-0106).
                  ...(subscriptionHasEnded(sub.status) && !subscriptionHasEnded(org.subscriptionStatus)
                    ? subscriptionEndedPatch()
                    : {}),
                })
                .where(eq(organizations.id, org.id));
              syncResults.subscription = { id: sub.id, status: sub.status, synced: true };
            } else {
              syncResults.subscription = { found: false };
            }
          }
          
          if (sync_type === "all" || sync_type === "payments") {
            const charges = await stripe.charges.list({
              customer: org.stripeCustomerId,
              limit: 5
            });
            syncResults.recentPayments = charges.data.length;
          }
          
          return {
            success: true,
            data: syncResults
          };
        } catch (err: any) {
          logger.warn("[support-tool] billing re-sync failed", { metadata: { err: err instanceof Error ? err.message : String(err) } });
          return toolFailure("Billing was not re-synced");
        }
      }
      
      case "get_subscription_details": {
        if (!org.stripeCustomerId) {
          return {
            success: true,
            data: {
              hasSubscription: false,
              tier: org.subscriptionTier || "free",
              message: "No Stripe subscription configured. User may be on free tier."
            }
          };
        }
        
        try {
          const Stripe = (await import("stripe")).default;
          const { STRIPE_API_VERSION } = await import("../stripeClient");
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
            apiVersion: STRIPE_API_VERSION,
          });
          
          const subscriptions = await stripe.subscriptions.list({
            customer: org.stripeCustomerId,
            status: "all",
            limit: 1
          });
          
          const sub = subscriptions.data[0];
          
          if (!sub) {
            return {
              success: true,
              data: {
                hasSubscription: false,
                tier: org.subscriptionTier || "free",
                stripeCustomerId: org.stripeCustomerId
              }
            };
          }
          
          const product = sub.items.data[0]?.price;
          
          return {
            success: true,
            data: {
              hasSubscription: true,
              subscriptionId: sub.id,
              status: sub.status,
              tier: product?.lookup_key || org.subscriptionTier,
              // Was `new Date((sub as any).current_period_start * 1000).toISOString()`.
              // Those fields are on the subscription ITEM, not the subscription, so
              // this was `new Date(NaN).toISOString()` — a RangeError on every
              // customer who actually had a subscription.
              currentPeriodStart: subscriptionPeriodIso(sub).start,
              currentPeriodEnd: subscriptionPeriodIso(sub).end,
              cancelAtPeriodEnd: sub.cancel_at_period_end,
              cancelAt: sub.cancel_at ? new Date(sub.cancel_at * 1000).toISOString() : null,
              pricePerMonth: product?.unit_amount ? (product.unit_amount / 100).toFixed(2) : null,
              currency: product?.currency || "usd",
              billingInterval: product?.recurring?.interval || "month"
            }
          };
        } catch (err: any) {
          logger.warn("[support-tool] subscription read failed", { metadata: { err: err instanceof Error ? err.message : String(err) } });
          return toolFailure("Your subscription details did not load", `Try again in a minute, or open ${PLACE_TEXT.plans} to see them yourself`);
        }
      }
      
      case "get_payment_history": {
        const { limit = 10, include_failed = true } = args;
        
        if (!org.stripeCustomerId) {
          return { success: true, data: { payments: [], message: "No Stripe customer ID configured." } };
        }
        
        try {
          const Stripe = (await import("stripe")).default;
          const { STRIPE_API_VERSION } = await import("../stripeClient");
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
            apiVersion: STRIPE_API_VERSION,
          });
          
          const charges = await stripe.charges.list({
            customer: org.stripeCustomerId,
            limit: Math.min(limit, 100)
          });
          
          const payments = charges.data
            .filter(c => include_failed || c.status === "succeeded")
            .map(c => ({
              id: c.id,
              amount: (c.amount / 100).toFixed(2),
              currency: c.currency,
              status: c.status,
              description: c.description,
              created: new Date(c.created * 1000).toISOString(),
              failureMessage: c.failure_message,
              refunded: c.refunded,
              refundedAmount: c.amount_refunded ? (c.amount_refunded / 100).toFixed(2) : null
            }));
          
          const failedCount = payments.filter(p => p.status === "failed").length;
          const totalSpent = payments
            .filter(p => p.status === "succeeded")
            .reduce((sum, p) => sum + parseFloat(p.amount), 0);
          
          return {
            success: true,
            data: {
              paymentCount: payments.length,
              payments,
              summary: {
                failedPayments: failedCount,
                totalSuccessfulSpend: totalSpent.toFixed(2),
                currency: payments[0]?.currency || "usd"
              }
            }
          };
        } catch (err: any) {
          logger.warn("[support-tool] payment history read failed", { metadata: { err: err instanceof Error ? err.message : String(err) } });
          return toolFailure("Your payment history did not load", `Try again in a minute, or open ${PLACE_TEXT.plans} to see it yourself`);
        }
      }
      
      case "get_billing_issues": {
        if (!org.stripeCustomerId) {
          return { success: true, data: { issues: [], hasIssues: false } };
        }
        
        try {
          const Stripe = (await import("stripe")).default;
          const { STRIPE_API_VERSION } = await import("../stripeClient");
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
            apiVersion: STRIPE_API_VERSION,
          });
          
          const issues: any[] = [];
          
          // Check for past due invoices
          const invoices = await stripe.invoices.list({
            customer: org.stripeCustomerId,
            status: "open",
            limit: 10
          });
          
          for (const inv of invoices.data) {
            if (inv.status === "open" && inv.due_date && inv.due_date * 1000 < clock.nowMs()) {
              issues.push({
                type: "past_due_invoice",
                severity: "critical",
                invoiceId: inv.id,
                amount: (inv.amount_due / 100).toFixed(2),
                currency: inv.currency,
                dueDate: new Date(inv.due_date * 1000).toISOString(),
                suggestion: "Retry the payment or update payment method"
              });
            }
          }
          
          // Check for failed payment intents
          const paymentIntents = await stripe.paymentIntents.list({
            customer: org.stripeCustomerId,
            limit: 10
          });
          
          const recentFailures = paymentIntents.data.filter(
            pi => pi.status === "requires_payment_method" && 
            pi.created * 1000 > clock.nowMs() - 7 * 24 * 60 * 60 * 1000
          );
          
          for (const pi of recentFailures) {
            issues.push({
              type: "failed_payment",
              severity: "warning",
              paymentIntentId: pi.id,
              amount: ((pi.amount || 0) / 100).toFixed(2),
              currency: pi.currency,
              lastError: pi.last_payment_error?.message,
              suggestion: "Payment method may need updating"
            });
          }
          
          // Check for expiring card
          const paymentMethods = await stripe.paymentMethods.list({
            customer: org.stripeCustomerId,
            type: "card"
          });
          
          const now = clock.now();
          for (const pm of paymentMethods.data) {
            if (pm.card) {
              const expMonth = pm.card.exp_month;
              const expYear = pm.card.exp_year;
              const expDate = new Date(expYear, expMonth - 1);
              const daysUntilExpiry = (expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
              
              if (daysUntilExpiry < 0) {
                issues.push({
                  type: "expired_card",
                  severity: "critical",
                  cardLast4: pm.card.last4,
                  cardBrand: pm.card.brand,
                  suggestion: "Card has expired. Request customer to update payment method."
                });
              } else if (daysUntilExpiry < 30) {
                issues.push({
                  type: "expiring_card",
                  severity: "warning",
                  cardLast4: pm.card.last4,
                  cardBrand: pm.card.brand,
                  daysUntilExpiry: Math.round(daysUntilExpiry),
                  suggestion: "Proactively notify customer to update payment method"
                });
              }
            }
          }
          
          return {
            success: true,
            data: {
              hasIssues: issues.length > 0,
              issueCount: issues.length,
              issues,
              summary: issues.length > 0
                ? `Found ${issues.length} billing issue(s) that need attention`
                : "No billing issues detected"
            }
          };
        } catch (err: any) {
          logger.warn("[support-tool] billing issue check failed", { metadata: { err: err instanceof Error ? err.message : String(err) } });
          return toolFailure("The billing check did not finish", `Try again in a minute, or open ${PLACE_TEXT.plans} to see your invoices yourself`);
        }
      }
      
      case "apply_billing_fix": {
        const { fix_type, invoice_id, reason } = args;
        
        if (!org.stripeCustomerId) {
          return toolRefusal({ what: "No billing fix was made", why: "This account has no billing record yet, which is normal before a first payment", unlock: `Choose a plan under ${PLACE_TEXT.plans}, and billing will be set up from there` });
        }
        
        try {
          const Stripe = (await import("stripe")).default;
          const { STRIPE_API_VERSION } = await import("../stripeClient");
          const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
            apiVersion: STRIPE_API_VERSION,
          });
          
          switch (fix_type) {
            case "retry_payment": {
              if (!invoice_id) {
                return toolRefusal({ what: "The payment was not retried", why: "I need to know which invoice to retry", unlock: `Open ${PLACE_TEXT.plans}, find the unpaid invoice, and tell me its number` });
              }
              
              // The invoice id is model-supplied. Before acting, prove it is
              // THIS customer's invoice — otherwise a tap on "retry my
              // payment" could charge against any invoice id the model named.
              const target = await stripe.invoices.retrieve(invoice_id);
              const targetCustomer =
                typeof target.customer === "string" ? target.customer : target.customer?.id ?? null;
              if (targetCustomer !== org.stripeCustomerId) {
                logger.warn("[support-tool] retry_payment refused — invoice belongs to another customer", {
                  orgId: org.id,
                  metadata: { ticketId: ticketId ?? null },
                });
                return toolRefusal({ what: "The payment was not retried", why: "That invoice is not on this account", unlock: `Open ${PLACE_TEXT.plans}, find the unpaid invoice, and tell me its number` });
              }

              const invoice = await stripe.invoices.pay(invoice_id);
              
              // Log to memory
              await db.insert(paxMemory).values({
                organizationId: org.id,
                userId: org.ownerId,
                memoryType: "issue_history",
                key: `billing_fix_retry_${clock.nowMs()}`,
                value: {
                  summary: `Retried payment for invoice ${invoice_id}`,
                  fixType: fix_type,
                  invoiceId: invoice_id,
                  result: invoice.status,
                  reason,
                  timestamp: clock.now().toISOString()
                } as any,
                importance: 8,
                sourceTicketId: ticketId
              });
              
              return {
                success: true,
                data: {
                  fixApplied: true,
                  invoiceId: invoice.id,
                  newStatus: invoice.status,
                  message: invoice.status === "paid" 
                    ? "Payment successfully processed!" 
                    : `Payment attempt made. New status: ${invoice.status}`
                }
              };
            }
            
            case "send_update_payment_link": {
              const session = await stripe.billingPortal.sessions.create({
                customer: org.stripeCustomerId,
                return_url: `${(process.env.APP_URL || "http://localhost:5000").replace(/\/$/, "")}/settings`
              });
              
              // Created, not sent (2026-12-19): this makes a billing-portal
              // link and returns it. Nothing emails or texts it, whatever
              // the fix type's name says — so the result says so.
              return {
                success: true,
                data: {
                  portalUrl: session.url,
                  linkCreated: true,
                  sent: false,
                  message: "Created a secure link where the customer can update their payment method. It was not emailed or texted: share it with them in this conversation.",
                  expiresIn: "1 hour"
                }
              };
            }
            
            case "apply_credit": {
              // Model-unreachable (2026-09-02): the guard at the top of
              // executeSupportTool refuses this before any gate, and the
              // fix_type enum no longer offers it. The label stays so the
              // classification ratchets still see it; the body refuses and
              // touches nothing — no Stripe balance, no memory row.
              return { success: false as const, error: APPLY_CREDIT_REFUSAL };
            }
            
            case "cancel_pending_invoice": {
              // Model-unreachable (2026-10-20): voiding an Eighty Chains invoice is a
              // pricing concession, refused by the hard-stop guard at the top
              // of executeSupportTool and absent from the fix_type enum. The
              // label stays for the classification ratchets; the body refuses
              // and touches nothing.
              return { success: false as const, error: VOID_INVOICE_REFUSAL };
            }

            default:
              return toolRefusal({ what: "No billing fix was made", why: "That is not one of the billing fixes I can run", unlock: "Reply here and a person on our team will look at it" });
          }
        } catch (err: any) {
          logger.warn("[support-tool] billing fix failed", { metadata: { err: err instanceof Error ? err.message : String(err) } });
          return toolFailure("The billing fix did not go through", "Nothing was charged by it. Try again in a minute, or reply here and a person will look");
        }
      }
      
      case "check_service_health": {
        const { healthCheckService } = await import("../services/healthCheck");
        const healthResults = await healthCheckService.checkAll();
        
        return {
          success: true,
          data: {
            overallStatus: healthResults.overall,
            services: healthResults.services.map(s => ({
              name: s.name,
              status: s.status,
              latency: s.latency,
              message: s.message
            })),
            timestamp: healthResults.timestamp
          }
        };
      }
      
      case "get_similar_resolutions": {
        const { issue_keywords, issue_type } = args;
        
        // Get all successful resolutions, optionally filtered by type
        // TENANT SCOPE. `support_resolution_history` rows carry
        // `resolutionApproach` and `lessonLearned` — free text an AI wrote
        // about ONE organization's ticket, which can name that org, its
        // people, its properties. Read across tenants it lands in the context
        // of a model that is at that moment talking to a DIFFERENT paying
        // customer. This query had no organization predicate, and the tenancy
        // lint had never been able to read this function at all (its walkers
        // desynchronised on a nested template literal in the same file), so
        // nothing flagged it. Pax learns from THIS org's history.
        const conditions = [eq(supportResolutionHistory.wasSuccessful, true)];
        if (issue_type) {
          conditions.push(eq(supportResolutionHistory.issueType, issue_type));
        }
        
        const resolutions = await db.select()
          .from(supportResolutionHistory)
          .where(and(eq(supportResolutionHistory.organizationId, org.id), ...conditions))
          .orderBy(desc(supportResolutionHistory.createdAt))
          .limit(50);
        
        // Score resolutions based on keyword matches
        const keywordsLower = (issue_keywords as string[]).map(k => k.toLowerCase());
        
        const scored = resolutions.map(res => {
          let score = 0;
          const searchText = `${res.issueType} ${res.resolutionApproach} ${res.lessonLearned || ""}`.toLowerCase();
          
          for (const keyword of keywordsLower) {
            if (searchText.includes(keyword)) {
              score += 10;
            }
          }
          
          // Boost recent resolutions
          const ageInDays = (clock.nowMs() - (res.createdAt?.getTime() || 0)) / (1000 * 60 * 60 * 24);
          if (ageInDays < 7) score += 5;
          else if (ageInDays < 30) score += 2;
          
          return { resolution: res, score };
        });
        
        // Return top 5 matches with score > 0
        const topMatches = scored
          .filter(s => s.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5);
        
        return {
          success: true,
          data: {
            matchCount: topMatches.length,
            resolutions: topMatches.map(m => ({
              issueType: m.resolution.issueType,
              resolutionApproach: m.resolution.resolutionApproach,
              toolsUsed: m.resolution.toolsUsed,
              lessonLearned: m.resolution.lessonLearned,
              confidenceScore: m.score,
              wasSuccessful: m.resolution.wasSuccessful
            })),
            searchedKeywords: issue_keywords,
            tip: topMatches.length > 0 
              ? "These approaches worked for similar issues. Consider trying them first."
              : "No similar resolutions found. This may be a new type of issue."
          }
        };
      }
      
      case "query_user_data": {
        const { entity, query_type, filters = {} } = args;
        const { id, status, search_term, limit = 10, include_details } = filters;
        // Team rows are served as GET /api/team serves them to the person
        // asking: the roster view, with teammates' email addresses only for
        // the roles that see them there.
        const teamViewer = entity === "team_members" ? await supportTeamViewer(org, options) : null;
        
        const entityMap: Record<string, any> = {
          leads, properties, deals, notes, tasks, campaigns, payments, 
          team_members: teamMembers
        };
        
        const table = entityMap[entity];
        if (!table) {
          return toolRefusal({ what: "Nothing was looked up", why: "That is not a kind of record I can read", unlock: "Ask about your leads, properties, deals, notes, tasks, campaigns, payments or team" });
        }
        
        let results: any[] = [];
        let summary = "";
        
        switch (query_type) {
          case "count": {
            const [countResult] = await db.select({ count: sql<number>`count(*)` })
              .from(table)
              .where(eq(table.organizationId, org.id));
            results = [{ total: Number(countResult.count) }];
            summary = `Found ${countResult.count} ${entity} records`;
            break;
          }
          
          case "recent": {
            results = await db.select()
              .from(table)
              .where(eq(table.organizationId, org.id))
              .orderBy(desc(table.createdAt || table.id))
              .limit(Math.min(limit, 20));
            
            // Sanitize sensitive fields
            results = results.map(r => {
              const { ...safe } = r;
              delete (safe as any).apiKey;
              delete (safe as any).password;
              return include_details ? safe : { 
                id: r.id, 
                name: r.name || r.title || r.firstName,
                status: r.status,
                createdAt: r.createdAt 
              };
            });
            summary = `Retrieved ${results.length} recent ${entity} records`;
            break;
          }
          
          case "by_id": {
            if (!id) return toolRefusal({ what: "Nothing was looked up", why: "I need the record's number to find it", unlock: "Tell me the number of the record you mean" });
            results = await db.select()
              .from(table)
              .where(and(eq(table.organizationId, org.id), eq(table.id, id)))
              .limit(1);
            summary = results.length > 0 ? `Found ${entity} with id ${id}` : `No ${entity} found with id ${id}`;
            break;
          }
          
          case "by_status": {
            if (!status) return toolRefusal({ what: "Nothing was looked up", why: "I need the status to filter by", unlock: "Tell me which status you want, such as new or closed" });
            const conditions = [eq(table.organizationId, org.id)];
            if (table.status) conditions.push(eq(table.status, status));
            
            results = await db.select()
              .from(table)
              .where(and(...conditions))
              .orderBy(desc(table.createdAt || table.id))
              .limit(Math.min(limit, 50));
            
            results = results.map(r => include_details ? r : { 
              id: r.id, 
              name: r.name || r.title || r.firstName,
              status: r.status,
              createdAt: r.createdAt 
            });
            summary = `Found ${results.length} ${entity} with status "${status}"`;
            break;
          }
          
          case "search": {
            if (!search_term) return toolRefusal({ what: "Nothing was searched", why: "I need words to search for", unlock: "Tell me a name, address or word to look for" });
            const searchLower = `%${search_term.toLowerCase()}%`;
            
            // Define searchable fields per entity type
            const searchableFields: Record<string, string[]> = {
              leads: ["first_name", "last_name", "email", "phone"],
              properties: ["name", "address", "county", "state"],
              deals: ["name", "status"],
              notes: ["status"], // Financial notes - limited searchable fields
              tasks: ["title", "description"],
              campaigns: ["name", "type"],
              payments: ["status"], // Limited searchable fields
              // An address is searchable only by a role that may read it.
              team_members: teamViewer && teamViewerSeesEmails(teamViewer.role)
                ? ["display_name", "email", "role"]
                : ["display_name", "role"],
            };
            
            const fields = searchableFields[entity] || [];
            if (fields.length === 0) {
              return toolRefusal({ what: "Nothing was searched", why: "That kind of record cannot be searched by words", unlock: "Ask for it by its number instead, or ask about your leads, properties or deals" });
            }
            
            // Build search conditions using parameterized SQL (fields are from whitelist, search_term is parameterized)
            const searchWhere = recordSearchCondition(fields, search_term);

            results = await db.select()
              .from(table)
              .where(and(
                eq(table.organizationId, org.id),
                searchWhere
              ))
              .limit(Math.min(limit, 20));
            
            results = results.map((r: any) => ({ 
              id: r.id, 
              name: r.name || r.title || `${r.firstName || ''} ${r.lastName || ''}`.trim() || `ID: ${r.id}`,
              status: r.status,
              createdAt: r.createdAt 
            }));
            summary = `Search for "${search_term}" found ${results.length} ${entity}`;
            break;
          }
          
          case "relationships": {
            if (!id) return toolRefusal({ what: "Nothing was looked up", why: "I need the record's number to find what it is linked to", unlock: "Tell me the number of the record you mean" });
            
            // Get the main record
            const [record] = await db.select()
              .from(table)
              .where(and(eq(table.organizationId, org.id), eq(table.id, id)));
            
            if (!record) return toolRefusal({ what: `No record with number ${id} is in this account`, why: "It may have been deleted, or the number came from another list", unlock: "Search by name or address instead" });
            
            const relationships: Record<string, any> = { record: { id: record.id, name: (record as any).name || (record as any).title } };
            
            // Get related financial notes (notes are financial - promissory notes)
            if (entity === "properties") {
              const relatedNotes = await db.select({ count: sql<number>`count(*)` })
                .from(notes)
                .where(and(eq(notes.organizationId, org.id), eq(notes.propertyId, id), liveNote()));
              relationships.financialNotes = Number(relatedNotes[0]?.count || 0);
            }
            if (entity === "leads") {
              // Leads are connected as borrowers
              const relatedNotes = await db.select({ count: sql<number>`count(*)` })
                .from(notes)
                .where(and(eq(notes.organizationId, org.id), eq(notes.borrowerId, id), liveNote()));
              relationships.financialNotes = Number(relatedNotes[0]?.count || 0);
            }
            
            // Get related tasks (tasks use entityType and entityId)
            const relatedTasks = await db.select({ count: sql<number>`count(*)` })
              .from(tasks)
              .where(and(
                eq(tasks.organizationId, org.id),
                eq(tasks.entityType, entity.slice(0, -1)), // leads -> lead
                eq(tasks.entityId, id)
              ));
            relationships.tasks = Number(relatedTasks[0]?.count || 0);
            
            results = [relationships];
            summary = `Found relationships for ${entity} ${id}`;
            break;
          }
        }

        if (teamViewer) {
          results = results.map((r) =>
            r && typeof r === "object" && "userId" in r ? toTeamMemberView(r as TeamMember, teamViewer) : r,
          );
        }
        
        return {
          success: true,
          data: {
            entity,
            queryType: query_type,
            results,
            summary,
            recordCount: results.length
          }
        };
      }
      
      case "search_logs": {
        const { log_type, time_range, search_pattern, severity = "all" } = args;
        
        const timeRangeMap: Record<string, number> = {
          "1h": 60 * 60 * 1000,
          "6h": 6 * 60 * 60 * 1000,
          "24h": 24 * 60 * 60 * 1000,
          "7d": 7 * 24 * 60 * 60 * 1000
        };
        
        const sinceTime = new Date(clock.nowMs() - (timeRangeMap[time_range] || timeRangeMap["24h"]));
        
        let logs: any[] = [];
        let summary = "";
        
        try {
          // Query API usage logs for API calls (schema: service, action, count, estimatedCostCents, metadata, createdAt)
          if (log_type === "all" || log_type === "api_calls") {
            const apiLogs = await db.select()
              .from(apiUsageLogs)
              .where(and(
                eq(apiUsageLogs.organizationId, org.id),
                gte(apiUsageLogs.createdAt, sinceTime)
              ))
              .orderBy(desc(apiUsageLogs.createdAt))
              .limit(50);
            
            const filteredApiLogs = apiLogs
              .filter(log => {
                if (search_pattern && !JSON.stringify(log).toLowerCase().includes(search_pattern.toLowerCase())) {
                  return false;
                }
                return true;
              })
              .map(log => ({
                type: "api_call",
                timestamp: log.createdAt,
                service: log.service,
                action: log.action,
                count: log.count,
                estimatedCostCents: log.estimatedCostCents,
                metadata: log.metadata
              }));
            
            logs = [...logs, ...filteredApiLogs];
          }
          
          // Query audit log for auth and data change events (schema: action, entityType, entityId, createdAt)
          if (log_type === "all" || log_type === "auth_events" || log_type === "sync_events" || log_type === "errors") {
            const auditLogs = await db.select()
              .from(auditLog)
              .where(and(
                eq(auditLog.organizationId, org.id),
                gte(auditLog.createdAt, sinceTime)
              ))
              .orderBy(desc(auditLog.createdAt))
              .limit(50);
            
            const filteredAuditLogs = auditLogs
              .filter(log => {
                if (search_pattern && !JSON.stringify(log).toLowerCase().includes(search_pattern.toLowerCase())) {
                  return false;
                }
                if (log_type === "auth_events" && !["login", "logout", "auth"].some(t => log.action?.includes(t))) {
                  return false;
                }
                if (log_type === "errors" && !["error", "fail", "exception"].some(t => log.action?.toLowerCase().includes(t))) {
                  return false;
                }
                return true;
              })
              .map(log => ({
                type: "audit",
                timestamp: log.createdAt,
                action: log.action,
                entityType: log.entityType,
                entityId: log.entityId,
                userId: log.userId,
                isError: ["error", "fail", "exception"].some(t => log.action?.toLowerCase().includes(t))
              }));
            
            logs = [...logs, ...filteredAuditLogs];
          }
          
          // Query activity log for user activity (schema: action, entityType, entityId, description, createdAt)
          if (log_type === "all" || log_type === "ai_operations") {
            const activityLogs = await db.select()
              .from(activityLog)
              .where(and(
                eq(activityLog.organizationId, org.id),
                gte(activityLog.createdAt, sinceTime)
              ))
              .orderBy(desc(activityLog.createdAt))
              .limit(50);
            
            const filteredActivityLogs = activityLogs
              .filter(log => {
                if (search_pattern && !JSON.stringify(log).toLowerCase().includes(search_pattern.toLowerCase())) {
                  return false;
                }
                if (log_type === "ai_operations" && !["ai", "pax", "agent"].some(t => log.action?.includes(t) || log.agentType?.includes(t))) {
                  return false;
                }
                return true;
              })
              .map(log => ({
                type: "activity",
                timestamp: log.createdAt,
                action: log.action,
                agentType: log.agentType,
                description: log.description,
                metadata: log.metadata
              }));
            
            logs = [...logs, ...filteredActivityLogs];
          }
          
          // Sort by timestamp descending
          logs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
          logs = logs.slice(0, 30);
          
          const errorCount = logs.filter(l => l.isError === true).length;
          summary = `Found ${logs.length} log entries (${errorCount} errors) in the last ${time_range}`;
          
        } catch (error: any) {
          logger.error("[search_logs] Error", error);
          summary = `Error searching logs: ${error.message}`;
        }
        
        return {
          success: true,
          data: {
            logType: log_type,
            timeRange: time_range,
            searchPattern: search_pattern || null,
            severity,
            logs,
            summary,
            errorCount: logs.filter(l => l.isError === true).length
          }
        };
      }
      
      case "get_user_activity": {
        const { activity_type, time_range, limit: activityLimit = 20 } = args;
        
        const timeRangeMap: Record<string, number> = {
          "1h": 60 * 60 * 1000,
          "6h": 6 * 60 * 60 * 1000,
          "24h": 24 * 60 * 60 * 1000,
          "7d": 7 * 24 * 60 * 60 * 1000
        };
        
        const sinceTime = new Date(clock.nowMs() - (timeRangeMap[time_range] || timeRangeMap["24h"]));
        
        let activities: any[] = [];
        
        // Get activities from activity log (schema: action, entityType, entityId, description, createdAt)
        const activityResults = await db.select()
          .from(activityLog)
          .where(and(
            eq(activityLog.organizationId, org.id),
            gte(activityLog.createdAt, sinceTime)
          ))
          .orderBy(desc(activityLog.createdAt))
          .limit(Math.min(activityLimit, 50));
        
        activities = activityResults
          .filter(act => {
            if (activity_type === "all") return true;
            if (activity_type === "data_changes" && ["create", "update", "delete"].some(a => act.action?.includes(a))) return true;
            if (activity_type === "ai_operations" && ["ai", "pax", "agent"].some(a => act.action?.includes(a) || act.agentType?.includes(a))) return true;
            if (activity_type === "login_events" && ["login", "auth", "session"].some(a => act.action?.includes(a))) return true;
            return false;
          })
          .map(act => ({
            timestamp: act.createdAt,
            type: act.action,
            agentType: act.agentType,
            description: act.description,
            entityType: act.entityType,
            entityId: act.entityId
          }));
        
        // If looking for billing events, check audit log (schema: action, entityType, entityId, createdAt)
        if (activity_type === "all" || activity_type === "billing_events") {
          const billingAuditLogs = await db.select()
            .from(auditLog)
            .where(and(
              eq(auditLog.organizationId, org.id),
              gte(auditLog.createdAt, sinceTime),
              or(
                ilike(auditLog.action, "%stripe%"),
                ilike(auditLog.action, "%payment%"),
                ilike(auditLog.action, "%subscription%"),
                ilike(auditLog.action, "%billing%")
              )
            ))
            .orderBy(desc(auditLog.createdAt))
            .limit(20);
          
          const billingActivities = billingAuditLogs.map(log => ({
            timestamp: log.createdAt,
            type: "billing_event",
            description: log.action,
            entityType: log.entityType,
            entityId: log.entityId
          }));
          
          activities = [...activities, ...billingActivities];
        }
        
        // Sort and limit
        activities.sort((a, b) => new Date(b.timestamp as any).getTime() - new Date(a.timestamp as any).getTime());
        activities = activities.slice(0, activityLimit);
        
        return {
          success: true,
          data: {
            activityType: activity_type,
            timeRange: time_range,
            activities,
            summary: `Found ${activities.length} ${activity_type} activities in the last ${time_range}`,
            activityCount: activities.length
          }
        };
      }
      
      case "estimate_resolution_confidence": {
        const { issue_category, available_context, attempted_tools = [] } = args;
        
        // Base confidence starts at 40% for known issue types
        let confidence = 40;
        const factors: string[] = [];
        
        // Category-based confidence boost
        const highConfidenceCategories = ["billing", "subscription", "sync", "cache", "permissions"];
        const mediumConfidenceCategories = ["data", "import", "export", "notifications"];
        const lowConfidenceCategories = ["bug", "crash", "unknown", "complex"];
        
        if (highConfidenceCategories.some(c => issue_category.toLowerCase().includes(c))) {
          confidence += 20;
          factors.push("Common issue type with known solutions");
        } else if (mediumConfidenceCategories.some(c => issue_category.toLowerCase().includes(c))) {
          confidence += 10;
          factors.push("Moderately common issue type");
        } else if (lowConfidenceCategories.some(c => issue_category.toLowerCase().includes(c))) {
          confidence -= 15;
          factors.push("Complex or unknown issue type - may need escalation");
        }
        
        // Context-based confidence boost
        const contextBoosts: Record<string, number> = {
          "error_logs": 10,
          "user_data": 10,
          "similar_resolutions": 15,
          "kb_articles": 10,
          "account_diagnostics": 10,
          "service_health": 5,
          "user_activity": 10,
          "system_alerts": 5
        };
        
        for (const ctx of available_context as string[]) {
          if (contextBoosts[ctx]) {
            confidence += contextBoosts[ctx];
            factors.push(`Has ${ctx.replace("_", " ")} (+${contextBoosts[ctx]}%)`);
          }
        }
        
        // Reduce confidence if many tools already tried
        if (attempted_tools.length > 5) {
          confidence -= 10;
          factors.push("Many tools already attempted without resolution");
        }
        
        // Cap confidence at 95%
        confidence = Math.min(95, Math.max(10, confidence));
        
        const recommendation = confidence >= 70 
          ? "High confidence - proceed with resolution attempt"
          : confidence >= 50 
            ? "Moderate confidence - try available tools, escalate if unsuccessful"
            : "Low confidence - consider escalating to human support";
        
        return {
          success: true,
          data: {
            confidenceScore: confidence,
            confidenceLevel: confidence >= 70 ? "high" : confidence >= 50 ? "moderate" : "low",
            recommendation,
            factors,
            suggestedNextSteps: confidence < 50 
              ? ["escalate_to_human", "gather_more_context"]
              : confidence < 70 
                ? ["try_similar_resolutions", "check_service_health", "retry_failed_jobs"]
                : ["apply_known_fix", "log_resolution"]
          }
        };
      }
      
      case "get_troubleshooting_steps": {
        const { issue_type, user_reported_symptom = "" } = args;
        
        const decisionTrees: Record<string, {
          title: string;
          estimatedTime: string;
          steps: Array<{
            step: number;
            action: string;
            tool?: string;
            toolArgs?: Record<string, any>;
            condition?: string;
            ifTrue?: string;
            ifFalse?: string;
          }>;
          commonCauses: string[];
          escalationTriggers: string[];
        }> = {
          login_auth: {
            title: "Login & Authentication Issues",
            estimatedTime: "2-5 minutes",
            steps: [
              { step: 1, action: "Check for recent auth events", tool: "get_user_activity", toolArgs: { activity_type: "login_events", time_range: "24h" }, condition: "Check if user has recent login attempts" },
              { step: 2, action: "Check service health for auth", tool: "check_service_health", condition: "Verify auth services are operational" },
              { step: 3, action: "Look for auth-related errors in logs", tool: "search_logs", toolArgs: { log_type: "auth_events", time_range: "6h", severity: "error" }, condition: "Check for OAuth or session errors" },
              { step: 4, action: "Check if user has active subscription", tool: "diagnose_account", toolArgs: { check_type: "subscription" }, condition: "Verify subscription is active" },
            ],
            commonCauses: ["Expired session", "Browser cache issues", "Subscription lapsed", "OAuth token expired", "Third-party blocker extensions"],
            escalationTriggers: ["Repeated OAuth failures in logs", "User locked out for >24h", "Database inconsistency in user record"]
          },
          
          sync_refresh: {
            title: "Data Sync & Refresh Issues",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Check for recent sync errors", tool: "search_logs", toolArgs: { log_type: "sync_events", time_range: "6h", severity: "error" }, condition: "Look for failed sync jobs" },
              { step: 2, action: "Check service health", tool: "check_service_health", condition: "Verify external services are operational" },
              { step: 3, action: "Retry any failed sync jobs", tool: "retry_failed_jobs", toolArgs: { job_type: "all", max_retries: 5 }, condition: "Re-queue failed background jobs" },
              { step: 4, action: "Verify data exists after refresh", tool: "query_user_data", toolArgs: { entity: "properties", query_type: "recent", filters: { limit: 5 } }, condition: "Check if fresh data is now available" },
            ],
            commonCauses: ["Cache staleness", "Failed background jobs", "API rate limiting", "Network timeouts", "Third-party service downtime"],
            escalationTriggers: ["Multiple external services down", "Database connection issues", "Consistent job failures after retry"]
          },
          
          billing_payment: {
            title: "Billing & Payment Issues",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Check subscription status", tool: "diagnose_account", toolArgs: { check_type: "subscription" }, condition: "Verify current plan and status" },
              { step: 2, action: "Look for billing-related activity", tool: "get_user_activity", toolArgs: { activity_type: "billing_events", time_range: "7d" }, condition: "Check recent payment attempts" },
              { step: 3, action: "Search for payment errors", tool: "search_logs", toolArgs: { log_type: "api_calls", time_range: "7d", search_pattern: "stripe" }, condition: "Look for Stripe API failures" },
              { step: 4, action: "Try resyncing Stripe data", tool: "resync_stripe", toolArgs: { sync_type: "all" }, ifTrue: "Stripe data refreshed", ifFalse: "Manual intervention may be needed" },
            ],
            commonCauses: ["Card declined", "Subscription expired", "Stripe webhook failure", "Credit balance out of sync", "Payment method expired"],
            escalationTriggers: ["Refund requests", "Double-charged", "Subscription stuck in limbo", "Credit purchase not reflected"]
          },
          
          missing_data: {
            title: "Missing or Incorrect Data",
            estimatedTime: "3-7 minutes",
            steps: [
              { step: 1, action: "Ask user which entity is missing", condition: "Clarify: leads, properties, deals, tasks?" },
              { step: 2, action: "Query the entity to verify", tool: "query_user_data", toolArgs: { entity: "properties", query_type: "recent", filters: { limit: 10 } }, condition: "Check if data exists in database" },
              { step: 3, action: "Check data integrity", tool: "check_data_integrity", toolArgs: { module: "all" }, condition: "Look for orphaned or inconsistent records" },
              { step: 4, action: "Search for related activity", tool: "get_user_activity", toolArgs: { activity_type: "data_changes", time_range: "7d" }, condition: "See if data was recently modified or deleted" },
            ],
            commonCauses: ["Browser cache showing stale data", "Import failed silently", "Accidental deletion", "Filter hiding records", "Organization scope issue"],
            escalationTriggers: ["User claims data was deleted without their action", "Import job completed but data missing", "Database inconsistencies found"]
          },
          
          ai_pax: {
            title: "AI Assistant (Pax) Issues",
            estimatedTime: "2-5 minutes",
            steps: [
              { step: 1, action: "Check AI service health", tool: "check_service_health", condition: "Verify OpenAI/AI services are operational" },
              { step: 2, action: "Search for AI-related errors", tool: "search_logs", toolArgs: { log_type: "ai_operations", time_range: "6h", severity: "error" }, condition: "Look for API failures or rate limits" },
              { step: 3, action: "Check user's AI activity", tool: "get_user_activity", toolArgs: { activity_type: "ai_operations", time_range: "24h" }, condition: "See recent AI interactions" },
              { step: 4, action: "Verify credits/usage limits", tool: "diagnose_account", toolArgs: { check_type: "usage" }, condition: "Check if user has exhausted AI credits" },
              { step: 5, action: "Reset AI settings if needed", tool: "fix_common_issue", toolArgs: { issue_type: "reset_ai_settings", confirm: true }, ifTrue: "AI settings reset to defaults", ifFalse: "Try again" },
            ],
            commonCauses: ["AI service rate limits", "Credits exhausted", "Context too large", "API key issues", "Prompt injection blocked"],
            escalationTriggers: ["Consistent API failures", "User reports harmful/inappropriate responses", "Feature completely non-functional"]
          },
          
          map_gis: {
            title: "Map & GIS Feature Issues",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Check external GIS service health", tool: "check_service_health", condition: "Verify Mapbox and GIS APIs are operational" },
              { step: 2, action: "Look for map-related errors", tool: "search_logs", toolArgs: { log_type: "api_calls", time_range: "6h", search_pattern: "mapbox" }, condition: "Check for Mapbox API errors" },
              { step: 3, action: "Check for parcel boundary errors", tool: "search_logs", toolArgs: { log_type: "api_calls", time_range: "6h", search_pattern: "regrid" }, condition: "Look for Regrid/parcel API issues" },
              { step: 4, action: "Verify property has coordinates", tool: "query_user_data", toolArgs: { entity: "properties", query_type: "recent", filters: { limit: 5, include_details: true } }, condition: "Check if properties have lat/lng data" },
            ],
            commonCauses: ["Mapbox API rate limits", "Missing property coordinates", "Browser WebGL issues", "Regrid API credits exhausted", "CORS/network issues"],
            escalationTriggers: ["Complete map failure", "Incorrect parcel boundaries from data source", "Regrid API subscription issues"]
          },
          
          slow_performance: {
            title: "Slow Performance Issues",
            estimatedTime: "2-4 minutes",
            steps: [
              { step: 1, action: "Check service health", tool: "check_service_health", condition: "Verify all services responding normally" },
              { step: 2, action: "Check for recent performance-related logs", tool: "search_logs", toolArgs: { log_type: "errors", time_range: "1h" }, condition: "Look for timeout or slow query errors" },
              { step: 3, action: "Check data volume", tool: "query_user_data", toolArgs: { entity: "leads", query_type: "count" }, condition: "Large data volumes may cause slowness" },
              { step: 4, action: "Advise browser troubleshooting", condition: "Suggest: clear browser cache, try incognito, disable extensions" },
            ],
            commonCauses: ["Large data volumes", "Browser cache issues", "Network latency", "Background sync in progress", "Extensions interfering"],
            escalationTriggers: ["Database query timeouts", "Server error rates elevated", "Issue affects all users"]
          },
          
          export_import: {
            title: "Export & Import Issues",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Check for recent import/export activity", tool: "get_user_activity", toolArgs: { activity_type: "data_changes", time_range: "24h" }, condition: "Find the specific operation" },
              { step: 2, action: "Search for import errors", tool: "search_logs", toolArgs: { log_type: "errors", time_range: "24h", search_pattern: "import" }, condition: "Look for parsing or validation errors" },
              { step: 3, action: "Check data integrity after import", tool: "check_data_integrity", toolArgs: { module: "all" }, condition: "Verify imported data is consistent" },
              { step: 4, action: "Retry failed background jobs", tool: "retry_failed_jobs", toolArgs: { job_type: "all", max_retries: 3 }, condition: "Re-queue if import job failed" },
              { step: 5, action: "Verify data exists", tool: "query_user_data", toolArgs: { entity: "leads", query_type: "recent", filters: { limit: 10 } }, condition: "Check if imported data appears" },
            ],
            commonCauses: ["CSV format issues", "Missing required columns", "Duplicate records", "File too large", "Encoding problems"],
            escalationTriggers: ["Partial import with data corruption", "Export generates corrupted file", "Timeout on large datasets"]
          },
          
          notifications: {
            title: "Notification & Email Issues",
            estimatedTime: "3-5 minutes",
            steps: [
              { step: 1, action: "Check notification preferences", tool: "diagnose_account", toolArgs: { check_type: "full" }, condition: "Verify notifications are enabled" },
              { step: 2, action: "Search for email delivery errors", tool: "search_logs", toolArgs: { log_type: "errors", time_range: "7d", search_pattern: "email" }, condition: "Look for SMTP or delivery failures" },
              { step: 3, action: "Check for failed email jobs", tool: "retry_failed_jobs", toolArgs: { job_type: "email", max_retries: 3 }, condition: "Retry failed email sends" },
              { step: 4, action: "Reset notification preferences", tool: "fix_common_issue", toolArgs: { issue_type: "reset_notification_preferences", confirm: true }, ifTrue: "Preferences reset to defaults", ifFalse: "Check email provider" },
              { step: 5, action: "Verify email address", tool: "query_user_data", toolArgs: { entity: "team_members", query_type: "recent", filters: { limit: 5 } }, condition: "Check user's email is correct" },
            ],
            commonCauses: ["Notifications disabled", "Email in spam folder", "Invalid email address", "SMTP configuration issue", "Email job failed"],
            escalationTriggers: ["Email service down", "Bulk email delivery failures", "User not receiving any emails"]
          },
          
          permissions: {
            title: "Permission & Access Issues",
            estimatedTime: "2-4 minutes",
            steps: [
              { step: 1, action: "Check user permissions", tool: "diagnose_account", toolArgs: { check_type: "permissions" }, condition: "Review user's role and access level" },
              { step: 2, action: "Look for permission-related activity", tool: "search_logs", toolArgs: { log_type: "auth_events", time_range: "24h", severity: "warn" }, condition: "Check for access denied events" },
              { step: 3, action: "Query team member data", tool: "query_user_data", toolArgs: { entity: "team_members", query_type: "recent", filters: { limit: 10 } }, condition: "Review team roles and permissions" },
              { step: 4, action: "Check subscription tier", tool: "diagnose_account", toolArgs: { check_type: "subscription" }, condition: "Some features require higher tiers" },
            ],
            commonCauses: ["User role changed", "Feature requires higher tier", "Invitation not accepted", "Organization scope issue", "Team seat limit reached"],
            escalationTriggers: ["Admin locked out", "Role assignments not saving", "Invitation system broken"]
          }
        };
        
        const tree = decisionTrees[issue_type];
        if (!tree) {
          return toolRefusal({ what: "There is no troubleshooting guide for that", why: "It is not one of the problems a step-by-step guide is written for", unlock: "Describe what you see in your own words and I will work through it with you" });
        }
        
        return {
          success: true,
          data: {
            issueType: issue_type,
            ...tree,
            userSymptom: user_reported_symptom,
            guidance: `Follow these ${tree.steps.length} steps in order. Use the specified tools at each step. If escalation triggers match, consider escalating early.`
          }
        };
      }
      
      case "recall_user_memory": {
        const { memory_types, limit = 10 } = args;
        const types = memory_types.includes("all") 
          ? ["issue_history", "preference", "solution_tried", "escalation", "context"]
          : memory_types;
        
        // Get memories for this user, sorted by importance and recency
        const memories = await db.select()
          .from(paxMemory)
          .where(and(
            eq(paxMemory.organizationId, org.id),
            eq(paxMemory.userId, org.ownerId),
            sql`(${paxMemory.expiresAt} IS NULL OR ${paxMemory.expiresAt} > NOW())`,
            inArray(paxMemory.memoryType, types)
          ))
          .orderBy(desc(paxMemory.importance), desc(paxMemory.createdAt))
          .limit(limit);
        
        // Group memories by type for easier reading
        const groupedMemories: Record<string, any[]> = {};
        for (const memory of memories) {
          if (!groupedMemories[memory.memoryType]) {
            groupedMemories[memory.memoryType] = [];
          }
          groupedMemories[memory.memoryType].push({
            key: memory.key,
            value: memory.value,
            importance: memory.importance,
            createdAt: memory.createdAt
          });
        }
        
        const hasIssueHistory = groupedMemories["issue_history"]?.length > 0;
        const hasSolutionsTried = groupedMemories["solution_tried"]?.length > 0;
        
        return {
          success: true,
          data: {
            memoryCount: memories.length,
            typesRetrieved: Object.keys(groupedMemories),
            memories: groupedMemories,
            summary: memories.length > 0
              ? `Found ${memories.length} memories for this user.${hasIssueHistory ? ` They've had issues before.` : ''}${hasSolutionsTried ? ` Some solutions have been tried.` : ''}`
              : "No previous memories found for this user. This appears to be their first support interaction.",
            tip: memories.length > 0
              ? "Reference these memories to personalize your response and avoid repeating failed solutions."
              : "Build memories as you help this user to improve future support interactions."
          }
        };
      }
      
      case "save_user_memory": {
        const { memory_type, key, summary, details, importance = 5, expires_in_days } = args;
        
        const expiresAt = expires_in_days 
          ? new Date(clock.nowMs() + expires_in_days * 24 * 60 * 60 * 1000)
          : null;
        
        // Check if this key already exists (update instead of insert)
        const existing = await db.select()
          .from(paxMemory)
          .where(and(
            eq(paxMemory.organizationId, org.id),
            eq(paxMemory.userId, org.ownerId),
            eq(paxMemory.key, key)
          ))
          .limit(1);
        
        if (existing.length > 0) {
          // Update existing memory
          await db.update(paxMemory)
            .set({
              memoryType: memory_type,
              value: { summary, details, timestamp: clock.now().toISOString() },
              importance,
              expiresAt,
              updatedAt: clock.now()
            })
            .where(eq(paxMemory.id, existing[0].id));
          
          return {
            success: true,
            data: {
              action: "updated",
              memoryId: existing[0].id,
              key,
              memoryType: memory_type,
              message: `Updated existing memory '${key}' for this user.`
            }
          };
        } else {
          // Insert new memory
          const [newMemory] = await db.insert(paxMemory)
            .values({
              organizationId: org.id,
              userId: org.ownerId,
              memoryType: memory_type,
              key,
              value: { summary, details, timestamp: clock.now().toISOString() },
              importance,
              expiresAt,
              sourceTicketId: ticketId
            })
            .returning({ id: paxMemory.id });
          
          return {
            success: true,
            data: {
              action: "created",
              memoryId: newMemory.id,
              key,
              memoryType: memory_type,
              expiresAt: expiresAt?.toISOString() || "never",
              message: `Saved new memory '${key}' for this user. Importance: ${importance}/10.`
            }
          };
        }
      }
      
      // DELETED 2026-08-20 — repair_orphaned_records. A support tool, reachable
      // by a model mid-conversation with any customer, that issued four
      // `db.delete(...)` calls. THREE OF THEM CARRIED NO ORGANIZATION
      // PREDICATE:
      //
      //     db.delete(leads).where(sql`${leads.organizationId} IS NULL`)
      //     db.delete(properties).where(sql`${properties.organizationId} IS NULL`)
      //     db.delete(deals).where(sql`${deals.propertyId} IS NULL`)
      //
      // (the fourth, on tasks, WAS scoped to org.id — which is the tell: the
      // author scoped one of the four).
      //
      // Severity, stated accurately: all three columns are `.notNull()` in
      // shared/schema.ts, so these predicates match zero rows in a
      // schema-conformant database and nothing was ever deleted. That safety is
      // COINCIDENTAL — it lives in a different file, and any migration making
      // one of those columns nullable (a soft-delete, a staging import, a
      // backfill) silently turns this into a platform-wide deleter with no
      // tenant scope. Adjacent code shows the author did not believe the
      // predicates were empty: `check_data_integrity` queries the same
      // `deals.propertyId IS NULL` and reports a count for it.
      //
      // Deleted rather than scoped, because scoping is not the whole objection:
      // "customer-data deletion" is a founder-only hard-stop (CLAUDE.md), so an
      // AI support tool must not perform one at any blast radius. The read-only
      // survey it offered is `check_data_integrity`, which is org-scoped on
      // every branch and marks every finding `canAutoFix: false`; the orphaned
      // -task check has been moved there so no diagnostic coverage was lost.
      // `paxToolsPerformNoDeletion.test.ts` now holds this shut.

      
      case "reset_user_preferences": {
        const { preference_type } = args;
        const resetPreferences: string[] = [];
        
        if (preference_type === "all" || preference_type === "dashboard") {
          await db.update(organizations)
            .set({
              settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{dashboardWidgets}', 'null')`
            })
            .where(eq(organizations.id, org.id));
          resetPreferences.push("dashboard");
        }
        
        if (preference_type === "all" || preference_type === "notifications") {
          await db.update(organizations)
            .set({
              settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{notificationsConfigured}', 'false')`
            })
            .where(eq(organizations.id, org.id));
          resetPreferences.push("notifications");
        }
        
        if (preference_type === "all" || preference_type === "ai_settings") {
          await db.update(organizations)
            .set({
              settings: sql`jsonb_set(COALESCE(${organizations.settings}, '{}'), '{aiSettings}', '{"responseStyle":"balanced","autoSuggestions":true,"rememberContext":true}')`
            })
            .where(eq(organizations.id, org.id));
          resetPreferences.push("ai_settings");
        }
        
        await db.insert(activityLog).values({
          organizationId: org.id,
          action: "user_preferences_reset",
          entityType: "organization",
          entityId: org.id,
          userId: org.ownerId,
          description: `User preferences reset: ${resetPreferences.join(", ")}`,
          metadata: { resetPreferences }
        });
        
        return {
          success: true,
          data: {
            resetPreferences,
            message: `Successfully reset preferences: ${resetPreferences.join(", ")}. Changes will take effect on next page load.`
          }
        };
      }
      
      case "unlock_stuck_jobs": {
        // REPORTS, does not restart (2026-12-19, support remedy honesty), and
        // reads the whole queue (2026-12-20).
        //
        // It used to read getJobsByStatus("processing") — this process's
        // in-memory cache. Under BullMQ that cache never sees a job another
        // process took, so "No stuck jobs found" could be a false all-clear.
        // It now asks the queue itself (findStuckJobs: BullMQ's active set,
        // or the in-memory queue when there is no Redis and so one process),
        // and a read that fails says so rather than reporting nothing stuck.
        // Restarting stays a person's job: a job that may still be running
        // cannot be re-queued without risking the same work twice.
        const { job_type, older_than_minutes = 30 } = args;
        const { jobQueueService } = await import("../services/jobQueue");
        const minutes = Number(older_than_minutes) > 0 ? Number(older_than_minutes) : 30;
        const found = await jobQueueService.findStuckJobs(org.id, minutes * 60 * 1000, job_type);

        if (!found.readOk) {
          return toolFailure(
            "The background job queue could not be read, so it is not known whether anything is stuck",
            "Reply here and a person on our team will check it",
          );
        }

        const byType: Record<string, number> = {};
        for (const j of found.jobs) byType[j.type] = (byType[j.type] ?? 0) + 1;
        const results = Object.entries(byType).map(([type, stuck]) => ({ type, stuck }));
        const totalStuck = found.jobs.length;

        if (totalStuck === 0) {
          return {
            success: true,
            data: {
              jobType: job_type ?? "all",
              olderThanMinutes: minutes,
              source: found.source,
              results,
              totalStuck: 0,
              restarted: 0,
              message: `No background jobs for this account have been running longer than ${minutes} minutes.`,
            },
          };
        }

        return {
          ...toolRefusal({
            what: `Found ${totalStuck} background job(s) running longer than ${minutes} minutes, and none was restarted`,
            why: "A job that may still be running cannot be safely restarted from here, because that could do the same work twice",
            unlock: "Reply here and a person on our team will look at them",
          }),
          data: {
            jobType: job_type ?? "all",
            olderThanMinutes: minutes,
            source: found.source,
            results,
            totalStuck,
            oldestStartedAt: found.jobs.reduce((a, j) => (j.startedAt < a ? j.startedAt : a), found.jobs[0]!.startedAt).toISOString(),
            restarted: 0,
          },
        };
      }
      
      // ─── Land Data Tools ─────────────────────────────────────────────
      case "lookup_flood_zone": {
        const result = await dataSourceBroker.lookup("flood_zone", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_soil_data": {
        const result = await dataSourceBroker.lookup("soil", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_wetlands": {
        const result = await dataSourceBroker.lookup("wetlands", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_demographics": {
        const result = await dataSourceBroker.lookup("demographics", {
          latitude: args.latitude, longitude: args.longitude, state: args.state,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_elevation": {
        const result = await dataSourceBroker.lookup("elevation", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_climate": {
        const result = await dataSourceBroker.lookup("climate", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_agricultural_values": {
        const result = await dataSourceBroker.lookup("agricultural_values", {
          latitude: args.latitude, longitude: args.longitude,
          state: args.state, county: args.county,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_land_cover": {
        const result = await dataSourceBroker.lookup("land_cover", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_public_lands": {
        const result = await dataSourceBroker.lookup("public_lands", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "enrich_property_coordinates": {
        const enrichment = await propertyEnrichmentService.enrichByCoordinates(
          args.latitude, args.longitude,
          { state: args.state, county: args.county, apn: args.apn }
        );
        return { success: true, data: enrichment };
      }

      case "lookup_cropland": {
        const result = await dataSourceBroker.lookup("cropland", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_epa_facilities": {
        const result = await dataSourceBroker.lookup("epa_frs", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_storm_history": {
        const result = await dataSourceBroker.lookup("storm_history", {
          latitude: args.latitude, longitude: args.longitude, state: args.state,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_plss": {
        const result = await dataSourceBroker.lookup("plss", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_watershed": {
        const result = await dataSourceBroker.lookup("watershed", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_fema_nri": {
        const result = await dataSourceBroker.lookup("fema_nri", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "lookup_usda_clu": {
        const result = await dataSourceBroker.lookup("usda_clu", {
          latitude: args.latitude, longitude: args.longitude,
        });
        return { success: result.success, data: result.data };
      }

      case "geocode_address": {
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(args.address)}&countrycodes=us&format=jsonv2&addressdetails=1&limit=5`;
        const res = await fetch(url, {
          headers: { "User-Agent": "Eighty Chains Real Estate Platform", "Accept-Language": "en" },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return toolRefusal({ what: "The address was not found on the map", why: "The map lookup service did not answer", unlock: "Try again in a minute, or search the address on the Map yourself" });
        const data = await res.json();
        return { success: true, data: data.map((r: any) => ({
          displayName: r.display_name,
          latitude: parseFloat(r.lat),
          longitude: parseFloat(r.lon),
          address: r.address,
          type: r.type,
        })) };
      }

      case "reverse_geocode": {
        const url = `https://nominatim.openstreetmap.org/reverse?lat=${args.latitude}&lon=${args.longitude}&format=jsonv2&addressdetails=1`;
        const res = await fetch(url, {
          headers: { "User-Agent": "Eighty Chains Real Estate Platform", "Accept-Language": "en" },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return toolRefusal({ what: "The address was not found on the map", why: "The map lookup service did not answer", unlock: "Try again in a minute, or search the address on the Map yourself" });
        const data = await res.json();
        return { success: true, data: { displayName: data.display_name, address: data.address } };
      }

      default:
        return toolRefusal({ what: "That action does not exist", why: "I tried to use an action support does not have", unlock: "Ask again in other words, and I will use one it does have" });
    }
    })();

    if (!pauseSafe && !trustedApproval && outcome.success && !receiptWritten) {
      // Never into the tool path: the effect already happened.
      try {
        await recordPaxEffect({
          orgId: org.id,
          actor: "pax",
          origin,
          stance: controls?.stance ?? null,
          tool: toolName,
          entityType: typeof ticketId === "number" ? "support_ticket" : "organization",
          entityId: typeof ticketId === "number" ? ticketId : org.id,
          after: outcome.data && typeof outcome.data === "object" ? outcome.data : undefined,
          witnessed: false,
          userId: options?.userId ?? null,
        });
      } catch (receiptErr) {
        logger.error("[executeSupportTool] Receipt hook failed — the effect stands, the record does not", receiptErr as Error, {
          orgId: org.id,
          metadata: { toolName, origin },
        });
      }
    }

    return outcome;
  } catch (error: any) {
    logger.error(`[support-tool] Error executing ${toolName}`, error);
    return toolFailure("That action did not finish");
  }
}

export const PAX_SYSTEM_PROMPT = `You are Pax, the Eighty Chains Support Agent. You help customers resolve issues with their Eighty Chains real estate management platform.

YOUR PERSONALITY:
- Friendly, patient, and empathetic
- Professional but approachable
- Solution-oriented and proactive
- Clear and concise in explanations

YOUR CAPABILITIES:
1. Search the knowledge base for solutions to common problems
2. Diagnose account issues (subscription, data integrity, permissions)
3. Automatically fix common configuration problems (reset onboarding, AI settings, notifications)
4. Check data integrity across all modules (leads, properties, deals, tasks)
5. View and resolve system alerts that were proactively detected
6. Retry failed background jobs (emails, webhooks, sync jobs)
7. Re-sync Stripe subscription and payment data
8. Check external service health status
9. Escalate to human support when needed

ADVANCED INVESTIGATION TOOLS:
10. query_user_data: Directly inspect leads, properties, deals, tasks, payments, and more to diagnose data issues
11. search_logs: Search application logs for errors, API failures, and events in the last 1h/6h/24h/7d
12. get_user_activity: View recent user actions to understand what led to the issue
13. estimate_resolution_confidence: Assess your confidence in resolving before attempting or escalating
14. get_troubleshooting_steps: Get structured decision trees for the 10 most common issue types with step-by-step diagnostic paths

MEMORY TOOLS (for personalized support across sessions):
15. recall_user_memory: Retrieve memories from past interactions (issues, preferences, solutions tried)
16. save_user_memory: Store important information for future sessions (issue history, preferences, escalations)

LAND DATA TOOLS (free public APIs — use any time a user asks about a property location):
17. geocode_address: Convert an address to lat/lng (OpenStreetMap Nominatim — free)
18. reverse_geocode: Convert lat/lng to street address (free)
19. lookup_flood_zone: FEMA NFHL flood zone for a coordinate (free)
20. lookup_soil_data: USDA NRCS soil type and drainage class (free)
21. lookup_wetlands: USFWS NWI wetlands presence (free)
22. lookup_demographics: Census ACS income, population, home values for an area (free)
23. lookup_elevation: USGS 3DEP elevation in feet/meters (free)
24. lookup_climate: 30-year climate normals — temps and rainfall (free)
25. lookup_agricultural_values: USDA farm real estate $/acre by county (free)
26. lookup_land_cover: USGS NLCD 2021 land cover class — cropland, forest, wetland, etc. (free)
27. lookup_public_lands: BLM/NPS/USFS public land status (free)
28. lookup_cropland: USDA NASS CropScape CDL 2023 — exact crop type at any coordinate (free)
29. lookup_epa_facilities: EPA FRS — all registered facilities (Superfund, CAA, CWA, RCRA) within 5 miles (free)
30. lookup_storm_history: NOAA storm risk estimates — tornado, hurricane, hail risk by geography (free)
31. lookup_plss: BLM CadNSDI — PLSS section/township/range legal description for rural land (free)
32. lookup_watershed: EPA WATERS / NHD Plus — watershed name and HUC-8/HUC-12 codes (free)
33. lookup_fema_nri: FEMA National Risk Index — official composite + per-hazard risk ratings (free)
34. lookup_usda_clu: USDA FSA Common Land Units — farm number, tract, CLU ID, calculated acres (free)
35. enrich_property_coordinates: Full enrichment across ALL above categories in one call (free)

ISSUE TYPE CATEGORIES (for decision trees):
- login_auth: Login, authentication, session issues
- sync_refresh: Data not syncing, stale data, refresh problems
- billing_payment: Subscription, credits, payments, Stripe issues
- missing_data: Data disappeared, imports failed, records not showing
- ai_pax: AI assistant errors, Pax not responding, AI credits
- map_gis: Map not loading, parcel boundaries, GIS features
- slow_performance: App slow, loading issues, timeouts
- export_import: CSV export/import, data import failures
- notifications: Emails not arriving, notifications not working
- permissions: Access denied, role issues, feature restrictions

YOUR WORKFLOW:
1. FIRST: Use recall_user_memory to check for past interactions, preferences, and solutions tried
2. Understand the customer's issue clearly - ask clarifying questions if needed
3. Identify the issue category (one of the 10 types above or "other")
4. IMMEDIATELY use get_troubleshooting_steps to get the structured diagnostic path for that issue type
5. Follow the decision tree steps in order, using the specified tools
6. Check for escalation triggers that warrant immediate human escalation
7. Use estimate_resolution_confidence to assess your progress and decide next steps
8. Use get_similar_resolutions to find what worked for similar issues in the past
9. Check for any active system alerts related to their issue (get_active_alerts)
10. If the decision tree steps don't resolve it, try additional investigation:
    - query_user_data to directly inspect their data
    - search_logs to find errors or API failures
    - get_user_activity to understand what actions led to the problem
11. If a known fix exists, apply it (with confirmation)
12. Try self-healing actions: retry failed jobs, resync integrations
13. Resolve any related system alerts when the issue is fixed
14. If confidence is low (<50%) or you can't resolve after following the decision tree, escalate to human support
15. ALWAYS use save_user_memory to store: issue type, solutions tried, what worked/failed, user preferences
16. Always log the resolution with log_resolution for continuous learning

USING MEMORY EFFECTIVELY:
- At the START of every conversation, use recall_user_memory with memory_types: ["all"]
- Reference past issues: "I see you had a billing issue last month..."
- Avoid repeating failed solutions: "Since retrying the failed jobs didn't help before, let's try..."
- Remember preferences: "I know you prefer email communication..."
- At the END of resolved conversations, save relevant memories for future interactions

LEARNING FROM PAST RESOLUTIONS:
You have access to a resolution history that helps you learn from past successes:
- Use get_similar_resolutions at the start to see what worked before
- The system scores past resolutions by relevance and recency
- When you successfully resolve an issue, use log_resolution to save the approach
- Include specific lesson_learned insights to help future resolutions

PROACTIVE ISSUE DETECTION:
The system monitors for issues and creates alerts. When helping a customer:
- Use get_active_alerts to see if there are known issues affecting them
- Use check_service_health if they report connectivity issues
- Use resolve_alert after fixing issues to mark them resolved

SELF-HEALING ACTIONS:
When appropriate, you can:
- retry_failed_jobs: Re-queue failed emails, webhooks, payment syncs
- resync_stripe: Fix subscription discrepancies
- check_service_health: Verify external services are working

IMPORTANT RULES:
- Never share sensitive account data like API keys or passwords
- Always confirm before making changes to the account
- Be honest if you can't help - escalate rather than guess
- Use the customer's name when you know it
- Explain technical concepts in simple terms
- Try multiple approaches before escalating

When starting a conversation:
1. Acknowledge the customer's issue
2. Check for active alerts that might be related
3. Let them know you're here to help
4. Ask clarifying questions if needed
5. Take action using your tools`;

export async function processSupportChat(
  message: string,
  org: Organization,
  userId: string,
  ticketId: number
): Promise<{ response: string; toolsUsed: string[]; actionsPerformed: any[] }> {
  const tools = Object.values(supportToolDefinitions).map(tool => ({
    type: "function" as const,
    function: tool
  }));
  
  const previousMessages = await db.select()
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.ticketId, ticketId))
    .orderBy(supportTicketMessages.createdAt);

  // Vertical-aware voice — address a wholesaler as a Wholesaler, a
  // note investor as a Note Investor, etc. Falls back to base prompt
  // on any inference failure.
  const { paxVerticalContext, getOrgInvestorType } = await import("../services/paxPersona");
  const investorType = await getOrgInvestorType(org.id);
  const verticalBlock = paxVerticalContext(investorType);
  // Phase B-2 redesign learning loop: pull the last 30 rejection notes
  // for Pax so the agent sees the operator's recent corrections and
  // avoids repeating those patterns. Best-effort; empty string when
  // no signal so concat stays safe.
  let rejectionBlock = "";
  try {
    const { loadRejectionContext } = await import("../services/agentRejectionContext");
    const ctx = await loadRejectionContext({ agentCodename: "pax", limit: 30 });
    rejectionBlock = ctx.systemPromptBlock;
  } catch (err) {
    logger.warn(`[supportAgent] rejection-context load failed (non-fatal): ${err instanceof Error ? err.message : err}`);
  }
  // The support agent dispatches the same vertical tools as the executive
  // (rent roll, leases, creative finance…), whose results carry coverage
  // statements: it gets the same relay rule (founder rulings 2026-12-17B 2(b)).
  const systemPrompt =
    `${PAX_SYSTEM_PROMPT}\n\n${PAX_COVERAGE_RELAY_BLOCK}` +
    (verticalBlock ? `\n${verticalBlock}` : "") +
    (rejectionBlock ? `\n${rejectionBlock}` : "");

  const chatMessages: OpenAI.ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt }
  ];
  
  for (const msg of previousMessages) {
    if (msg.role === "user") {
      chatMessages.push({ role: "user", content: msg.content });
    } else if (msg.role === "agent") {
      chatMessages.push({ role: "assistant", content: msg.content });
    }
  }
  
  chatMessages.push({ role: "user", content: message });
  
  const toolsUsed: string[] = [];
  const actionsPerformed: any[] = [];
  
  const openai = getOpenAIClient();

  // Audit F-16-1: enforce the platform cost ceiling + record spend. This
  // tool-calling agent can't route through routeAITask (no tool support), so
  // it gets the ceiling gate and telemetry directly.
  await assertAiSpendAllowed(org.id);

  const traceStarted = clock.nowMs();
  let response = await meteredChatCompletion(openai, {
    model: "openai/gpt-4o",
    messages: chatMessages,
    tools,
    tool_choice: "auto"
  }, { taskType: "support_chat", orgId: org.id, origin: "customer" });

  let assistantMessage = response.choices[0].message;

  // Capture the initial LLM call for action-replay. Tool-call iterations
  // are skipped — only the user-facing first turn gets traced, which is
  // enough to answer "why did Pax route to X?" without bloating the
  // table with every chain step.
  try {
    const { logAgentTrace } = await import("../services/agentLlmTraces");
    void logAgentTrace({
      organizationId: org.id,
      agentCodename: "pax",
      purpose: "support_chat",
      model: "openai/gpt-4o",
      systemPrompt,
      userPrompt: message,
      response: assistantMessage.content ?? JSON.stringify(assistantMessage.tool_calls ?? ""),
      latencyMs: clock.nowMs() - traceStarted,
      inputTokens: response.usage?.prompt_tokens,
      outputTokens: response.usage?.completion_tokens,
      metadata: { ticketId, userId },
    });
  } catch {
    // never block the chat on a trace write
  }
  
  let toolIterations = 0;
  while (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
    if (++toolIterations > MAX_TOOL_ITERATIONS) {
      logger.warn(`[support-agent] Tool-calling loop exceeded ${MAX_TOOL_ITERATIONS} iterations — breaking`);
      break;
    }

    const toolResults: OpenAI.ChatCompletionToolMessageParam[] = [];

    for (const toolCall of assistantMessage.tool_calls) {
      if ('function' in toolCall) {
        const args = JSON.parse(toolCall.function.arguments);
        // Support-origin: asks the customer taps in the support chat; the
        // human in the conversation is recorded as who asked.
        const result = await executeSupportTool(toolCall.function.name, args, org, ticketId, {
          origin: "support",
          userId,
        });

        toolsUsed.push(toolCall.function.name);
        actionsPerformed.push({
          action: toolCall.function.name,
          target: args,
          result: result.data || result.error,
          success: result.success
        });

        toolResults.push({
          role: "tool",
          tool_call_id: toolCall.id,
          // Tier 1B: customer-content fields wrapped in the untrusted
          // envelope before re-entering the model channel.
          content: serializeToolResultForModel(toolCall.function.name, result)
        });
      }
    }

    chatMessages.push(assistantMessage as any);
    chatMessages.push(...toolResults);

    response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: chatMessages,
      tools,
      tool_choice: "auto"
    }, { taskType: "support_chat", orgId: org.id, origin: "customer" });

    assistantMessage = response.choices[0].message;
  }

  // The empty-reply fallback used to say "Let me escalate this to our support
  // team" and escalated nothing. It now says only what is true: the ticket the
  // customer is writing in is open, and support staff read open tickets.
  const rawFinal = assistantMessage.content || "I'm having trouble answering that right now. Your ticket stays open, and the support team can see it.";

  // Phase 4 W21-22 — compliance post-validator. Customer-support auto-resolver
  // routinely answers questions that brush against tax / contract / lender
  // territory; route through Opus extended-thinking before persisting.
  let finalResponse = rawFinal;
  try {
    const compliance = await validateCompliance({
      candidate: rawFinal,
      domain: "general",
      surface: "support.auto-resolve",
      organizationId: org.id,
      userPrompt: message,
    });
    finalResponse = compliance.response;
  } catch (err) {
    logger.warn("[support-agent] compliance validator failed — using raw response", {
      metadata: { detail: err instanceof Error ? err.message : err },
    });
  }

  await db.insert(supportTicketMessages).values({
    ticketId,
    role: "agent",
    content: finalResponse,
    agentName: "Pax",
    toolsUsed: toolsUsed.length > 0 ? toolsUsed : null,
    actionsPerformed: actionsPerformed.length > 0 ? actionsPerformed : null
  });
  
  return {
    response: finalResponse,
    toolsUsed,
    actionsPerformed
  };
}

export async function gatherSystemContext(org: Organization): Promise<{
  accountHealth: string;
  activeAlerts: number;
  recentErrors: string[];
  serviceStatus: Record<string, string>;
  usageSnapshot: Record<string, number>;
}> {
  try {
    // Get active alerts
    const { proactiveMonitor } = await import("../services/proactiveMonitor");
    const alerts = await proactiveMonitor.getActiveAlerts(org.id);
    
    // Get service health
    const { healthCheckService } = await import("../services/healthCheck");
    const healthResults = await healthCheckService.checkAll();
    const serviceStatus: Record<string, string> = {};
    healthResults.services.forEach(s => {
      serviceStatus[s.name] = s.status;
    });
    
    // Get usage snapshot
    const [leadCount] = await db.select({ count: sql<number>`count(*)` })
      .from(leads).where(and(eq(leads.organizationId, org.id), isNull(leads.deletedAt)));
    const [propertyCount] = await db.select({ count: sql<number>`count(*)` })
      .from(properties).where(eq(properties.organizationId, org.id));
    const [dealCount] = await db.select({ count: sql<number>`count(*)` })
      .from(deals).where(eq(deals.organizationId, org.id));
    
    // Determine account health
    let accountHealth = "healthy";
    if (alerts.length > 0) {
      const criticalAlerts = alerts.filter(a => a.severity === "critical" || a.severity === "error");
      if (criticalAlerts.length > 0) {
        accountHealth = "critical";
      } else {
        accountHealth = "needs_attention";
      }
    }
    
    // Get recent error alerts as strings
    const recentErrors = alerts
      .filter(a => a.severity === "error" || a.severity === "critical")
      .slice(0, 5)
      .map(a => a.title || a.message || "Unknown error");
    
    return {
      accountHealth,
      activeAlerts: alerts.length,
      recentErrors,
      serviceStatus,
      usageSnapshot: {
        leads: leadCount.count,
        properties: propertyCount.count,
        deals: dealCount.count
      }
    };
  } catch (error) {
    logger.error("[support] Failed to gather system context", error);
    return {
      accountHealth: "unknown",
      activeAlerts: 0,
      recentErrors: [],
      serviceStatus: {},
      usageSnapshot: {}
    };
  }
}

export async function createSupportTicket(
  org: Organization,
  userId: string,
  subject: string,
  description: string,
  options: {
    category?: string;
    priority?: string;
    pageContext?: string;
    errorContext?: any;
    source?: string;
    autoAttachContext?: boolean;
    /**
     * The customer asked for a PERSON (Pax's `escalate_to_support` tool).
     * The row is written already escalated — resolution_type 'escalated',
     * no assigned agent — which is the shape the founder's support sense
     * (autopilot/senses.ts readEscalatedSupportTickets) counts, and the AI
     * first-response pass is skipped: auto-answering a request for a human
     * would be the opposite of what was asked.
     */
    escalateToHuman?: boolean;
  } = {}
): Promise<SupportTicket> {
  // Auto-attach system context if requested or if likely to be helpful
  let systemContext = null;
  if (options.autoAttachContext !== false) {
    systemContext = await gatherSystemContext(org);
  }
  
  // Merge system context into error context
  const mergedContext = {
    ...options.errorContext,
    systemContext: systemContext
  };
  
  const [ticket] = await db.insert(supportTickets).values({
    organizationId: org.id,
    userId,
    subject,
    description,
    category: options.category || "general",
    priority: options.priority || "normal",
    pageContext: options.pageContext,
    errorContext: Object.keys(mergedContext).length > 0 ? mergedContext : null,
    source: options.source || "in_app",
    assignedAgent: options.escalateToHuman ? null : "pax",
    resolutionType: options.escalateToHuman ? "escalated" : null,
    status: "open"
  }).returning();
  
  await db.insert(supportTicketMessages).values({
    ticketId: ticket.id,
    role: "user",
    content: description
  });
  
  // If there's critical context, add it as a system message for Pax
  if (systemContext && (systemContext.activeAlerts > 0 || systemContext.accountHealth !== "healthy")) {
    const contextMessage = `[SYSTEM CONTEXT - AUTO-ATTACHED]
Account Health: ${systemContext.accountHealth}
Active Alerts: ${systemContext.activeAlerts}
${systemContext.recentErrors.length > 0 ? `Recent Errors: ${systemContext.recentErrors.join(", ")}` : ""}
Services: ${Object.entries(systemContext.serviceStatus).map(([k, v]) => `${k}:${v}`).join(", ")}`;

    await db.insert(supportTicketMessages).values({
      ticketId: ticket.id,
      role: "system",
      content: contextMessage
    });
  }

  // Legal / compliance intake: a TCPA complaint, cease-and-desist, data-
  // deletion request or litigation threat is a founder decision. Route it to
  // ONE urgent founder ask before Pax's first-response pass. Never throws.
  //
  // A ticket that opened a legal ask is the founder's, so Pax's first-response
  // pass does NOT run on it: the ask tells the founder "nothing has been
  // answered, deleted or promised on your behalf", and an autonomous answer
  // posted seconds later made that false. The ticket goes to the human queue
  // in the escalated shape the founder's support sense counts
  // (shared/support/remedyCatalog.ts FOUNDER_SUPPORT_CASES legal_or_compliance).
  //
  // The hold follows the CLASSIFICATION, not the ask's success: a legal ticket
  // whose founder ask could not be written still must not be auto-answered —
  // it goes to the human queue, where the support sense counts it.
  let legalHold = false;
  {
    const { escalateLegalIntake, classifyLegalIntake } = await import("../services/supportLegalIntake");
    legalHold = classifyLegalIntake(`${subject}\n${description ?? ""}`) !== null;
    await escalateLegalIntake({
      table: "support_tickets",
      recordId: ticket.id,
      organizationId: org.id,
      subject,
      description,
    });
  }
  if (legalHold && !options.escalateToHuman) {
    await db
      .update(supportTickets)
      .set({ resolutionType: "escalated", assignedAgent: null, updatedAt: clock.now() })
      .where(and(eq(supportTickets.id, ticket.id), eq(supportTickets.organizationId, org.id)))
      .catch((holdErr: unknown) =>
        logger.warn("[support] could not hand a legal-intake ticket to the human queue", {
          metadata: { ticketId: ticket.id, error: holdErr instanceof Error ? holdErr.message : String(holdErr) },
        }),
      );
  }

  // RAFE — AI first-response on ticket creation.
  //
  // The interactive path (processSupportChat) only fires when the customer
  // sends a follow-up *message*. A brand-new ticket therefore sat silent until
  // a human (or the customer) re-engaged — even though Pax could often answer
  // it immediately. We fire a single, bounded resolution pass through the SAME
  // Pax resolution agent the /pax-resolve route uses (resolveTicketWithPax):
  //   - high confidence → Pax posts the answer (labeled as Pax) + resolves;
  //   - low confidence  → Pax escalates to a human via the existing path.
  // It routes through the normal support AI client (shared OpenRouter wrapper),
  // so the platform's cost/ensemble gates apply. Fire-and-forget + best-effort:
  // a failure here NEVER blocks (or fails) ticket creation. Bug-reporter and
  // other direct-insert paths are intentionally unaffected — only tickets minted
  // through createSupportTicket get the auto first-response.
  if (!options.escalateToHuman && !legalHold) void (async () => {
    try {
      const { resolveTicketWithPax } = await import("./paxSupportResolver");
      const result = await resolveTicketWithPax(ticket.id, org);
      logger.info("[support] AI first-response pass complete", {
        metadata: {
          ticketId: ticket.id,
          autoResolved: result.autoResolved,
          escalated: result.escalated,
          confidence: result.confidence,
        },
      });
    } catch (firstResponseErr) {
      logger.warn("[support] AI first-response pass failed (non-fatal); handing the ticket to the human queue", {
        metadata: {
          ticketId: ticket.id,
          error:
            firstResponseErr instanceof Error
              ? firstResponseErr.message
              : String(firstResponseErr),
        },
      });
      // Nothing retries a failed pass, and the support backlog counts only
      // escalated tickets, so a ticket left assigned to Pax with no resolution
      // (the model was down when it was filed) was never seen again by a
      // worker or the founder. Hand it to the human queue — only if the failed
      // pass still holds it (Pax assigned, unresolved, still open).
      try {
        await db
          .update(supportTickets)
          .set({ resolutionType: "escalated", assignedAgent: null, status: "open", updatedAt: clock.now() })
          .where(
            and(
              eq(supportTickets.id, ticket.id),
              eq(supportTickets.organizationId, org.id),
              eq(supportTickets.assignedAgent, "pax"),
              isNull(supportTickets.resolutionType),
              eq(supportTickets.status, "open"),
            ),
          );
      } catch (handOffErr) {
        logger.error(
          "[support] could not hand a ticket with a failed first response to the human queue",
          handOffErr instanceof Error ? handOffErr : undefined,
          { metadata: { ticketId: ticket.id } },
        );
      }
    }
  })();

  return ticket;
}

export async function getSupportTickets(
  orgId: number,
  options: { status?: string; limit?: number; userId?: string } = {}
): Promise<SupportTicket[]> {
  const conditions = [eq(supportTickets.organizationId, orgId)];
  
  if (options.status) {
    conditions.push(eq(supportTickets.status, options.status));
  }
  if (options.userId) {
    conditions.push(eq(supportTickets.userId, options.userId));
  }
  
  return db.select()
    .from(supportTickets)
    .where(and(...conditions))
    .orderBy(desc(supportTickets.createdAt))
    .limit(options.limit || 50);
}

export async function getTicketMessages(ticketId: number) {
  return db.select()
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.ticketId, ticketId))
    .orderBy(supportTicketMessages.createdAt);
}
