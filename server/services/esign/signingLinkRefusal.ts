/**
 * May a signing link still be used? One answer for every route that shows a
 * document to its signer or records what the signer did.
 *
 * A link carries no state of its own (signingTokens.ts), so the document has to
 * say. Its expiry used to be the only thing asked, and a document filed as
 * cancelled without one could still be opened and signed. It is asked by what a
 * document must BE, not by the statuses that stop it: out for signature, or
 * already fully signed (the signer may read their copy, and signing again is
 * refused where that is checked). Anything else is not in front of a signer.
 */
import { clock } from "../../utils/clock";

const WITH_SIGNERS: readonly string[] = ["pending_signature", "partially_signed", "signed", "final"];

/** The sentence the signer reads, or null when the link may be used. */
export function signingLinkRefusal(doc: { status: string | null; expiresAt: Date | null; completedAt: Date | null }): string | null {
  const filedAfterSigning = doc.status === "archived" && doc.completedAt !== null;
  if (!WITH_SIGNERS.includes(doc.status ?? "") && !filedAfterSigning) return "The sender withdrew this document, so it can't be signed.";
  if (doc.expiresAt && new Date(doc.expiresAt) < clock.now()) return "This signing link has expired";
  return null;
}
