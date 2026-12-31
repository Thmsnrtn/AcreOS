/**
 * The page a lender's payment link opens when the borrower is more than one
 * payment behind: pay one, or pay everything due (founder decision 2026-12-30).
 *
 * Both amounts are worked out when the page is opened and again when one is
 * picked, by the functions the borrower portal uses. The one shown comes back
 * with the pick only to be compared; what is charged is always the server's.
 *
 * Picking opens one card page on the lender's own Stripe account, and the note
 * names it in the slot the portal's card page uses. Whatever page the note
 * named before is closed first, so one amount can be paid, never both. The page
 * lasts an hour, so an amount can't be paid long after it was worked out.
 */
import crypto from "node:crypto";
import type { Response } from "express";
import { and, eq, max } from "drizzle-orm";
import { z } from "zod";
import { payments, type Note } from "@shared/schema";
import type { BorrowerPortalPaying } from "@shared/notes/borrowerPortalView";
import { db } from "../../db";
import { storage } from "../../storage";
import { installmentReceived } from "../../storage/countedPayments";
import { swapCardCheckoutSlot } from "../../storage/noteRepo";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { buildNoteChoiceCheckoutParams, customerMoneyReadOptions, prepareCustomerMoneyCall, resolveOrgCardProcessor } from "../customerMoneyRouting";
import { ACH_DEBIT_IN_FLIGHT_BORROWER_MESSAGE } from "./cardCheckoutGuard";
import { choiceSlot, notePaymentLinkAsk, NotePaymentLinkRefused, settleOpenCardPage } from "./notePaymentLink";
import { renderChoicePage, type ChoicePage } from "./notePaymentChoicePage";
import { lenderServicingPhase } from "./servicingPhase";

type Page = ChoicePage | { kind: "pay"; url: string };
type Choose = Extract<ChoicePage, { kind: "choose" }>;

/** Stripe takes half an hour at the least. */
const CARD_PAGE_LASTS_MS = 60 * 60 * 1000;

/** The note a code is for, while the note still names it. The random part is what lets a borrower in. */
async function noteOf(code: string): Promise<Note | null> {
  const [, organizationId, noteId] = /^(\d{1,9})-(\d{1,9})-[\w-]{32}$/.exec(code) ?? [];
  if (!noteId) return null;
  const note = await storage.getNote(Number(organizationId), Number(noteId));
  return note && note.paymentLinkId === choiceSlot(note.borrowerId, code) ? note : null;
}
const lenderOf = async (note: Note) => (await storage.getOrganization(note.organizationId))?.name?.trim() || null;

function borrowerMessage(refusal: NotePaymentLinkRefused, lender: string): string {
  switch (refusal.reason) {
    case "ach_debit_in_flight":
      return ACH_DEBIT_IN_FLIGHT_BORROWER_MESSAGE;
    case "payment_just_received":
      return "A card payment for this loan has just come in and is recorded. No other payment was taken.";
    case "payment_on_its_way":
      return "A payment for this loan is still going through. No other payment was taken. Wait for it to finish before you pay again.";
    default:
      return `This loan is not taking payments online. No payment was taken. Please contact ${lender}.`;
  }
}

async function choicesFor(code: string, note: Note): Promise<Choose | Extract<ChoicePage, { kind: "refused" }>> {
  const lender = (await lenderOf(note)) ?? "your lender";
  if ((await lenderServicingPhase(note.organizationId)).phase === "ended") {
    return { kind: "refused", message: `Payments to ${lender} can't be made here any more. Please contact ${lender} and pay them directly.` };
  }
  try {
    const ask = await notePaymentLinkAsk(note);
    return { kind: "choose", code, noteId: note.id, lender, oneCents: ask.amountCents, allCents: ask.catchUp?.amountCents ?? null, changed: false };
  } catch (err) {
    if (err instanceof NotePaymentLinkRefused) return { kind: "refused", message: borrowerMessage(err, lender) };
    throw err;
  }
}

const centsOf = (page: Choose, paying: BorrowerPortalPaying) => (paying === "catch_up" ? page.allCents : page.oneCents);

export async function openChoice(code: string, paid: boolean): Promise<Page> {
  const note = await noteOf(code);
  // Back from Stripe. The payment may be recorded already, and the link off.
  if (paid) return { kind: "paid", lender: note && (await lenderOf(note)) };
  return note ? choicesFor(code, note) : { kind: "gone" };
}

const pick = z.object({ paying: z.enum(["payment", "catch_up"]), shown: z.string().regex(/^\d{1,12}$/) });

/** Open the card page for the amount picked, or answer with the page that says why not. */
export async function chooseAndPay(code: string, answer: { paying: unknown; shown: unknown }, originFor: (organizationId: number) => string): Promise<Page> {
  const note = await noteOf(code);
  if (!note) return { kind: "gone" };
  const page = await choicesFor(code, note);
  if (page.kind !== "choose") return page;
  const picked = pick.safeParse(answer);
  if (!picked.success) return page;
  const { paying, shown } = picked.data;
  const amountCents = centsOf(page, paying);
  if (amountCents === null || amountCents !== Number(shown)) return { ...page, changed: true };

  const routing = await resolveOrgCardProcessor(note.organizationId);
  if (!routing.ok) return { kind: "refused", message: routing.borrowerMessage };
  const { processor } = routing;
  const { getUncachableStripeClient } = await import("../../stripeClient");
  const stripe = await getUncachableStripeClient();

  try {
    await settleOpenCardPage(stripe, note, processor);

    const [newest] = await db
      .select({ id: max(payments.id) })
      .from(payments)
      .where(and(eq(payments.organizationId, note.organizationId), eq(payments.noteId, note.id), installmentReceived()));
    const { params, options } = prepareCustomerMoneyCall(
      "borrower.card.checkout.choice",
      buildNoteChoiceCheckoutParams({
        noteId: note.id,
        organizationId: note.organizationId,
        lenderName: page.lender,
        amountCents,
        returnUrl: `${originFor(note.organizationId)}/pay-note/${code}`,
        expiresAt: new Date(clock.nowMs() + CARD_PAGE_LASTS_MS),
        afterPaymentId: newest?.id ?? 0,
      }),
      processor,
      // One key a press: a retry of this request can't make a second page.
      { idempotencyKey: `note-choice-${crypto.randomUUID()}` },
    );
    const made = await stripe.checkout.sessions.create(params, options);

    // Named first, then everything is read again. A payment recorded, a link
    // turned off, a debit started or another press while the page was being
    // made is seen here, or sees this page and closes it.
    // Nobody has been shown it, so one that can't be closed just runs out.
    const withdraw = () =>
      stripe.checkout.sessions
        .expire(made.id, undefined, customerMoneyReadOptions(processor, "borrower.card.checkout.expire"))
        .catch(() => undefined);
    let now: Page;
    try {
      const replaced = await swapCardCheckoutSlot(note.id, note.organizationId, made.id);
      if (replaced) await settleOpenCardPage(stripe, note, processor, { sessionId: replaced });
      const after = await noteOf(code);
      now = after ? await choicesFor(code, after) : { kind: "gone" };
      if (now.kind === "choose" && centsOf(now, paying) === amountCents && after?.pendingCheckoutSessionId === made.id && made.url) {
        return { kind: "pay", url: made.url };
      }
    } catch (err) {
      await withdraw();
      throw err;
    }
    await withdraw();
    return now.kind === "choose" ? { ...now, changed: true } : now;
  } catch (err) {
    if (err instanceof NotePaymentLinkRefused) return { kind: "refused", message: borrowerMessage(err, page.lender) };
    throw err;
  }
}

/** Send a page, or send the borrower on to Stripe. A failure is a page too. */
export async function answerChoicePage(res: Response, work: () => Promise<Page>): Promise<void> {
  let page: Page;
  try {
    page = await work();
  } catch (err) {
    logger.error("[pay-note] the payment page could not be answered", err instanceof Error ? err : undefined);
    page = { kind: "failed" };
  }
  // The form ends at Stripe, which may be on the lender's own address there.
  // The app's `form-action 'self'` would stop a browser following it.
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'",
  });
  if (page.kind === "pay") return res.redirect(303, page.url);
  const { status, html } = renderChoicePage(page);
  res.type("html").status(status).send(html);
}
