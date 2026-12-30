/**
 * Launch Legal & Peace-of-Mind Readiness checklist DATA.
 *
 * Source of truth for the /founder/legal-readiness page's copy: every
 * legal/operational obligation of launching RangeMeridian, grouped by area,
 * each with a plain-language status (a founder-readable mirror of
 * docs/legal/launch-readiness-checklist.md). This module is NOT bundled
 * by the client: the page (client/src/pages/founder/legal-readiness.tsx)
 * loads the same data as the served asset /legal-readiness.json through
 * the shared static-data loader, and the guard + icon rehydration in
 * client/src/lib/legal-readiness.ts rebuild the page's sections from it
 * (the BD-6 / diet pattern; tests/unit/legalReadinessServedAsData.test.ts
 * pins the asset deep-equal to this module, so the two cannot drift).
 * Tests import this module synchronously; client code must not
 * value-import it (type-only imports are erased and fine).
 *
 * A section's `icon` names a Lucide export; the component in code binds
 * the name to the component (icons never travel in the data as code).
 *
 * Regenerate the asset after editing:
 *   npx tsx -e 'import {LEGAL_READINESS_DATA} from "./client/src/data/legal-readiness-data"; import fs from "node:fs"; fs.writeFileSync("client/public/legal-readiness.json", JSON.stringify(LEGAL_READINESS_DATA, null, 2)+"\n")'
 */

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export type LegalReadinessStatus = "done" | "needs-tom" | "needs-vendor" | "open";

/** A Lucide export name (the page's icon map binds name → component). */
export type LegalReadinessIconKey =
  | "Building2"
  | "FileText"
  | "Database"
  | "Scale"
  | "CreditCard"
  | "PenTool"
  | "ShieldCheck"
  | "Umbrella"
  | "MapPin";

export interface LegalReadinessItemData {
  label: string;
  status: LegalReadinessStatus;
  note: string;
}

export interface LegalReadinessSectionData {
  title: string;
  icon: LegalReadinessIconKey;
  items: LegalReadinessItemData[];
}

export interface LegalReadinessData {
  sections: LegalReadinessSectionData[];
}

// ---------------------------------------------------------------------------
// The checklist (verbatim from the pre-extraction page)
// ---------------------------------------------------------------------------

export const LEGAL_READINESS_DATA: LegalReadinessData = {
  sections: [
    {
      title: "1. Business entity, registered agent, EIN",
      icon: "Building2",
      items: [
        { label: "Form the operating entity (LLC)", status: "needs-tom", note: "No entity = Tom is personally RangeMeridian today. The #1 item. Tom decides LLC-now vs. deferred C-corp." },
        { label: "Operating Agreement", status: "needs-vendor", note: "Reinforces the liability shield. Template via formation service; ~1 lawyer hour to review." },
        { label: "EIN (federal tax ID)", status: "open", note: "Free, ~10 min at IRS.gov once the entity exists." },
        { label: "Registered agent", status: "needs-vendor", note: "Receives legal service; also keeps Tom's home address off emails + Terms." },
        { label: "C-corp / Delaware conversion", status: "needs-tom", note: "DEFERRED per Tom's 2026-06-06 H1 decision. No action this quarter." },
      ],
    },
    {
      title: "2. Terms of Service + Privacy Policy",
      icon: "FileText",
      items: [
        { label: "ToS v1 drafted", status: "done", note: "docs/legal/terms-of-service.md — tool-not-advisor, AI disclosure, liability cap." },
        { label: "Privacy Policy v1 drafted", status: "done", note: "docs/legal/privacy-policy.md — controller/processor roles, never-sell commitment." },
        { label: "New ToS/Privacy live on pages", status: "needs-tom", note: "Verify /terms + /privacy render v1, not old thin version (Iris's surface)." },
        { label: "Sub-processor list completeness", status: "open", note: "Audit gap: add Anthropic, Fly, Cloudflare, Mercury, SES, PostHog, Twilio, Clerk." },
        { label: "Lawyer review before public reliance", status: "needs-vendor", note: "~2-3 counsel hours on ToS/Privacy/DPA; liability cap + class waiver are the priority." },
        { label: "Deletion timeline matches constitution (7 days)", status: "needs-tom", note: "Old policy said 30; constitution #8 says 7. Verify live page." },
      ],
    },
    {
      title: "3. Data licensing posture",
      icon: "Database",
      items: [
        { label: "Data-license register in code", status: "done", note: "server/services/providers/data-licenses.ts — license + redistributable per source." },
        { label: "Federal sources redistributable (§105)", status: "done", note: "FEMA/USGS/USDA/USFWS/Census/BLM/EPA = public domain, redistributable." },
        { label: "County 'review-required' default", status: "done", note: "Live-passthrough only until a human reads each county's portal terms." },
        { label: "OSM ODbL attribution rendered", status: "needs-tom", note: "'© OpenStreetMap contributors' required on the map (Iris/Krieger surface)." },
        { label: "Public-data accuracy disclosure", status: "open", note: "Add 'public records may be out of date; verify with county' near displayed values." },
      ],
    },
    {
      title: "4. The 'tool, not advisor' line",
      icon: "Scale",
      items: [
        { label: "'Not a broker/lender/adviser' in ToS", status: "done", note: "ToS §2/§3 state it plainly. Core legal armor." },
        { label: "Pax fiduciary boundary in prompts", status: "done", note: "Constitution #12; audited system prompts refer out to licensed pros." },
        { label: "AI disclosure at first interaction", status: "needs-tom", note: "Constitution #7 + CO SB 24-205. Verify server-side gate shipped (Iris)." },
        { label: "'Estimated' labels on Pax dollar figures", status: "needs-tom", note: "Revenue-impact ranges must read as estimates, not predictions (Iris/Soren)." },
        { label: "Disclaimer coverage on every data surface", status: "needs-tom", note: "Valuation ≠ appraisal; wrong flood read = real-harm claim; FCRA on owner data." },
      ],
    },
    {
      title: "5. Payments, refunds, dunning, sales tax",
      icon: "CreditCard",
      items: [
        { label: "Stripe processor (no card data stored)", status: "done", note: "Keeps RangeMeridian out of heavy PCI scope; Stripe handles it." },
        { label: "Auto-renewal clear-and-conspicuous", status: "needs-tom", note: "FTC Negative Option Rule: annual total must be equal-weight to monthly (Iris/Soren)." },
        { label: "Easy cancellation", status: "done", note: "Constitution #4 + FTC click-to-cancel. Keep it true." },
        { label: "Refund policy", status: "needs-tom", note: "Terms are a Tom business decision; Beatrice drafts the language once chosen." },
        { label: "Dunning / failed-payment flow", status: "open", note: "Retry + notice beats silent cutoff; avoids billing disputes." },
        { label: "SaaS sales-tax / economic nexus", status: "needs-vendor", note: "Below thresholds at Phase 0; Stripe Tax + accountant as MRR grows. MA taxes some software." },
      ],
    },
    {
      title: "6. Native e-sign validity (ESIGN/UETA)",
      icon: "PenTool",
      items: [
        { label: "ESIGN §101(c) consent gate", status: "done", note: "Fail-closed gate + idempotency (commit 4b1a8174)." },
        { label: "Five §101(c) disclosures present", status: "needs-tom", note: "Verify EsignConsentDialog has all five verbatim (Iris)." },
        { label: "Audit trail (IP, UA, timestamp)", status: "done", note: "signing_consent_audit captures attributability." },
        { label: "7-year retention of signing records", status: "needs-tom", note: "Matches contract statute of limitations; verify retention policy." },
      ],
    },
    {
      title: "7. Customer data: security, breach, deletion, DPA",
      icon: "ShieldCheck",
      items: [
        { label: "DPA drafted", status: "done", note: "docs/legal/data-processing-agreement.md — processor terms; B2B sales unblocker." },
        { label: "Security posture documented", status: "open", note: "'Reasonable security' standard; honest controls, no certs we don't have." },
        { label: "50-state breach-notification readiness", status: "open", note: "All 50 states have laws. Need a one-page incident runbook BEFORE an incident." },
        { label: "GDPR 72-hour breach notification stated", status: "needs-tom", note: "Verify v1 Privacy doc includes Art. 33 commitment." },
        { label: "7-day deletion (constitutional)", status: "done", note: "Constitution #8; /founder/dsar + legal-holds operate it." },
      ],
    },
    {
      title: "8. Insurance to consider (options, not advice)",
      icon: "Umbrella",
      items: [
        { label: "Tech E&O / Professional Liability", status: "needs-vendor", note: "Most relevant for a data+AI product; covers cost of defending a 'your data cost me' claim." },
        { label: "Cyber liability", status: "needs-vendor", note: "Breach-response + a lawyer on call. Pairs with the breach runbook." },
        { label: "General liability (CGL)", status: "needs-vendor", note: "Lower priority for pure software; often bundled cheaply in a tech BOP." },
      ],
    },
    {
      title: "9. Massachusetts-specific items",
      icon: "MapPin",
      items: [
        { label: "MA breach law (93H) readiness", status: "open", note: "Notice to residents + MA AG + Consumer Affairs. Folds into the breach runbook." },
        { label: "MA WISP (201 CMR 17.00)", status: "open", note: "MA uniquely requires a Written Information Security Program for holding MA residents' PI." },
        { label: "MA SaaS sales-tax treatment", status: "needs-vendor", note: "MA taxes prewritten software; SaaS is fact-specific — accountant question." },
        { label: "Foreign-entity registration in MA", status: "needs-vendor", note: "If formed outside MA but operated from MA. Moot if formed in MA." },
      ],
    },
  ],
};
