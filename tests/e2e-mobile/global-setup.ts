/**
 * Global setup for the mobile E2E suite.
 *
 * Runs once before the suite. Pushes the Drizzle schema to the (CI or local)
 * Postgres in DATABASE_URL and seeds TWO test identities so the test-auth
 * bypass (server/auth/testAuth.ts) resolves to real, onboarded accounts:
 *   - customer:  e2e_test_user    / e2e@acreos.test         (any cookie value)
 *   - founder:   e2e_founder_user / founder-e2e@acreos.test (cookie "e2e-founder")
 * The workflow points FOUNDER_EMAIL/FOUNDER_EMAILS at the founder email ONLY,
 * so the customer identity is genuinely a non-founder — pax-founder-gate's
 * leak assertions and founder-positive specs can both run in one job.
 * Idempotent — safe to re-run against an existing DB.
 *
 * Requires:
 *   DATABASE_URL    — points at a throwaway Postgres (CI service / local).
 *   E2E_TEST_AUTH=1 — so the app accepts the injected test user.
 */
import { execSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const TEST_CLERK_ID = process.env.E2E_TEST_USER_ID || "e2e_test_user";
const TEST_EMAIL = "e2e@acreos.test";
const FOUNDER_CLERK_ID = process.env.E2E_FOUNDER_USER_ID || "e2e_founder_user";
const FOUNDER_EMAIL = "founder-e2e@acreos.test";
const ABANDON_CLERK_ID = process.env.E2E_ABANDON_USER_ID || "e2e_abandon_user";
const ABANDON_EMAIL = "abandon-e2e@acreos.test";

/**
 * The AI-disclosure consent version the seeded users are recorded as having
 * accepted.
 *
 * `AiDisclosureDialog` is a blocking modal: until `users.ai_disclosed_at` is
 * set AND `ai_disclosure_version` matches the current constant, it covers the
 * app and INTERCEPTS POINTER EVENTS. Every nav tab was then unclickable, which
 * is what "primary nav is present and every tab navigates" was actually
 * failing on — not a nav defect at all. The render-only specs passed right
 * beside it, because a modal does not stop a page from rendering.
 *
 * READ FROM THE SOURCE, not hardcoded: the dialog re-prompts on a version
 * BUMP, so a literal "v2" here would silently re-break this suite the next
 * time the wording changes — the same shape of failure this fix exists to
 * remove. Missing constant throws rather than defaulting, because a wrong
 * version and no version fail identically at runtime.
 */
const AI_DISCLOSURE_VERSION = (() => {
  // ESM scope — no `__dirname`. Resolved from the repo root, which is this
  // process's cwd under both `npm run test:e2e:mobile` and the CI step.
  const file = path.resolve(
    process.cwd(),
    "client/src/components/onboarding/AiDisclosureDialog.tsx",
  );
  const match = readFileSync(file, "utf8").match(
    /export const AI_DISCLOSURE_VERSION\s*=\s*"([^"]+)"/,
  );
  if (!match) {
    throw new Error(
      "[e2e] AI_DISCLOSURE_VERSION not found in AiDisclosureDialog.tsx — the " +
        "seeded consent version cannot be guessed; update this reader.",
    );
  }
  return match[1];
})();

export default async function globalSetup() {
  if (!process.env.DATABASE_URL) {
    throw new Error("[e2e] DATABASE_URL is required for the mobile E2E suite");
  }

  // 1. Enable pgvector — the schema has a vector(1536) column, and
  // `drizzle-kit push` will fail with `type "vector" does not exist` unless
  // the extension is created first. The CI Postgres image ships pgvector;
  // this just enables it in the target database.
  {
    const ext = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await ext.connect();
    try {
      await ext.query("CREATE EXTENSION IF NOT EXISTS vector");
    } catch (err) {
      console.warn(
        "[e2e] could not create pgvector extension (continuing): " +
          (err as Error).message,
      );
    } finally {
      await ext.end();
    }
  }

  // 2. Push the full schema (creates every table).
  //
  // ── WHY THIS IS NOT `execSync(..., { stdio: "inherit" })` ────────────────
  // The line here used to be exactly that, under the comment "--force skips
  // prompts". It does not. `--force` suppresses drizzle-kit's ordinary
  // confirmations, but the DATA-LOSS confirmation still renders whenever a
  // statement could destroy rows — e.g. adding a unique constraint to a table
  // that already has any:
  //
  //   · You're about to add event_mesh_events_event_id_unique unique
  //     constraint to the table, which contains 53 items. … Do you want to
  //     truncate event_mesh_events table?
  //   Error: Interactive prompts require a TTY terminal …
  //
  // And then — measured 2026-09-05, this is the part that matters —
  // DRIZZLE-KIT EXITS 0. It prints a fatal error, applies NOTHING, and reports
  // success. `execSync` saw a clean exit, the seed ran, and 54 customer-journey
  // specs executed against a schema that had never been pushed. The suite was
  // not measuring the product; it was measuring whatever tables happened to be
  // in the database already.
  //
  // Three suites share this setup — mobile, desktop-feel and customer-journey —
  // so a false green here can certify all of them. It is latent in CI only
  // because the Postgres service container starts empty on every run; it fires
  // the moment the target database is reused or long-lived.
  //
  // So: read the OUTPUT, and then verify the PROPERTY. An exit code from a tool
  // that exits 0 on failure is not evidence that the schema exists.
  console.log("[e2e] pushing schema to test DB…");
  const push = spawnSync("npx", ["drizzle-kit", "push", "--force"], {
    encoding: "utf8",
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const pushOutput = `${push.stdout ?? ""}${push.stderr ?? ""}`;
  process.stdout.write(pushOutput);
  if (push.status !== 0) {
    throw new Error(`[e2e] drizzle-kit push exited ${push.status} — schema not applied`);
  }
  if (/Interactive prompts require a TTY/i.test(pushOutput)) {
    throw new Error(
      "[e2e] drizzle-kit push hit an interactive data-loss prompt and applied " +
        "NOTHING (it still exits 0). The target database is not empty and a " +
        "statement in this push would destroy rows. Point DATABASE_URL at a " +
        "fresh database — never at one carrying data you want.\n\n" +
        pushOutput.split("\n").filter((l) => l.startsWith("·")).join("\n"),
    );
  }

  // Independent of what the tool said: does the schema actually exist? This
  // catches every other way a push can silently do nothing, not just the
  // prompt above.
  {
    const verify = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await verify.connect();
    try {
      const { rows } = await verify.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM information_schema.tables WHERE table_schema = 'public'",
      );
      const tableCount = Number(rows[0]?.count ?? 0);
      // 735 tables on 2026-09-05. The floor is deliberately far below that —
      // it is here to catch "nothing was applied", not to track the schema.
      if (tableCount < 200) {
        throw new Error(
          `[e2e] schema push reported success but the database has only ${tableCount} ` +
            "public tables. Nothing meaningful was applied — refusing to seed and " +
            "run specs against a schema that does not exist.",
        );
      }
      console.log(`[e2e] schema verified: ${tableCount} public tables`);
    } finally {
      await verify.end();
    }
  }

  // 3. Seed an onboarded user + org + active membership.
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows: userRows } = await client.query(
      `INSERT INTO users
         (clerk_user_id, email, first_name, last_name, persona,
          ai_disclosed_at, ai_disclosure_version)
       VALUES ($1, $2, 'E2E', 'Tester', 'land_investor', now(), $3)
       ON CONFLICT (clerk_user_id) DO UPDATE SET
         email = EXCLUDED.email,
         ai_disclosed_at = EXCLUDED.ai_disclosed_at,
         ai_disclosure_version = EXCLUDED.ai_disclosure_version
       RETURNING id`,
      [TEST_CLERK_ID, TEST_EMAIL, AI_DISCLOSURE_VERSION],
    );
    const userId: string = userRows[0].id;

    const { rows: orgRows } = await client.query(
      `INSERT INTO organizations (name, slug, owner_id, onboarding_completed)
       VALUES ('E2E Test Org', 'e2e-test-org', $1, true)
       ON CONFLICT (slug) DO UPDATE SET owner_id = EXCLUDED.owner_id, onboarding_completed = true
       RETURNING id`,
      [userId],
    );
    const orgId: number = orgRows[0].id;

    await client.query(
      `INSERT INTO team_members (organization_id, user_id, role, is_active)
       SELECT $1, $2, 'owner', true
       WHERE NOT EXISTS (
         SELECT 1 FROM team_members WHERE organization_id = $1 AND user_id = $2
       )`,
      [orgId, userId],
    );

    // 4. Seed realistic, assertable data so pages render real content (not
    // just empty states). Distinctive values let the spec assert on them.
    // Idempotent: clear demo rows first. TRUNCATE … CASCADE (not per-org
    // DELETE) because journey specs create child rows with FKs onto leads
    // (conversations → messages, campaign_delivery_events, consent events…)
    // that block a plain DELETE on local reruns. This DB is a dedicated
    // throwaway E2E database — nothing in it is precious.
    await client.query(
      `TRUNCATE deals, notes, properties, leads, campaigns RESTART IDENTITY CASCADE`,
    );

    await client.query(
      `INSERT INTO leads (organization_id, first_name, last_name, status, score, state, city)
       VALUES
         ($1, 'Marina', 'Hollowell', 'new', 88, 'AZ', 'Buckeye'),
         ($1, 'Desmond', 'Trujillo', 'contacted', 72, 'TX', 'Marfa'),
         ($1, 'Priya', 'Vanterpool', 'negotiating', 64, 'CO', 'Alamosa')`,
      [orgId],
    );

    // 4b. Wedge-journey fixtures (tests/e2e-mobile/wedge-journey.spec.ts):
    //   - a lead with a phone + express TCPA consent from a WRITTEN source
    //     ('website', a web-form opt-in): a prospecting text needs prior
    //     express written consent (founder decision 2026-10-20 #1), so the
    //     campaign send-sms pre-filter drops anything less. The spec sets lead.timezone at
    //     runtime to a currently-daytime zone so quiet hours can't flake.
    //   - prepaid credits so the send's upfront credit debit succeeds.
    //   - org-level simulationMode so the "send" records a simulated action
    //     instead of touching Twilio (server/utils/simulationMode.ts).
    //   - a twilio integration row whose fromPhoneNumber lets the inbound
    //     webhook (/api/webhooks/twilio/sms) match this org.
    await client.query(
      `INSERT INTO leads (organization_id, first_name, last_name, status, score, state, city,
                          phone, tcpa_consent, consent_date, consent_source)
       VALUES ($1, 'Wedge', 'Seller', 'new', 91, 'AZ', 'Wickenburg',
               '+14805550142', true, now(), 'website')`,
      [orgId],
    );
    // 4b-ii. Email-reply fixture (tests/e2e-mobile/wedge-email-reply.spec.ts):
    //   a lead with a real email address so the synthetic inbound reply can
    //   honestly come "from the seeded lead's email". The inbound handler
    //   routes on the reply-to address (inbox+{leadId}-{hash}@…), which the
    //   spec derives with the same HMAC recipe the server uses
    //   (server/services/inboundEmailService.ts: INBOUND_EMAIL_HMAC_SECRET
    //   || SESSION_SECRET). Distinct from the Wedge Seller so the two
    //   journey specs never fight over one lead's status.
    await client.query(
      `INSERT INTO leads (organization_id, first_name, last_name, status, score, state, city, email)
       VALUES ($1, 'Emmy', 'Replywell', 'contacted', 77, 'NM', 'Taos',
               'emmy.replywell@seller-e2e.test')`,
      [orgId],
    );
    // The wedge journey models a PAYING customer. Since PR #112 the campaign
    // cap is genuinely enforced (free tier = 0 campaigns — intended product
    // behavior), so the default free-tier org can no longer create the
    // journey's campaign. 'pro' (unlimited campaigns) also keeps the 5
    // device projects + retries, which all share this one org, under any cap.
    await client.query(
      `UPDATE organizations
       SET credit_balance = '100000',
           subscription_tier = 'pro',
           subscription_status = 'active',
           settings = COALESCE(settings, '{}'::jsonb) || '{"simulationMode": true}'::jsonb
       WHERE id = $1`,
      [orgId],
    );
    await client.query(
      `DELETE FROM organization_integrations WHERE organization_id = $1 AND provider = 'twilio'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO organization_integrations (organization_id, provider, is_enabled, credentials)
       VALUES ($1, 'twilio', true,
               '{"fromPhoneNumber": "+15005550006", "accountSid": "ACe2e00000000000000000000000000000"}'::jsonb)`,
      [orgId],
    );
    // P9-2d: inbound owner resolution no longer reads the legacy
    // integrations row (the byok vault is the single twilio credential
    // authority). This fixture number is platform-signed (the wedge
    // journey signs with the platform TWILIO_AUTH_TOKEN), so its owner
    // binding is seeded the way a platform-rented number is bound in
    // production: a provisioned_phone_numbers row (owner leg (c)).
    await client.query(
      `DELETE FROM provisioned_phone_numbers WHERE organization_id = $1 AND phone_number = '+15005550006'`,
      [orgId],
    );
    await client.query(
      `INSERT INTO provisioned_phone_numbers (organization_id, phone_number, twilio_sid, friendly_name, status)
       VALUES ($1, '+15005550006', 'PNe2e00000000000000000000000000000', 'E2E wedge number', 'active')`,
      [orgId],
    );

    const { rows: propRows } = await client.query(
      `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, city, address)
       VALUES
         ($1, 'E2E-APN-7781', 'Maricopa', 'AZ', '40', 'owned', 'Buckeye', '0 W Vista Rd'),
         ($1, 'E2E-APN-3322', 'Presidio', 'TX', '160', 'prospect', 'Marfa', 'TBD Ranch Rd')
       RETURNING id`,
      [orgId],
    );
    const propertyId: number = propRows[0].id;

    await client.query(
      `INSERT INTO deals (organization_id, property_id, type, status, offer_amount)
       VALUES ($1, $2, 'acquisition', 'negotiating', '32000')`,
      [orgId, propertyId],
    );

    // `atr_exemption_code` is REQUIRED for an active note, by the DB-level
    // CHECK `notes_atr_origination_gate` (migration 0099): status='active' is
    // impossible without either a completed §1026.43 ability-to-repay
    // determination or a statutory exemption. This seed predated that gate and
    // named neither, so the INSERT threw — and because it throws inside
    // globalSetup, EVERY mobile E2E and the customer-surface monitor died
    // before a single test ran. Both workflows have been red on main for that
    // reason alone.
    //
    // `raw_land` is the honest code here, not a convenience: the collateral is
    // the 40-acre Buckeye parcel seeded above, address "0 W Vista Rd" — vacant,
    // non-dwelling, so §1026.43 does not attach. Picking a different code to
    // satisfy a constraint would make the fixture assert something untrue about
    // the loan it stands for.
    await client.query(
      `INSERT INTO notes
         (organization_id, property_id, original_principal, current_balance,
          interest_rate, term_months, monthly_payment, start_date, first_payment_date, status,
          atr_exemption_code)
       VALUES
         ($1, $2, '40000', '38200', '9.5', 120, '517.42', now(), now() + interval '1 month', 'active',
          'raw_land')`,
      [orgId, propertyId],
    );

    // 5. Seed the founder identity — own user + org + membership. Selected
    // by the "e2e-founder" __session cookie (see server/auth/testAuth.ts);
    // its email is the workflow's FOUNDER_EMAIL/FOUNDER_EMAILS value, so
    // founder-positive specs see Tom's surfaces while the customer user
    // above stays a genuine non-founder.
    const { rows: founderRows } = await client.query(
      `INSERT INTO users
         (clerk_user_id, email, first_name, last_name, persona,
          ai_disclosed_at, ai_disclosure_version)
       VALUES ($1, $2, 'E2E', 'Founder', 'land_investor', now(), $3)
       ON CONFLICT (clerk_user_id) DO UPDATE SET
         email = EXCLUDED.email,
         ai_disclosed_at = EXCLUDED.ai_disclosed_at,
         ai_disclosure_version = EXCLUDED.ai_disclosure_version
       RETURNING id`,
      [FOUNDER_CLERK_ID, FOUNDER_EMAIL, AI_DISCLOSURE_VERSION],
    );
    const founderUserId: string = founderRows[0].id;

    const { rows: founderOrgRows } = await client.query(
      `INSERT INTO organizations (name, slug, owner_id, onboarding_completed)
       VALUES ('E2E Founder Org', 'e2e-founder-org', $1, true)
       ON CONFLICT (slug) DO UPDATE SET owner_id = EXCLUDED.owner_id, onboarding_completed = true
       RETURNING id`,
      [founderUserId],
    );
    const founderOrgId: number = founderOrgRows[0].id;

    await client.query(
      `INSERT INTO team_members (organization_id, user_id, role, is_active)
       SELECT $1, $2, 'owner', true
       WHERE NOT EXISTS (
         SELECT 1 FROM team_members WHERE organization_id = $1 AND user_id = $2
       )`,
      [founderOrgId, founderUserId],
    );

    // 6. Seed the CJ3 abandonment identity — own user + org + membership,
    // with the org deliberately NOT onboarded. CJ3
    // (tests/e2e-customer-journey/onboarding-abandonment.spec.ts) drives
    // the bail-and-resume contract through the onboarding wizard; the
    // customer + founder orgs above are seeded onboarding_completed=true
    // for the fast-path specs, so on those identities CJ3 could only
    // observe the completed state and skip by design. Selected by the
    // "e2e-customer-journey-abandon" __session cookie (see
    // server/auth/testAuth.ts). The AI-disclosure consent is stamped for
    // the same reason as the identities above: the blocking disclosure
    // modal must not cover the wizard this spec exists to walk.
    // SCOPE NOTE (CJ3-ND2, traced 2026-12-03): this stamp only reaches
    // suites whose app runs against THIS database (the local/CI-DB
    // suites). The customer-journey audit runs against a DEPLOYED
    // target, where the abandon user is auto-provisioned by hydrateUser
    // from the synthetic profile — an insert that sets neither
    // ai_disclosed_at nor ai_disclosure_version — so on staging the
    // modal DID cover the wizard (run 47149884146). CJ3 therefore also
    // answers the dialog in-flow via its own "Got it" control, which
    // records the consent on the target's row through the product's
    // accept route. This stamp stays: it is what keeps the CI-DB
    // suites covered, and its version is read from the source above,
    // never hardcoded. The
    // upsert RESETS onboarding_completed to false on every setup run —
    // a CJ3 run advances this org's onboarding (that advance-and-resume
    // is the contract under test), so each suite run must start from a
    // not-yet-onboarded org again.
    const { rows: abandonRows } = await client.query(
      `INSERT INTO users
         (clerk_user_id, email, first_name, last_name, persona,
          ai_disclosed_at, ai_disclosure_version)
       VALUES ($1, $2, 'E2E', 'Abandonment', 'land_investor', now(), $3)
       ON CONFLICT (clerk_user_id) DO UPDATE SET
         email = EXCLUDED.email,
         ai_disclosed_at = EXCLUDED.ai_disclosed_at,
         ai_disclosure_version = EXCLUDED.ai_disclosure_version
       RETURNING id`,
      [ABANDON_CLERK_ID, ABANDON_EMAIL, AI_DISCLOSURE_VERSION],
    );
    const abandonUserId: string = abandonRows[0].id;

    const { rows: abandonOrgRows } = await client.query(
      `INSERT INTO organizations (name, slug, owner_id, onboarding_completed)
       VALUES ('E2E Abandonment Org', 'e2e-abandonment-org', $1, false)
       ON CONFLICT (slug) DO UPDATE SET owner_id = EXCLUDED.owner_id, onboarding_completed = false
       RETURNING id`,
      [abandonUserId],
    );
    const abandonOrgId: number = abandonOrgRows[0].id;

    await client.query(
      `INSERT INTO team_members (organization_id, user_id, role, is_active)
       SELECT $1, $2, 'owner', true
       WHERE NOT EXISTS (
         SELECT 1 FROM team_members WHERE organization_id = $1 AND user_id = $2
       )`,
      [abandonOrgId, abandonUserId],
    );

    console.log(
      `[e2e] seeded customer user=${userId} org=${orgId} + demo data; founder user=${founderUserId} org=${founderOrgId}; abandon user=${abandonUserId} org=${abandonOrgId} (not onboarded, CJ3)`,
    );
  } finally {
    await client.end();
  }
}
