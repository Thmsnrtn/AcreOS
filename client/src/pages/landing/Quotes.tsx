/**
 * Prototype reference: /acreos-landing/sections-2.jsx → Quotes (lines 136-169)
 *
 * Replaces the prior testimonial grid with a set of product-mechanic
 * statements. With a small founding cohort, testimonial-style social
 * proof anti-sells on a public landing page. Each card describes one
 * concrete thing the system does, anchored to a verb and a visible
 * artifact (draft, log, alert, file).
 *
 * The card layout, decorative quote-mark glyph, divider, and avatar
 * circle are retained — the avatar now carries a short token mark
 * ("PAX", "LOG", etc.) instead of an initial, since these are not
 * person-quotes.
 */

import type { LandingCopy } from "./copy";

type MechCard = {
  /** Single-sentence mechanic statement, in third-person. */
  q: string;
  /** Short scope label (e.g. "Lead reply pipeline"). */
  n: string;
  /** Surface or artifact the mechanic produces. */
  r: string;
  /** Short numeric/glyph token rendered in the card's avatar circle. */
  tag: string;
};

const MECHANICS: MechCard[] = [
  {
    q: "One tap on any inbound message drafts the reply — reviewed by the operator before anything sends.",
    n: "Lead reply pipeline",
    r: "Inbox → Pax draft on demand",
    tag: "01",
  },
  {
    // The overnight run (server/jobs/autonomousDealMachine.ts) matches the
    // org's own tax-sale listings to its buy box and creates NO leads; the
    // matches are read back for that org only and shown on Today
    // (GET /api/today/overnight-matches → components/today/OvernightMatches).
    // overnightMatchesReachToday.test.ts ties this sentence to that surface.
    q: "Your imported tax-sale lists are matched against your buy-box overnight. Matches wait for you on Today by morning.",
    n: "Overnight buy-box match",
    r: "Tax-sale list → Today",
    tag: "02",
  },
  {
    // activity_log carries userId / teamMemberId for a person and agentType for
    // Pax, so the attribution named here is the one the row actually holds.
    q: "Every deal traced from first touch to closed file — parcels by APN, notes by loan number, rehabs by property ID. Each action timestamped and attributed to the person who did it, or to Pax.",
    n: "Deal audit trail",
    r: "Per-deal activity log",
    tag: "03",
  },
  {
    q: "Mailers merged from the lead list with address validation and deduplication before send. Bounces logged back to the lead record.",
    n: "Mail campaigns",
    r: "Lead list → print queue",
    tag: "04",
  },
  {
    // Claims pass N-4 (2026-12-08), scope-rewritten 2026-12-18: the old card
    // said receipts and month-end statements went out for every note. A
    // receipt goes out only for a payment on the lender's own processor
    // (portalPaymentPosting sendReceipt), and an acquired note outside
    // Reg-Z §1026.41 scope gets a recorded skip reason, not a statement
    // (periodicStatements/predicate.ts). Registered in audit-public-claims.ts.
    q: "Notes serviced on schedule: late payments flagged from the payment record, receipts generated for payments on your own processor, and monthly borrower statements produced, with the reason recorded when a loan is out of scope.",
    n: "Note servicing",
    r: "Note ledger → receipts",
    tag: "05",
  },
  {
    q: "Pipeline state visible from one screen. Stage transitions, callbacks, and offers logged without manual data entry.",
    n: "Pipeline view",
    r: "All-deal status board",
    tag: "06",
  },
];

export function Quotes({ copy }: { copy: LandingCopy["quotes"] }) {
  const c = copy;
  return (
    <section className="lp-section" id="quotes">
      <div className="lp-eyebrow">{c.eyebrow}</div>
      <h2 className="lp-section-title">{c.title}</h2>

      <div className="lp-quotes-grid">
        {MECHANICS.map((m, i) => (
          <figure key={i} className="lp-quote-card">
            <div className="lp-quote-mark" aria-hidden="true">
              {"“"}
            </div>
            <blockquote className="lp-quote-text">{m.q}</blockquote>
            <figcaption className="lp-quote-foot">
              <div className="lp-quote-avatar">{m.tag}</div>
              <div>
                <div className="lp-quote-name">{m.n}</div>
                <div className="lp-quote-role">{m.r}</div>
              </div>
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
