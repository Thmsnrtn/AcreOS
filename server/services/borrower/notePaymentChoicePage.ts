/**
 * What the borrower sees on a payment choice (notePaymentChoice.ts). It shows
 * what a Stripe link shows (the lender, the note's number, the amount) and the
 * second amount. No borrower, balance, date or number of payments missed.
 */
import { formatCents } from "@shared/finance/cents";
import type { BorrowerPortalPaying } from "@shared/notes/borrowerPortalView";
import { plainPage } from "../../utils/plainPage";
import { escapeHtml } from "../seo/serverHead";

export type ChoicePage =
  /** `allCents` null: one payment is all that is due now. `changed`: they picked an amount that no longer stands. */
  | { kind: "choose"; code: string; noteId: number; lender: string; oneCents: number; allCents: number | null; changed: boolean }
  | { kind: "refused"; message: string }
  /** Back from Stripe. `lender` null when the link is already off. */
  | { kind: "paid"; lender: string | null }
  /** The link was used, replaced or turned off, or was never one of ours. */
  | { kind: "gone" }
  | { kind: "failed" };

function choices(p: Extract<ChoicePage, { kind: "choose" }>): string {
  const option = (paying: BorrowerPortalPaying, title: string, about: string, cents: number) => `<form method="post" action="/pay-note/${escapeHtml(p.code)}">
    <h2>${title}</h2>
    ${about}
    <input type="hidden" name="shown" value="${cents}">
    <button name="paying" value="${paying}">Pay ${formatCents(cents)}</button>
  </form>`;
  const both = p.allCents !== null;
  return [
    `<p>Note #${p.noteId}</p>`,
    p.changed && `<p role="alert"><strong>What is owed has changed since this page was opened. No payment was taken. Please look at the amount again.</strong></p>`,
    option("payment", "One payment", "", p.oneCents),
    p.allCents !== null && option("catch_up", "Everything due now", "<p>Brings this loan up to date.</p>", p.allCents),
    `<p>${both ? "Both amounts include" : "This includes"} any late fees owed. You pay by card on ${escapeHtml(p.lender)}&rsquo;s own Stripe account. This link takes one payment.</p>`,
  ]
    .filter(Boolean)
    .join("\n  ");
}

export function renderChoicePage(page: ChoicePage): { status: number; html: string } {
  const say = (status: number, title: string, text: string) => ({ status, html: plainPage(title, `<p>${escapeHtml(text)}</p>`) });
  switch (page.kind) {
    case "choose":
      return { status: page.changed ? 409 : 200, html: plainPage(`Loan payment to ${page.lender}`, choices(page)) };
    case "refused":
      return say(409, "No payment can be made here now", page.message);
    case "paid":
      // Without a live link there is nobody to name, and nothing to vouch for.
      return page.lender
        ? say(200, "Thank you", `Your card payment to ${page.lender} was made through Stripe. It can take a few minutes to show on their records.`)
        : say(200, "Thank you", "If you have just paid, your card payment was made through Stripe. If you have a question about your loan, contact your lender.");
    case "gone":
      return say(404, "This link is no longer active", "It may have been used already or replaced by a newer one. To pay, ask your lender for a new link.");
    case "failed":
      return say(500, "This page could not be opened", "Trying to open it charged nothing. Please try again in a few minutes, or contact your lender.");
  }
}
