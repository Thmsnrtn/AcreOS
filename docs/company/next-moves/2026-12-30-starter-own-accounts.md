## 2026-12-30 — Starter can connect its own email and texting

**What was wrong.** Texts and email to sellers, buyers and borrowers go out only on the customer's own accounts, and only Pro and Scale could connect one. A Starter customer paid for outreach it could not send. The connections page also showed Starter a Connect button for every service, and refused after the form was filled in. The landing page named SendGrid as an account to send from, but email goes out through Amazon SES.

**What changed.** The founder approved both on 2026-12-30.

- Every paid plan can connect its own Twilio, Amazon SES and SendGrid. SendGrid only supplies a domain's DNS records. Printed mail and property data accounts stay on Pro and above, and Free still connects none. The price of each plan is unchanged.
- The one rule in `shared/billing/byok-tiers.ts` decides it for the server, the page, the getting-started step and what Pax says.
- On the connections page, a service the plan can't connect says "On Pro and above" and links to the plans. A key kept from an earlier Pro plan can still be removed.
- Refusals name what the plan is missing.
- The landing page, its public-claims record, the settings card and the getting-started step name Amazon SES, not SendGrid.

**Proof.** A real-database test connects Amazon SES and Twilio on Starter through the real route, checks that email can then be sent, and checks that Lob and the data services are refused on Starter and everything on Free. A page test checks which services a Starter account is offered. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The founder's settings page stores a lowest plan per service (`/api/founder/studio/byok`), but nothing reads it when a key is connected.
