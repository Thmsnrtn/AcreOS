## 2026-12-18 — the shared credential redactor catches five more shapes

**Why.** The #1481 (S5) audit ran first-hand: it verified the S5 redaction and found five secret shapes surviving into the founder Decisions inbox. The gap is not in S5 itself. It sits in `server/utils/redactCredentials.ts`, the single owner every audit-row and embedding sanitizer delegates to. Its six callers are krieger, the three solene modules, pax continuousAudit and voyage, and from #1481 on the S5 signal intake too. The fix therefore goes in the owner, not in S5.

**What changed.** Five patterns are added to `CREDENTIAL_PATTERNS`:
1. hyphen-prefixed model-vendor keys (`sk-proj-…`, `sk-ant-…`, `sk-or-v1-…`), which the Stripe rule never matched because it requires `sk_`;
2. SendGrid keys (`SG.<id>.<secret>`);
3. HTTP Basic credentials, with a lookahead requiring a digit, `+`, `/` or `=` so "Basic information" survives;
4. generic secret-named key/values (`password=`, `"api_key":`, `token:` …), where only the value is replaced so the row still names the field;
5. bare hex tokens of 32+ characters (Twilio-style). A 40-char git SHA is redacted too, by design, since over-redaction is noise and a leak is the defect.

**Proof.**
- `credentialRedactionSingleOwner.test.ts` gains seven secret fixtures and three prose fixtures: 27/27.
- Each new pattern was neutralised in turn, and the matching fixture goes red (5/5).
- Removing the Basic lookahead turns "leaves ordinary text alone" red.
- Caller suites pass: 110/110 in the related unit files and 959/959 across the solene, krieger, pax and voyage suites.

**Not done.** `redactPII` in `server/utils/logger.ts` (emails, phones, SSN) is a separate owner and was not part of the finding. URL-embedded credentials already have `urlSecretsAreRedacted.test.ts`.
