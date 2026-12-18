# 2026-12-18 — Signer consent sentence: a tool, not a guarantee

Desk brief 7827757785 item 2 (G2-1 / Terms §17: signing tools are a tool, not a guarantee).

**What changed.** The sentence a signer agrees to before signing said the signature "is legally binding and has the same legal effect as a handwritten signature" in the signing pad default and in the consent text the public signing route recorded. The operator route's fallback said "is legally binding". All three now read one shared constant, `SIGNER_CONSENT_TEXT` in `shared/esign/signerConsent.ts`. The constant states the signer's consent and intent only, with no warrant of legal effect. What the signer is shown and what the record stores are the same string by construction.

**Pin.** `tests/unit/esignIsAToolNotAGuarantee.test.ts` now checks:
- the constant matches no guarantee pattern;
- every `createSignature` caller (derived by AST; the set is exactly the two routes) records the constant;
- `storage/documentsRepo.ts` is the only `insert(signatures)`;
- the `SignatureCapture` default and every `consentText=` override are canonical;
- no string literal anywhere in client, server or shared (more than 1,500 files) says "same legal effect". The terms-history page is exempt as the record of the removal, and the test checks it still quotes the sentence.

Falsified 8/8: each site reverted, a JSX override, the constant regaining the claim, the removal record dropped, a second insert path, and the sentence in a server message.

**Not changed.** Signatures already on record keep the consent text they were signed under. The record is historical, and rewriting it would be fabrication.

**Next.** Desk audit, then land through the normal pipeline.
