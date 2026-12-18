/**
 * The signer's consent sentence — the ONE string the signing ceremony shows a
 * signer and records on their signature.
 *
 * Founder ruling 2026-12-17C G2-1 (ToS §17): the signing tools are a tool,
 * not a guarantee. AcreOS does not warrant that a signed document is validly
 * executed, enforceable or recordable, so the ceremony's own consent sentence
 * says only what the signer does and intends — it promises nothing about the
 * document's legal effect.
 *
 * Both ends read this constant: the capture component renders it by default
 * (client/src/components/signature-capture.tsx), and both signature-writing
 * routes record it (server/routes-public-sign.ts, and the operator route's
 * fallback in server/routes-doc-system.ts). What a signer saw and what the
 * signature record says are therefore the same string by construction.
 * Signatures already on record keep the sentence they were given.
 */
export const SIGNER_CONSENT_TEXT =
  "I agree to sign this document electronically, and I intend this electronic signature to be my signature on it.";
