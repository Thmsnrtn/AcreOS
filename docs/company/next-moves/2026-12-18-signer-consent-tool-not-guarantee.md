## 2026-12-18 — Signer consent sentence: a tool, not a guarantee

Desk brief 7827757785 item 2 (G2-1 / Terms §17: signing tools are a tool, not a guarantee).

**What changed.** The sentence a signer agrees to before signing said the signature "is legally binding and has the same legal effect as a handwritten signature" in the signing pad default and in the consent text the public signing route recorded. The operator route's fallback said "is legally binding". The three sentence sites now read one shared constant, `SIGNER_CONSENT_TEXT` in `shared/esign/signerConsent.ts`. The constant states the signer's consent and intent only, with no warrant of legal effect. What the signer is shown and what the record stores are the same string by construction. A fourth site, the paragraph under the signing pad on the public signing page ("…is legally binding and has the same effect as a handwritten one"), was found by the desk audit (D1) and now says the signer intends the electronic signature to be their signature.

**Pin.** `tests/unit/esignIsAToolNotAGuarantee.test.ts` now checks:
- the constant matches no guarantee pattern;
- every `createSignature` caller (derived by AST; the set is exactly the two routes) records the constant;
- `storage/documentsRepo.ts` is the only `insert(signatures)`;
- the `SignatureCapture` default and every `consentText=` override are canonical;
- no string literal, template or JSX text anywhere in client, server or shared (more than 1,500 files) warrants a signature's legal effect: the handwritten-equivalence claim in any form ("same effect as a handwritten one" included), or a signature that "is/will be binding, enforceable or valid". The patterns are checked against every phrasing this repo has shipped, and against the two legitimate uses of "legally binding" (the Terms page calling itself an agreement, the autopilot hard-stop) so they cannot be widened into a blanket ban. The terms-history page is exempt as the record of the removal, and the test checks it still quotes the sentence;
- a fallback with a literal on its left (`"…" || SIGNER_CONSENT_TEXT`) is not canonical, since the literal always wins.

Falsified 12/12: each sentence site reverted, a JSX override, the constant regaining the claim, the removal record dropped, a second insert path, the sentence in a server message, the signing-page paragraph restored, a "your signature will be enforceable" variant, a literal on the left of the fallback, and the pattern list widened to ban "legally binding" outright (the benign-use check goes red).

**Not changed.** Signatures already on record keep the consent text they were signed under. The record is historical, and rewriting it would be fabrication.

**Next.** Desk audit, then land through the normal pipeline.
