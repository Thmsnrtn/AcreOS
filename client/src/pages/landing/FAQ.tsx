/**
 * Prototype reference: /acreos-landing/sections-3.jsx → FAQ (lines 118-149)
 *
 * Accordion with 8 items. Single-open behavior (clicking another item
 * closes the previous). First item open by default. Plus/minus icon
 * rotates between collapsed and expanded; brand color when expanded.
 */

import { useState } from "react";
import type { LandingCopy } from "./copy";

const ITEMS = [
  {
    q: "Can existing lists be imported?",
    // Named four vendors, of which REISift and Pebble appear nowhere else in
    // this repository — the import path has no preset for ANY vendor. It is a
    // generic header map (LEAD_COLUMN_MAP) offered to the customer as
    // `columnHints`, plus a user-supplied fieldMap for whatever it did not
    // recognise (server/services/importExport.ts, server/routes-import-export
    // .ts). "Dedupes against owners already mailed" was also more than the
    // code does: findDuplicateLeads matches on name / email / phone / address
    // against leads you already have, with no reference to mail history.
    // Naming a system on a public page is read as "tested with my data"
    // (2026-09-04 review); the mechanism below is both true and stronger.
    a: "Yes. Import a CSV from any source — a skip-trace export, a county list, a plain spreadsheet. Eighty Chains recognizes the common column headers, lets you map the rest as you import, and skips contacts already in your pipeline.",
  },
  {
    q: "Where does the data come from?",
    // Was "…licensed parcel datasets in all 50 states": free parcel services
    // cover about ten states plus the counties that publish one, and no
    // nationwide licence is held yet (ruling 2026-09-29 #2).
    a: "Free county and state parcel services where a county publishes one, federal datasets (FEMA, USDA, USGS, Census), and licensed providers when your plan or your own key includes them. Coverage varies by county. We disclose the source on every Pax analysis.",
  },
  {
    q: "Can the AI assistant be turned off?",
    a: "Yes. Pause everything with one tap, or set Pax to ask before it changes anything. Pax's own drafts never send until you tap Approve — and anything you automate (drips, campaigns) sends only on the schedule you switched on.",
  },
  {
    q: "Does this replace an existing CRM?",
    a: "Yes. Eighty Chains includes a CRM purpose-built for property investing — pipeline stages, contact records, callback queues, and a lead inbox with Pax drafts in one place.",
  },
  {
    q: "What about existing notes and loans?",
    // "Beanstalk" and "Note Servicing Center" appeared in this sentence and
    // NOWHERE else in client/, server/ or shared/ — there is no importer, no
    // preset and no integration for either. The CSV half is real and well
    // built (importNotesFromCSV for originated, the note-tape import for purchased; NOTE_COLUMN_MAP
    // served as columnHints, a user fieldMap, and a Reg-Z §1026.43 gate on
    // originated notes), so it is what the answer now describes.
    // "Migration support is included on a 30-min call" is an unbounded human
    // commitment nothing in the product schedules or tracks; it is removed
    // rather than replaced with a different promise (2026-09-04 review).
    a: "Import them from a CSV — originated and purchased notes each have their own import, with the common columns recognized and the rest mapped as you go. From there Eighty Chains carries the loan: balances, posted payments, and the borrower record.",
  },
  {
    q: "Can a partner or assistant share access?",
    a: "Yes. Pro and Scale plans include multi-user with role-based permissions — a teammate can't see financials unless explicitly granted.",
  },
  {
    q: "How fast can a new operator get started?",
    // "Define the buy-box, and the first list pulls overnight" described an
    // engine that did not exist: no job pulls a list for a customer. The
    // county job (countyAssessorIngest) computes county market statistics
    // only. copy.ts's own truth-note (lines 42-56) had already retired the
    // sibling "Monday at 6am" sentence for exactly this reason; this one
    // survived it.
    // UPDATED 2026-12-18: since 2026-12-07 there IS an overnight buy-box
    // match (server/jobs/autonomousDealMachine.ts via
    // server/services/dealMachineFeedstock.ts). It matches tax-sale listings
    // the org ALREADY imported against the buy box it set, and its matches
    // wait on Today (GET /api/today/overnight-matches). It still pulls no
    // list and creates no lead, so "the first list pulls overnight" stays
    // false, and this answer does not need to mention the match.
    // What genuinely runs on a schedule: lead nurturing scores and stages
    // leads behind the org's leadScoring switch (server/jobs/leadCampaignJobs
    // .ts, both stances, pause-aware), and sequenceProcessor sends the drips
    // you turned on (runScheduledJobs.ts:291). Both are "rules you turned on
    // run by themselves"; messages still wait for a tap.
    a: "Same day. Import your first list and the rules you've switched on start working it — scoring and staging happen without you. Drips you turn on send on their own schedule. Every message Pax writes still waits for your tap.",
  },
  {
    q: "What happens on cancel?",
    // "Eighty Chains retains nothing after cancellation" was false. Conformed
    // 2026-11 (claims register CR-037 / E-37) to the conformed Privacy
    // Policy: deletion within 30 days of a verified request, subject to
    // legally-required retention and legal holds. The deletion routine
    // agrees: server/services/orgDeletion.ts retains audit_events under GDPR
    // Art. 17(3)(b) and detaches rather than deletes the financial ledger.
    // A public promise the product cannot keep is the one kind of copy this
    // repo may never ship (2026-09-04 review).
    a: "Export everything to CSV in one click — leads, properties, deals and notes, or a full backup. No data hostage-taking. After you cancel, we complete deletion of your account and lead data within 30 days of a verified request, except records the law requires us to keep or that sit under a legal hold — tax and loan records are kept on the retention schedule our Privacy Policy states.",
  },
];

export function FAQ({ copy }: { copy: LandingCopy["faq"] }) {
  const c = copy;
  const [openIdx, setOpenIdx] = useState<number | null>(0);

  return (
    <section className="lp-section" id="faq">
      <div className="lp-eyebrow">{c.eyebrow}</div>
      <h2 className="lp-section-title">{c.title}</h2>
      <div className="lp-faq-list">
        {ITEMS.map((it, i) => {
          const open = openIdx === i;
          return (
            <div key={i} className={`lp-faq-item ${open ? "lp-faq-open" : ""}`}>
              {/* Heading wrapper gives screen-reader users a navigable
                  h3 per question (h2 section title → h3 questions);
                  visual styling lives entirely on the button. */}
              <h3 className="lp-faq-h">
                <button
                  type="button"
                  id={`faq-q-${i}`}
                  className="lp-faq-q"
                  onClick={() => setOpenIdx(open ? null : i)}
                  aria-expanded={open}
                  aria-controls={`faq-a-${i}`}
                >
                  <span>{it.q}</span>
                  <span className="lp-faq-icon" aria-hidden="true">
                    {open ? "–" : "+"}
                  </span>
                </button>
              </h3>
              {open && (
                <div
                  id={`faq-a-${i}`}
                  role="region"
                  aria-labelledby={`faq-q-${i}`}
                  className="lp-faq-a"
                >
                  {it.a}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
