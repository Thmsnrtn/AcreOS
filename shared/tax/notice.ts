/**
 * Whether a statutory redemption notice may be drafted (and sent) for one
 * certificate — the Tax transplant onto the Settlement & Documents Rail
 * (P3-2 / T-P1). Pure.
 *
 * A statutory notice is the compulsory end of the Tax vertical: it tells the
 * owner of record, in the county's own required terms, that their property
 * will be lost unless they redeem by a stated deadline. Every fact on it
 * must rest on a record, so the gate is fail-closed — the same discipline
 * the redemption clock already keeps (no encoded rule → no computed
 * deadline, ever):
 *
 *   - The certificate must still be redeemable (`active`). A redeemed,
 *     cancelled or deed-held position has no redemption left to notice.
 *   - The county procedure object must RECORD its notice requirements,
 *     with a source. Eighty Chains never authors statutory notice language: with
 *     nothing recorded it refuses rather than improvising the text a
 *     statute requires.
 *   - The recorded requirements must not be STALE (source older than 12
 *     months — the procedure object's own stale-law rule). Bidding locks
 *     on stale law; sending a legal notice on stale law locks too.
 *   - The redemption amount must be DETERMINABLE: supplied by the operator
 *     from the county's records WITH its source (the operator-entered
 *     pattern the deadline itself uses), or computed from the encoded state
 *     rule. The county's own figure wins when both exist: the owner pays the
 *     county. AcreOS's figure covers the certificate and its interest only,
 *     so it says which later taxes it leaves out. With neither, the notice
 *     refuses — a notice stating a guessed amount is worse than no notice.
 *   - A mailed notice needs the owner of record's complete mailing
 *     address on the certificate. A download (the operator mails it
 *     themselves) does not.
 */

import { isStale, type ProcedureField, type ProcedureFields } from "./procedure";

export type TaxNoticeLane = "download" | "mail" | "certified_mail";

export type TaxNoticeRefusalCode =
  | "not_redeemable"
  | "notice_requirements_not_recorded"
  | "notice_requirements_stale"
  | "amount_not_determinable"
  | "recipient_incomplete";

export interface TaxNoticeAmount {
  cents: number;
  basis: "computed_preliminary" | "operator_supplied";
  /** What the amount rests on, in words (rule citation or the operator's source). */
  basisText: string;
}

/** The owner's mailing address as a certificate stores it: every part may be missing. */
export interface OwnerMailingAddress {
  line1?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
}

/**
 * What a mailed notice still needs from the address, in words; empty when it is
 * complete. The ONE rule: the notice gate below, the certificate create and
 * update schemas, the import's note and the address form all read it.
 */
export function missingOwnerAddressParts(a: OwnerMailingAddress | null | undefined): string[] {
  return ([["line1", "street address"], ["city", "city"], ["state", "state"], ["zip", "ZIP code"]] as const)
    .filter(([key]) => !a?.[key]?.trim())
    .map(([, label]) => label);
}

export type TaxNoticeReadiness =
  | {
      ready: true;
      noticeRequirements: ProcedureField<"noticeRequirements">;
      amount: TaxNoticeAmount;
      recipient: { name: string; address: { line1: string; line2?: string; city: string; state: string; zip: string } } | null;
    }
  | { ready: false; code: TaxNoticeRefusalCode; message: string };

export interface TaxNoticeGateInput {
  status: string;
  /** The county's CURRENT recorded procedure fields (null = no procedure recorded). */
  procedureFields: ProcedureFields | null;
  today: string;
  /** The encoded-rule computation: cents when it computed, refusal text when it did not. */
  computedAmount: { cents: number; citation: string | null } | { refusalReason: string };
  /** Later taxes the holder recorded paying on this certificate, corrections netted out. */
  subsequentTaxesCents: number;
  /** The operator's county-sourced amount, when they supplied one (both or neither), and its date if they know it. */
  operatorAmount: { cents: number; source: string; asOf: string | null } | null;
  ownerName: string | null;
  ownerAddress: OwnerMailingAddress | null;
  lane: TaxNoticeLane;
}

const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function assessTaxNoticeReadiness(i: TaxNoticeGateInput): TaxNoticeReadiness {
  if (i.status !== "active") {
    return {
      ready: false,
      code: "not_redeemable",
      message: `A redemption notice can only be sent while the certificate is still redeemable — this certificate's status is "${i.status}".`,
    };
  }
  const noticeRequirements = i.procedureFields?.noticeRequirements;
  if (!noticeRequirements) {
    return {
      ready: false,
      code: "notice_requirements_not_recorded",
      message:
        "No notice requirements are recorded for this county. Record what the county requires a redemption notice to say — with its source — on the county procedure card first; Eighty Chains will not improvise statutory notice language.",
    };
  }
  if (isStale(noticeRequirements.asOf, i.today)) {
    return {
      ready: false,
      code: "notice_requirements_stale",
      message: `The recorded notice requirements rest on a source as of ${noticeRequirements.asOf}, more than 12 months ago. Re-verify them with the county before a notice goes out on them.`,
    };
  }
  let amount: TaxNoticeAmount;
  if (i.operatorAmount) {
    amount = {
      cents: i.operatorAmount.cents,
      basis: "operator_supplied",
      basisText: `the county's figure${i.operatorAmount.asOf ? ` as of ${i.operatorAmount.asOf}` : ""}, supplied by the operator from the county's records — source: ${i.operatorAmount.source}`,
    };
  } else if ("cents" in i.computedAmount) {
    // Whether later taxes are repaid on redemption, and with what interest, is
    // the county's rule (shared/tax/ledger.ts), so they are named, not added.
    const leavesOut = i.subsequentTaxesCents > 0
      ? `; it does not include ${usd(i.subsequentTaxesCents)} of later taxes the certificate holder recorded paying on this property`
      : "";
    amount = {
      cents: i.computedAmount.cents,
      basis: "computed_preliminary",
      basisText: `computed by Eighty Chains from its encoded state rule${i.computedAmount.citation ? ` (${i.computedAmount.citation})` : ""} — preliminary, not attorney-reviewed; confirm with the county${leavesOut}`,
    };
  } else {
    return {
      ready: false,
      code: "amount_not_determinable",
      message: `${i.computedAmount.refusalReason} Supply the redemption amount from the county's records, with its source, or do not send the notice.`,
    };
  }
  let recipient: Extract<TaxNoticeReadiness, { ready: true }>["recipient"] = null;
  if (i.lane !== "download") {
    const a = i.ownerAddress;
    const complete = !!i.ownerName?.trim() && missingOwnerAddressParts(a).length === 0;
    if (!complete) {
      return {
        ready: false,
        code: "recipient_incomplete",
        message:
          "The owner of record's name and complete mailing address are not on the certificate, so the notice cannot be mailed. Complete them first, or download the notice and mail it yourself.",
      };
    }
    recipient = {
      name: i.ownerName!.trim(),
      address: { line1: a!.line1!.trim(), city: a!.city!.trim(), state: a!.state!.trim(), zip: a!.zip!.trim() },
    };
  }
  return { ready: true, noticeRequirements, amount, recipient };
}
