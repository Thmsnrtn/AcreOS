/**
 * The payment link a lender sends a borrower.
 *
 * It asks for what the borrower portal would ask for (`borrowerAmountDueNow`),
 * and is refused where the portal refuses: the note takes no payment, or an
 * autopay debit is on its way. It takes cards only, takes one payment, and a
 * note has one link out at a time: `notes.payment_link_id` names it, and it is
 * used again, or turned off before another is made.
 *
 * Every call here is on the lender's own Stripe account.
 */
import type Stripe from "stripe";
import { and, eq, isNotNull } from "drizzle-orm";
import { notes, payments, type Note } from "@shared/schema";
import { formatCents } from "@shared/finance/cents";
import { db } from "../../db";
import { storage } from "../../storage";
import { movePaymentLinkSlot } from "../../storage/noteRepo";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import {
  customerMoneyReadOptions,
  defaultCustomerMoneyRoutingDeps,
  resolveOrgCardProcessor,
  type ConnectedProcessor,
} from "../customerMoneyRouting";
import { achDebitInFlightForNote, isResourceMissing } from "./cardCheckoutGuard";
import { borrowerAmountDueNow } from "./portalView";
import { postBorrowerPortalCheckoutPayment, servicedNoteTakesPayment } from "./portalPaymentPosting";

/** A link that was not made, and the sentence that says why. */
export class NotePaymentLinkRefused extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly reason:
      | "note_not_taking_payments"
      | "ach_debit_in_flight"
      | "nothing_owed"
      | "payment_just_received"
      | "payment_on_its_way"
      | "busy",
    message: string,
  ) {
    super(message);
    this.name = "NotePaymentLinkRefused";
  }
}

export interface NotePaymentLinkAsk {
  amountCents: number;
  /** Part payments already made toward this installment. */
  alreadyPaidCents: number;
  lateFeesOwedCents: number;
}

/** What a link for this note asks for now. Throws `NotePaymentLinkRefused` when it can ask for nothing. */
export async function notePaymentLinkAsk(note: Note): Promise<NotePaymentLinkAsk> {
  if (!servicedNoteTakesPayment(note.status)) {
    throw new NotePaymentLinkRefused(
      400,
      "note_not_taking_payments",
      `This note is ${String(note.status ?? "not open").replace(/_/g, " ")}, so it isn't taking payments. No link was made.`,
    );
  }
  if (await achDebitInFlightForNote(note.organizationId, note.id)) {
    throw debitOnItsWay();
  }
  const { amountDue, lateFeesOwedCents } = await borrowerAmountDueNow(note);
  if (!(amountDue.paymentCents > 0)) {
    throw new NotePaymentLinkRefused(400, "nothing_owed", "Nothing is owed on this note, so there is nothing to ask for. No link was made.");
  }
  return { amountCents: amountDue.paymentCents, alreadyPaidCents: amountDue.alreadyPaidCents, lateFeesOwedCents };
}

const debitOnItsWay = () =>
  new NotePaymentLinkRefused(
    409,
    "ach_debit_in_flight",
    "An autopay debit for this note is still clearing. Wait for it to finish, so the borrower isn't charged twice.",
  );

const onItsWay = () =>
  new NotePaymentLinkRefused(
    409,
    "payment_on_its_way",
    "The borrower has a payment on its way for this note. Wait for it to finish, so they aren't charged twice.",
  );

type Client = Pick<Stripe, "checkout" | "paymentLinks">;
type Session = Stripe.Checkout.Session;

async function recordedAlready(note: Note, session: Session): Promise<boolean> {
  const intent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  // Payments posted before 2026-09 were named by the payment intent.
  for (const id of [session.id, intent]) {
    if (!id) continue;
    const [row] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.organizationId, note.organizationId), eq(payments.noteId, note.id), eq(payments.transactionId, id)))
      .limit(1);
    if (row) return true;
  }
  return false;
}

/** A paid page our ledger has not heard about: record it by the one rule, and make no link. */
async function stopIfPaidAndUnrecorded(note: Note, session: Session, source: "borrower_portal" | "payment_link"): Promise<void> {
  if (session.payment_status !== "paid" || (await recordedAlready(note, session))) return;
  const posted = await postBorrowerPortalCheckoutPayment({ note, stripeSession: session, source });
  if (posted.outcome !== "posted") return;
  throw new NotePaymentLinkRefused(
    409,
    "payment_just_received",
    `A card payment of ${formatCents(posted.amountCents)} from the borrower has just come in and is recorded on this note. No new link was made.`,
  );
}

/** A bank payment made through an older link, not settled yet. */
function stillClearing(session: Session): boolean {
  const intent = session.payment_intent;
  return session.status === "complete" && session.payment_status !== "paid" && typeof intent === "object" && intent?.status === "processing";
}

/** What was found on a link as it was turned off, for an autopay debit about to be made. */
export type PaymentLinkClosed =
  /** Nothing on it, or only what the ledger already has. */
  | "off"
  /** Paid, and recorded just now. */
  | "paid"
  /** Paid by bank through an older link, and not settled yet. */
  | "clearing";

/** The card page the borrower opened from the portal: close it, or wait for what was paid on it. */
async function settlePortalPage(stripe: Client, note: Note, processor: ConnectedProcessor): Promise<void> {
  const id = note.pendingCheckoutSessionId;
  if (!id) return;
  const options = customerMoneyReadOptions(processor, "borrower.card.checkout.retrieve");
  const read = async () => {
    try {
      return await stripe.checkout.sessions.retrieve(id, undefined, options);
    } catch (err) {
      if (isResourceMissing(err)) return null;
      throw err;
    }
  };
  let session = await read();
  if (session?.status === "open") {
    try {
      await stripe.checkout.sessions.expire(id, undefined, options);
      return;
    } catch {
      // Refused because it is being paid, or was paid a moment ago.
      session = await read();
      if (session?.status === "open") throw onItsWay();
    }
  }
  if (session?.status === "complete") await stopIfPaidAndUnrecorded(note, session, "borrower_portal");
}

async function sessionsOf(stripe: Client, linkId: string, processor: ConnectedProcessor): Promise<Session[]> {
  const page = await stripe.checkout.sessions.list(
    { payment_link: linkId, limit: 100, expand: ["data.payment_intent"] },
    customerMoneyReadOptions(processor, "connect.customer_money.payment_link.sessions"),
  );
  return page.data;
}

/**
 * Turn a link off, and close the pages already opened from it. Answers with
 * those pages as they ended up: one may have been paid just before it closed.
 * Throws when Stripe will not do it.
 */
async function turnOff(stripe: Client, linkId: string, processor: ConnectedProcessor): Promise<Session[]> {
  const options = customerMoneyReadOptions(processor, "connect.customer_money.payment_link.off");
  await stripe.paymentLinks.update(linkId, { active: false }, options);
  // Turning a link off stops new pages; one already open could still be paid.
  const ended: Session[] = [];
  for (const s of await sessionsOf(stripe, linkId, processor)) {
    if (s.status !== "open") {
      ended.push(s);
      continue;
    }
    try {
      ended.push(await stripe.checkout.sessions.expire(s.id, undefined, options));
    } catch (err) {
      const now = await stripe.checkout.sessions.retrieve(s.id, undefined, options);
      if (now.status === "open") throw err;
      ended.push(now);
    }
  }
  return ended;
}

/** Every link still on, on the lender's account: each click used to leave one. */
async function liveLinks(stripe: Client, processor: ConnectedProcessor): Promise<Stripe.PaymentLink[]> {
  const options = customerMoneyReadOptions(processor, "connect.customer_money.payment_link.list");
  const links: Stripe.PaymentLink[] = [];
  let after: string | undefined;
  do {
    const page = await stripe.paymentLinks.list({ active: true, limit: 100, starting_after: after }, options);
    links.push(...page.data);
    after = page.has_more ? page.data.at(-1)?.id : undefined;
  } while (after);
  return links;
}

/**
 * Links for this note that it does not name, made before it kept track. A paid
 * page on one is left to the webhook: it may be in the ledger under another id.
 */
const FORGOTTEN_AFTER_MS = 10 * 60 * 1000;
async function turnOffForgottenLinks(stripe: Client, note: Note, held: string | null, processor: ConnectedProcessor): Promise<void> {
  for (const link of await liveLinks(stripe, processor)) {
    const meta = link.metadata ?? {};
    if (link.id === held || meta.noteId !== String(note.id) || meta.organizationId !== String(note.organizationId)) continue;
    // Another click may have made its link and not named it yet. That click
    // turns its own link off if it loses.
    if (linkMadeAt(meta) > clock.nowMs() - FORGOTTEN_AFTER_MS) continue;
    if ((await sessionsOf(stripe, link.id, processor)).some(stillClearing)) throw onItsWay();
    await turnOff(stripe, link.id, processor);
  }
}
/** Links have no created date at Stripe, so the maker writes one. None means before that. */
const linkMadeAt = (meta: Stripe.Metadata) => Number(meta.madeAt) || 0;

const TRIES = 4;

/** Make the note's payment link, or hand back the one that already asks for the same amount. */
export async function makeNotePaymentLink(
  organizationId: number,
  noteId: number,
): Promise<NotePaymentLinkAsk & { url: string; paymentLinkId: string; reused: boolean }> {
  for (let i = 0; i < TRIES; i++) {
    const note = await storage.getNote(organizationId, noteId);
    if (!note) throw new Error("Note not found");
    const ask = await notePaymentLinkAsk(note);

    const { CustomerMoneyRefusedError, stripeConnectService } = await import("../stripeConnect");
    const routing = await resolveOrgCardProcessor(organizationId);
    if (!routing.ok) throw new CustomerMoneyRefusedError(routing.reason, routing.operatorMessage);
    const { processor } = routing;
    const { getUncachableStripeClient } = await import("../../stripeClient");
    const stripe: Client = await getUncachableStripeClient();

    await settlePortalPage(stripe, note, processor);

    const held = note.paymentLinkId;
    if (held) {
      const link = await linkOrNull(stripe, held, processor);
      if (link) {
        const sessions = await sessionsOf(stripe, held, processor);
        const unused = link.active && !sessions.some((s) => s.status === "complete");
        if (unused && link.metadata?.amountCents === String(ask.amountCents)) {
          return { ...ask, url: link.url, paymentLinkId: held, reused: true };
        }
        // Paid, before or as it was turned off: that payment is recorded instead.
        for (const s of await turnOff(stripe, held, processor)) await stopIfPaidAndUnrecorded(note, s, "payment_link");
      }
    }
    await turnOffForgottenLinks(stripe, note, held, processor);

    const made = await stripeConnectService.getPaymentLink(organizationId, noteId, ask.amountCents);
    if (!(await movePaymentLinkSlot(noteId, organizationId, held, made.paymentLinkId))) {
      // Another click named its link first. This one has never been shown.
      await turnOff(stripe, made.paymentLinkId, processor);
      continue;
    }
    // Asked again now the note names the link: an autopay debit may have
    // started, or a payment been recorded, while it was being made.
    const after = await storage.getNote(organizationId, noteId);
    try {
      if (after && (await notePaymentLinkAsk(after)).amountCents === ask.amountCents) {
        return { ...ask, url: made.url, paymentLinkId: made.paymentLinkId, reused: false };
      }
    } catch (err) {
      await turnOff(stripe, made.paymentLinkId, processor);
      await movePaymentLinkSlot(noteId, organizationId, made.paymentLinkId, null);
      throw err;
    }
  }
  throw new NotePaymentLinkRefused(409, "busy", "This note is being changed right now, so no link was made. Try again in a moment.");
}

async function linkOrNull(stripe: Client, id: string, processor: ConnectedProcessor): Promise<Stripe.PaymentLink | null> {
  try {
    return await stripe.paymentLinks.retrieve(id, undefined, customerMoneyReadOptions(processor, "connect.customer_money.payment_link.retrieve"));
  } catch (err) {
    // Made on a Stripe account the lender has since replaced.
    if (isResourceMissing(err)) return null;
    throw err;
  }
}

/**
 * Turn off the note's link because autopay is about to take the payment it asks
 * for. Unlike `withdrawNotePaymentLink` this throws when Stripe cannot be
 * asked: the debit then waits, because a link left on could be paid as well.
 */
export async function closeLinkForAutopay(input: {
  organizationId: number;
  noteId: number;
  mandateAccountId: string;
  paymentLinkId: string;
}): Promise<PaymentLinkClosed> {
  const { organizationId, noteId, paymentLinkId } = input;
  const accountId = (await defaultCustomerMoneyRoutingDeps.getConnectedAccountId(organizationId)) ?? input.mandateAccountId;
  const { getUncachableStripeClient } = await import("../../stripeClient");
  const stripe: Client = await getUncachableStripeClient();
  let ended: Session[] = [];
  try {
    ended = await turnOff(stripe, paymentLinkId, { accountId });
  } catch (err) {
    // Made on a Stripe account the lender has since replaced.
    if (!isResourceMissing(err)) throw err;
  }
  if (ended.some(stillClearing)) return "clearing";
  const note = await storage.getNote(organizationId, noteId);
  if (!note) throw new Error("Note not found");
  let closed: PaymentLinkClosed = "off";
  for (const s of ended) {
    try {
      await stopIfPaidAndUnrecorded(note, s, "payment_link");
    } catch (err) {
      if (!(err instanceof NotePaymentLinkRefused)) throw err;
      closed = "paid";
    }
    if (s.payment_status === "paid" && !(await recordedAlready(note, s))) {
      throw new Error(`a paid page on note ${noteId}'s payment link could not be recorded`);
    }
  }
  await movePaymentLinkSlot(noteId, organizationId, paymentLinkId, null);
  return closed;
}

/**
 * Turn off the note's link after a payment is recorded or its terms change.
 * Runs after the ledger is saved and never throws. When Stripe cannot be asked
 * the note keeps naming the link, so the next one made turns it off. False
 * means the link may still be on. `madeOn` names an account just disconnected.
 */
export async function withdrawNotePaymentLink(note: Pick<Note, "id" | "organizationId" | "paymentLinkId">, madeOn?: string): Promise<boolean> {
  const { id: noteId, organizationId, paymentLinkId: held } = note;
  if (!held) return true;
  try {
    if (defaultCustomerMoneyRoutingDeps.isSimulated()) return true;
    const accountId = madeOn ?? (await defaultCustomerMoneyRoutingDeps.getConnectedAccountId(organizationId));
    if (!accountId) return false;
    const { getUncachableStripeClient } = await import("../../stripeClient");
    try {
      await turnOff(await getUncachableStripeClient(), held, { accountId });
    } catch (err) {
      if (!isResourceMissing(err)) throw err;
    }
    await movePaymentLinkSlot(noteId, organizationId, held, null);
    return true;
  } catch (err) {
    logger.warn("[notePaymentLink] could not turn off a note's payment link", {
      metadata: { organizationId, noteId, error: err instanceof Error ? err.message : String(err) },
    });
    return false;
  }
}

const AT_ONCE = 10;

export interface PaymentLinksWithdrawn {
  /** Links Stripe would not turn off. */
  paymentLinksStillOn: number;
  /** False when Stripe could not list them, so there may be more than were counted. */
  paymentLinksChecked: boolean;
}

/**
 * Turn off every link this lender has out on an account they disconnected. A
 * borrower keeps the link we sent, so it would go on taking cards there.
 *
 * The links notes name go first, then any other on the account that was made
 * for this lender's notes: before 2026-12-30 a note did not name its link.
 */
export async function withdrawPaymentLinksOn(organizationId: number, accountId: string): Promise<PaymentLinksWithdrawn> {
  const out = await db
    .select({ id: notes.id, organizationId: notes.organizationId, paymentLinkId: notes.paymentLinkId })
    .from(notes)
    .where(and(eq(notes.organizationId, organizationId), isNotNull(notes.paymentLinkId)))
    .orderBy(notes.id);
  const stillOn = new Set<string>();
  await someAtOnce(out, async (note) => {
    if (note.paymentLinkId && !(await withdrawNotePaymentLink(note, accountId))) stillOn.add(note.paymentLinkId);
  });
  if (defaultCustomerMoneyRoutingDeps.isSimulated()) return { paymentLinksStillOn: stillOn.size, paymentLinksChecked: true };
  try {
    const { getUncachableStripeClient } = await import("../../stripeClient");
    const stripe: Client = await getUncachableStripeClient();
    const unnamed = (await liveLinks(stripe, { accountId })).filter(
      ({ id, metadata }) => !stillOn.has(id) && metadata?.noteId && metadata.organizationId === String(organizationId),
    );
    await someAtOnce(unnamed, async ({ id }) => {
      try {
        await turnOff(stripe, id, { accountId });
      } catch (err) {
        if (!isResourceMissing(err)) stillOn.add(id);
      }
    });
    return { paymentLinksStillOn: stillOn.size, paymentLinksChecked: true };
  } catch (err) {
    logger.warn("[notePaymentLink] could not list the payment links on a disconnected account", {
      metadata: { organizationId, error: err instanceof Error ? err.message : String(err) },
    });
    return { paymentLinksStillOn: stillOn.size, paymentLinksChecked: false };
  }
}

async function someAtOnce<T>(all: T[], each: (one: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < all.length; i += AT_ONCE) await Promise.all(all.slice(i, i + AT_ONCE).map(each));
}
