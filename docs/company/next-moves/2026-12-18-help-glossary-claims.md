## 2026-12-18 — Bar (g) batch F: the help centre and the glossary say only what the code does

**What landed in this PR**
- The truth-engine population (`scripts/audit-public-claims.ts`, IN_APP_COPY_FILES) now reads the help centre's source module (`client/src/data/help-content-data.ts`) and the glossary's (`client/src/lib/glossary.ts`). These were the two members of the 2026-12-08 claims-pass population marked "walked, but only spot-triaged".
- Reading them against the code found these false claims, and each is cured by narrowing or removal:
  - Texts were said to go "from shared phone numbers" and email "from AcreOS domain", under "Platform credentials". The inline card on /help said this, and the FAQ repeated it. The BYO send rails refuse both.
  - "Track open rates". Nothing records an open; the SES feed ignores Open events.
  - "Industry-standard encryption for data at rest". The Security page claims field-level encryption only.
  - "Customizable pipelines / stages". Both stage lists are fixed code.
  - A property status list containing "researching", which is not a property status.
  - "Contact support to add team members". Admins invite under Settings → Organization.
  - Pax updating "a calendar event". The calendar connector is `availability: "planned"`.
  - "Send reminders" (borrower reminders). AcreOS prepares them for approval.
  - Credits deducted "per message" for texts, and monthly credits implied for mail.
  - The public glossary's "RVO" (no such concept exists in AcreOS) and "Pulse" (described as a metric it is not), plus a wrong "Decision queue" definition.
- `tests/unit/helpCentreClaimsAreTrue.test.ts` pairs each forbidden meaning with the code fact that makes it false, and reads both:
  - It covers every string, template and JSX text node of the three surfaces plus both served JSON mirrors, with a per-member floor.
  - It reads sentence by sentence; a sentence that denies the thing is the cure, not the claim.
  - Main's copy fails 11 of its 21 tests. Mutations: 14 of 14 RED, and a comment-only mention stays GREEN.

**Found, not done here (candidates for the next batch)**
1. **The campaign UI shows "Opened" / "Open rate" tiles** (`client/src/components/campaigns-content.tsx` ~636, ~1030). They always read 0, because nothing writes `totalOpened`. That is a number presented as measured when it is not. Cure: hide the tiles until open tracking exists, or build open tracking.
2. **A stored SendGrid key is read by no send path.** The only use is a test send in `routes-integrations.ts`. Per the e-sign ruling's corollary ("never bank a credential for an integration it has not built"), check whether the connect flow should refuse it.
3. **The public /glossary publishes founder-side SaaS terms** (MRR, ARR, NRR, dunning, churn_risk) as land-investor vocabulary. They are not false, but they are off-audience. This is a copy decision for the desk.
4. **Knowledge-base articles (`/help/kb`) are database rows**, so this population cannot read them. They need the same pass once the KB has content.
