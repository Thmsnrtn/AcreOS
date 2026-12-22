## 2026-12-20 — SendGrid BYOK copy says domain authentication, not sending

**Lane:** cloud. This implements Tom's ruling 4 (7888612269, verify first and
then rewrite) and the desk's verdict and exact copy (7888651582). The premise
was true: no email adapter reads the org's SendGrid key, and every email goes
out through Amazon SES (`emailService.ts`).

**Changed.** The four client copy sites now carry the desk's copy word for word:
- `ByokSettings.tsx` description;
- `settings/byok.tsx`: the SendGrid help text and the Email group blurb;
- `integrations-settings.tsx` help text.

`routes-pax-insights.ts` `resolveSendingIdentities` no longer names "your
SendGrid sender". A SendGrid-only org gets no email identity on the needs-you
card, because nothing would send from SendGrid. An SES org still gets "your
Amazon SES sender".

**Proof.** `tests/unit/sendgridCopyIsDomainAuthOnly.test.ts` has 8 tests.
- It parses the literals with the TypeScript parser, so comments are never
  read, and pins the exact copy. Any SendGrid string on these surfaces that
  claims sending must also name Amazon SES.
- It checks that the claim pattern catches the replaced copy, and that Pax
  does not branch on the SendGrid key.
- 6 of its 8 tests fail on main. 4 product mutations, all red.

**Not done (flagged for the desk, not in scope).**
- `provider-readiness-banner.tsx` still lists the missing email channel as
  "Email (SendGrid)" and says "Add your SendGrid or Twilio API keys".
- `creditPool.ts:95` still maps `sendgrid` into the email_outbound BYOK
  bypass. That is dormant, and the file is held by #1524.
- The landing and onboarding copy name SendGrid among "your own accounts".
  Public claims stay HELD under G2-5.
