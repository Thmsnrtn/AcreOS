/**
 * What the founder reads about one request in the refund queue (the "Refund
 * requests" section of the Decisions page), and the buttons that go with it.
 * Both are derived from what is recorded, so the screen never offers a button
 * that cannot work. Pure. The rules live in executeRefund.ts and refundQueue.ts.
 */
import type { RefundRequest } from "@shared/schema";
import { correctionOf } from "./correctionKind";
import { AUTOMATIC_CORRECTION_LIMIT_CENTS, GUARANTEE_REFUND_VELOCITY, GUARANTEE_WINDOW_DAYS, REFUND_MAX_AUTO_ATTEMPTS } from "./refundConfig";

/** A request of the same organization that has gone out, or may have. */
export type OtherRefund = Pick<RefundRequest, "id" | "status" | "amountCents" | "stripeChargeId" | "eligibility">;

/** One button. The first press shows `ask`; `yes` sends it. */
export interface RefundChoice {
  /** The route after /api/founder/refund-requests/:id/. */
  post: "approve" | "deny" | "resolve-uncertain";
  /** What Stripe shows (resolve-uncertain). */
  outcome?: "refunded" | "not_refunded";
  label: string;
  /** What pressing yes does. */
  ask: string;
  yes: string;
  /** Said once it is done. */
  done: string;
  /** The label of the reason to type first (deny). */
  reason?: string;
}

export interface RefundWords {
  /** Why it is owed, or that it was asked for. */
  why: string;
  /** The customer's own words, when they asked. */
  said: string | null;
  /** Why it is with the founder, and what to do about it. */
  waiting: string;
  /** The last error, when it still says something. */
  error: string | null;
  choices: RefundChoice[];
}

/** Why a decision could not be taken: where the request stands instead. */
export function notWaiting(status: string): string {
  switch (status) {
    case "processed":
      return "This one was already refunded.";
    case "denied":
      return "This one was already closed.";
    case "processing":
      return "This one is being sent right now.";
    case "uncertain":
      return "We don't know yet whether this one went out. Check it in Stripe first.";
    case "pending":
      return "This one is waiting for you to approve or deny it.";
    case "no_charge":
      return "We have no record of which payment this one is about.";
    default:
      return "This one could not be found.";
  }
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

interface Recorded {
  failed?: string[];
  firstCharge?: unknown;
  execution?: { releasedAt?: string; lastAttemptAt?: string; resolution?: { at?: string } };
}

export function refundWords(row: RefundRequest, organizationName: string, others: OtherRefund[]): RefundWords {
  const facts = (row.eligibility ?? {}) as Recorded;
  const correction = correctionOf(row);
  const words: RefundWords = {
    why:
      correction?.kind === "plan_overlap"
        ? "They had two plans running at the same time. We owe them what the older plan charged for the time the two overlapped."
        : correction
          ? "Their plan had ended and been refunded, and then their card was charged again. We owe them that money back."
          : facts.firstCharge
            ? "They asked for their first payment back."
            : "They asked for a refund.",
    said: correction ? null : row.reason,
    waiting: "",
    error: null,
    choices: [],
  };
  const amount = usd(row.amountCents);

  if (row.status !== "pending") {
    const what =
      row.status !== "uncertain"
        ? "We started sending it and never finished, so the money may or may not have gone back."
        : row.stripeRefundId
          ? `Stripe told us refund ${row.stripeRefundId} went out, but we couldn't save that here.`
          : "We asked Stripe to send it and never got a clear answer, so the money may or may not have gone back.";
    const ifSent = correction ? "we mark it as refunded and email them. Their plan doesn't change." : "we mark it as refunded, end any paid plan they have, and email them.";
    words.error = row.lastError;
    words.waiting =
      `${what} We won't send it again on our own. Find this charge in Stripe, then tell us what it shows. ` +
      `If it was refunded, ${ifSent} If it wasn't, it comes back here for your decision, and nothing is sent unless you approve it.`;
    words.choices = [
      { post: "resolve-uncertain", outcome: "refunded", label: "Stripe shows it was refunded", ask: `Save that Stripe shows ${amount} went back to ${organizationName}?`, yes: "Yes, it was refunded", done: "Saved as refunded" },
      { post: "resolve-uncertain", outcome: "not_refunded", label: "Stripe shows it wasn't", ask: `Save that Stripe shows no refund of ${amount} to ${organizationName}?`, yes: "Yes, it wasn't refunded", done: "Saved. It needs your decision again." },
    ];
    return words;
  }

  const deny = (label: string, nothing: string): RefundChoice => ({
    post: "deny",
    label,
    ask: correction
      ? `${nothing} Nobody is emailed, because they didn't ask for this refund. Your reason is kept with the request.`
      : `${nothing} We email the customer your reason exactly as you write it.`,
    yes: correction ? "Yes, with this reason" : `${label} and email them`,
    done: "Request closed",
    reason: correction ? "Reason" : "Reason (the customer reads this)",
  });
  const byHand = "If money is still owed, refund it on this charge in Stripe, then close this request.";
  const sameCharge = others.filter((o) => o.id !== row.id && o.stripeChargeId === row.stripeChargeId);
  const sent = sameCharge.find((o) => o.status === "processed");

  // The executor refuses each of these, also when the founder approves it.
  const cannotSend = !row.stripeChargeId
    ? "We have no record of which payment this is about, so approving can't send it. If money is still owed, refund it in Stripe, then close this request."
    : sent
      ? `Request #${sent.id} already refunded ${usd(sent.amountCents)} of this charge, and we can send only one refund per charge. Approving can't send this. ${byHand}`
      : row.brake === "B2"
        ? `They disputed this payment with their bank, and a refund on top of that could pay them twice. Approving can't send this. Wait until the dispute is over. ${byHand}`
        : row.brake === "B3"
          ? `Some or all of this charge was already refunded in Stripe. Approving can't send this. ${byHand}`
          : null;
  if (cannotSend) {
    words.waiting = cannotSend;
    words.choices = [deny("Close request", "Closing it sends no money.")];
    return words;
  }

  const denyIt = deny("Deny", "No money goes back.");
  const open = sameCharge.find((o) => o.status !== "processed");
  if (open) {
    words.waiting = `Request #${open.id} for the same charge isn't settled yet. Settle that one first, then decide this one.`;
    words.choices = [denyIt];
    return words;
  }

  const hadGuarantee = others.some((o) => o.id !== row.id && o.status === "processed" && !correctionOf(o));
  words.waiting = whyHeld(row, facts, hadGuarantee);
  // An error from before Stripe was checked says nothing about where it stands now.
  const { lastAttemptAt, resolution } = facts.execution ?? {};
  const outdated = resolution?.at !== undefined && (!lastAttemptAt || lastAttemptAt < resolution.at);
  if (row.attempts > 0 && row.lastError && !outdated) {
    words.error = row.lastError;
    if (row.brake) words.waiting += " The last try to send it failed before any money moved.";
  }
  words.choices = [
    {
      post: "approve",
      label: "Approve",
      ask:
        `Send ${amount} back to ${organizationName}? ` +
        (correction
          ? "Stripe returns it the way they paid, and we email them. Their plan doesn't change."
          : "Stripe returns it the way they paid, any paid plan they have ends, and we email them."),
      yes: `Yes, send ${amount}`,
      done: `${amount} sent back`,
    },
    denyIt,
  ];
  return words;
}

function whyHeld(row: RefundRequest, facts: Recorded, hadGuarantee: boolean): string {
  const failed = facts.failed ?? [];
  const tooLate = failed.includes("E3") ? `They asked more than ${GUARANTEE_WINDOW_DAYS} days after the payment, so our guarantee doesn't cover it.` : "";
  switch (row.brake ?? "") {
    case "":
      if (!row.autoApproved || row.attempts === 0) return "It hasn't been sent, and no money has moved.";
      return row.attempts >= REFUND_MAX_AUTO_ATTEMPTS
        ? `Sending it failed ${row.attempts} times, so we stopped trying. No money has moved.`
        : "Sending it failed before any money moved. We'll try again on our own, so you can leave this one.";
    case "B1":
      return `${hadGuarantee ? "They already had one refund under our guarantee, and it covers only one." : "Another refund for this charge was in the way. It isn't any more."} ${tooLate}`.trim();
    case "B5":
      // Put back under B5 while sending: Stripe did not show the charge as paid.
      if (failed.includes("E4") || facts.execution?.releasedAt)
        return "Stripe didn't show this payment as completed when we last looked, so there may be nothing to refund. Approving looks again first.";
      return tooLate || "Our guarantee doesn't clearly cover it.";
    case "B6":
      return "Stripe was checked and showed this had not gone out, so it needs your decision again.";
    case "B7":
      return `Automatic refunds paused because too many went out at once. The limit is ${GUARANTEE_REFUND_VELOCITY.maxCount} refunds or ${usd(GUARANTEE_REFUND_VELOCITY.maxCents)} in ${GUARANTEE_REFUND_VELOCITY.windowHours} hours.`;
    case "B8":
      return `It's over ${usd(AUTOMATIC_CORRECTION_LIMIT_CENTS)}, and refunds that size wait for your yes.`;
    default:
      return "It needs a person to decide.";
  }
}
