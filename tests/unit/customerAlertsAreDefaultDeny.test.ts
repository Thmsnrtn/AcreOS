/**
 * Every `system_alerts` type the server can write is either on the customer
 * list (shared/alerts/customerAlertTypes.ts) or on the founder-only register
 * below. A new type in neither fails here.
 *
 * `system_alerts` holds the customer's portfolio alerts AND AcreOS's own alerts
 * about that customer (churn score, unit cost, refund request, NPS), many of
 * them stamped with the customer's organization. Production is default-deny:
 * an unlisted type is never served to a customer. The register exists so that
 * the author of a new alert decides which audience it has.
 *
 * The writers are DERIVED from the code with the TypeScript parser: every
 * `.insert(systemAlerts)`, plus every call of the functions that forward a
 * caller's type into one. A write whose type cannot be read is a failure, not a
 * skip. The behaviour itself is in customerAlertsAreDefaultDeny.realdb.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import { listServerSources, parseSource, rel, unwrap, enclosingFunctionName } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { CUSTOMER_ALERT_TYPES, CUSTOMER_ALERT_TYPE_PATTERN, SUPPORT_CHAT_WARNING_TITLE_PREFIX } from "../../shared/alerts/customerAlertTypes";

// Reads every server source through a helper, so it declares the sweep budget.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** The rule server/services/customerAlerts.ts puts in SQL, from the same two constants. */
const isCustomerAlertType = (type: string): boolean =>
  (CUSTOMER_ALERT_TYPES as readonly string[]).includes(type) || new RegExp(CUSTOMER_ALERT_TYPE_PATTERN).test(type);

/** Written for AcreOS's founder or its own operation. Never served to a customer. */
const FOUNDER_ONLY_TYPES = [
  // About the customer, for the founder
  "churn_risk", "customer_unprofitable", "customer_cost_to_serve_high", "customer_concentration",
  "ai_byok_threshold_crossed", "revenue_at_risk", "new_subscriber", "charge_dispute", "fair_lending_divergent",
  "support_escalation", "support_ticket_created", "nps_detractor",
  "refund_request", "refund_velocity_brake", "refund_stuck", "refund_uncertain", "refund_followup_incomplete",
  "refund_deny_notice_failed", "refund_credits_settlement",
  // The lender gets their own notice for these two (notifyLender in each file)
  "borrower_charge_dispute", "stripe_connect_onboarding_stall",
  // A payment for an organization that was erased (#1621): there is no customer left to tell
  "erased_org_charged",
  // Double and late charges, and refunded credits that were already used: put right for the customer, told to the founder
  "second_subscription", "ended_plan_still_billing", "refund_correction_made", "refunded_credits_already_used",
  // A bill paid after its plan had ended: refund it or start the plan again is the founder's decision
  "paid_after_plan_ended",
  // Platform operation
  "system_error", "api_error", "service_degraded", "data_source_down", "health_check_failure", "invariant_breach",
  "cost_optimizer_margin", "agent_anomaly", "breach_notification", "dsar_breach",
  "financial_anomaly", "metric_anomaly", "feature_request", "compliance_flag", "quality_issue", "compliance_risk",
  "health.*",
  // Through the alert spine
  "job_dark", "backupRestoreVerify", "dbBackup", "vendor_outage_founder", "synthetic_check_failing",
  "audit_chain_broken", "audit_chain_verify_error", "transparency_draft_staleness", "ledger_dead_letter_accumulation",
  "public_parcel_reports", "ensemble_cap", "county_market_rollup", "reconciliation_divergent",
  "vendorCredentialExpiry", "lcs_calibrator", "credit_pool_refund_failed", "autoTopUp", "email_byo_identity",
  "connect_endpoint_assertion", "clerk_domain_probe", "ai_calibration_failing", "autopilot_funnel_health",
  "ai_provider_credit", "running_costs_over_income", "checkout_unavailable",
] as const;

/**
 * Functions that carry a caller's type into `system_alerts`, and where the type
 * is in the call. An insert or a call that passes on its own parameter is legal
 * only inside one of these; the callers are then read instead.
 */
const FORWARDERS: Record<string, { arg: number; keys: string[] | null; onlyIn?: string }> = {
  createSystemAlert: { arg: 0, keys: ["type"] },
  defaultCreateSystemAlert: { arg: 0, keys: ["type"] },
  raiseAlert: { arg: 0, keys: ["alertType", "source"] },
  raiseRefundPipelineAlert: { arg: 0, keys: ["type"] },
  createAlertIfNotExists: { arg: 1, keys: null, onlyIn: "server/services/proactiveMonitor.ts" },
  createGlobalAlert: { arg: 0, keys: null, onlyIn: "server/services/proactiveMonitor.ts" },
  // The four portfolio conditions are raised into a map, then inserted.
  raise: { arg: 0, keys: ["type"], onlyIn: "server/services/portfolioHealth.ts" },
};
/** Seams named `raise` that hand their input to raiseAlert. */
const RAISE_SEAMS = new Set(["server/services/connectEndpointAssertion.ts", "server/services/clerkDomainProbe.ts"]);
/** The rule engine: rules return `{ alertType }`, createAlert inserts it. Its types are every `alertType` value in the file. */
const RULE_FILE = "server/services/alerting.ts";

type Found = { types: Set<string>; unread: string[]; sites: number };

/** The strings an expression can be; a template hole becomes `*`; null = cannot be read. */
function values(e: ts.Expression, sf: ts.SourceFile): string[] | null {
  e = unwrap(e);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
  if (ts.isTemplateExpression(e)) return [e.head.text + e.templateSpans.map((s) => "*" + s.literal.text).join("")];
  if (ts.isConditionalExpression(e)) {
    const a = values(e.whenTrue, sf);
    const b = values(e.whenFalse, sf);
    return a && b ? [...a, ...b] : null;
  }
  if (ts.isIdentifier(e)) {
    const init = declarationInit(e.text, e, sf);
    return init ? values(init, sf) : null;
  }
  return null;
}

/** Initializer of the nearest declaration of `name` that encloses `at`. */
function declarationInit(name: string, at: ts.Node, sf: ts.SourceFile): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = at; scope; scope = scope.parent) {
    if (!(ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope))) continue;
    for (const st of scope.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer;
    }
  }
  return undefined;
}

/** The object literal a payload expression builds: itself, a const, or a `.map(x => ({…}))`. */
function objectLiteral(e: ts.Expression, sf: ts.SourceFile): ts.ObjectLiteralExpression | null {
  e = unwrap(e);
  if (ts.isObjectLiteralExpression(e)) return e;
  if (ts.isIdentifier(e)) {
    const init = declarationInit(e.text, e, sf);
    return init ? objectLiteral(init, sf) : null;
  }
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map") {
    const fn = e.arguments[0];
    if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return objectLiteral(fn.body, sf);
  }
  return null;
}

function typeFromPayload(payload: ts.Expression, keys: string[], sf: ts.SourceFile): string[] | null {
  const obj = objectLiteral(payload, sf);
  if (!obj) return null;
  for (const key of keys) {
    for (const p of obj.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText(sf) === key) return values(p.initializer, sf);
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return values(p.name, sf);
    }
  }
  return null;
}

function scan(file: string, text: string, found: Found): void {
  const sf = parseSource(file, text);
  const add = (types: string[] | null, node: ts.Node) => {
    found.sites++;
    // Passing on its own parameter, inside a forwarder: its callers are read.
    const inside = enclosingFunctionName(node);
    const forwards = FORWARDERS[inside] && (!FORWARDERS[inside].onlyIn || FORWARDERS[inside].onlyIn === file);
    if (types) types.forEach((t) => found.types.add(t));
    else if (!(forwards || (file === RULE_FILE && inside === "createAlert"))) {
      found.unread.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} (${inside})`);
    }
  };
  const visit = (node: ts.Node) => {
    // A raw SQL insert is a writer this scan cannot read the type of.
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && /insert\s+into\s+"?system_alerts\b/i.test(node.getText(sf))) {
      add(null, node);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
      if (name === "values" && ts.isPropertyAccessExpression(callee)) {
        const target = unwrap(callee.expression);
        const table = ts.isCallExpression(target) && ts.isPropertyAccessExpression(target.expression) && target.expression.name.text === "insert" ? target.arguments[0]?.getText(sf) : undefined;
        if (table && /(^|\.)systemAlerts$/.test(table)) {
          const arg = node.arguments[0];
          // portfolioHealth inserts what its own `raise({…})` calls put in a map.
          const fromMap = file === "server/services/portfolioHealth.ts" && arg.getText(sf) === "current";
          if (fromMap) found.sites++;
          else add(typeFromPayload(arg, ["type"], sf), node);
        }
      }
      const seam = name === "raise" && RAISE_SEAMS.has(file);
      const f = seam ? FORWARDERS.raiseAlert : FORWARDERS[name];
      if (f && (seam || !f.onlyIn || f.onlyIn === file) && node.arguments[f.arg]) {
        const arg = node.arguments[f.arg];
        const isSeamBody = RAISE_SEAMS.has(file) && name === "raiseAlert" && enclosingFunctionName(node) === "raise";
        if (!isSeamBody) add(f.keys ? typeFromPayload(arg, f.keys, sf) : values(arg, sf), node);
      }
    }
    if (file === RULE_FILE && ts.isPropertyAssignment(node) && node.name.getText(sf) === "alertType") {
      const v = values(node.initializer, sf);
      if (v) v.forEach((t) => found.types.add(t));
    }
    if (file === RULE_FILE && ts.isShorthandPropertyAssignment(node) && node.name.text === "alertType") {
      const v = values(node.name, sf);
      if (v) v.forEach((t) => found.types.add(t));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function scanServer(): Found & { files: number } {
  const found: Found = { types: new Set(), unread: [], sites: 0 };
  const files = listServerSources();
  for (const f of files) scan(rel(f), fs.readFileSync(f, "utf8"), found);
  return { ...found, files: files.length };
}

/** A family such as `redemption_clock_*d` is the customer's when a member of it is. */
const FAMILY_MEMBERS: Record<string, string[]> = {
  "redemption_clock_*d": ["redemption_clock_30d", "redemption_clock_90d"],
  "lead_aging_*": ["lead_aging_1", "lead_aging_98765"],
};

const audienceOf = (type: string): "customer" | "founder" | null => {
  const members = FAMILY_MEMBERS[type] ?? [type];
  const customer = members.every(isCustomerAlertType);
  const founder = (FOUNDER_ONLY_TYPES as readonly string[]).includes(type);
  if (customer && founder) return null;
  return customer ? "customer" : founder ? "founder" : null;
};

describe("every system_alerts type has a declared audience", () => {
  const found = scanServer();

  it("reads the whole server and every write in it", () => {
    expect(found.files).toBeGreaterThan(1500);
    expect(found.sites).toBeGreaterThanOrEqual(100);
    // One write has a type the model names at run time: the customer's support
    // chat posting a warning to that customer. It is recognised by its title.
    expect(found.unread.map((u) => u.replace(/:\d+ /, " ")), "a write whose type this test cannot read").toEqual([
      "server/ai/supportAgent.ts (executeSupportTool)",
    ]);
  });

  it("the support chat's warning title is written there and nowhere else", () => {
    const writers = listServerSources().filter((f) => {
      let hit = false;
      const visit = (n: ts.Node) => {
        const text = ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text : "";
        if (text.startsWith(SUPPORT_CHAT_WARNING_TITLE_PREFIX)) hit = true;
        ts.forEachChild(n, visit);
      };
      const src = fs.readFileSync(f, "utf8");
      if (src.includes(SUPPORT_CHAT_WARNING_TITLE_PREFIX)) visit(parseSource(rel(f), src));
      return hit;
    });
    expect(writers.map(rel)).toEqual(["server/ai/supportAgent.ts"]);
  });

  it("a type in neither list fails", () => {
    const undeclared = [...found.types].filter((t) => audienceOf(t) === null).sort();
    expect(
      undeclared,
      "Decide who this alert is for: add it to CUSTOMER_ALERT_TYPES only if its title and message are written to the customer, otherwise to FOUNDER_ONLY_TYPES",
    ).toEqual([]);
  });

  it("neither list names a type nothing writes", () => {
    const written = new Set([...found.types].flatMap((t) => FAMILY_MEMBERS[t] ?? [t]));
    expect(CUSTOMER_ALERT_TYPES.filter((t) => !written.has(t))).toEqual([]);
    expect(FOUNDER_ONLY_TYPES.filter((t) => !written.has(t))).toEqual([]);
  });

  it("the founder's alerts about a customer are not customer types, and neither is a type nobody declared", () => {
    for (const t of ["churn_risk", "customer_unprofitable", "support_escalation", "nps_detractor", "ai_byok_threshold_crossed", "a_type_nobody_declared", "lead_aging_x; churn_risk", "xlead_aging_1"]) {
      expect(isCustomerAlertType(t), t).toBe(false);
    }
  });

  it.each([
    ["a direct insert", `async function f(db: X) { await db.insert(systemAlerts).values({ type: "brand_new", title: "t" }); }`, "brand_new"],
    ["the storage writer, from a const", `async function f(storage: X) { const alert = { type: "brand_new" }; await storage.createSystemAlert(alert); }`, "brand_new"],
    ["the alert spine, by source", `async function f() { await raiseAlert({ severity: "warning", source: "brand_new", title: "t" }); }`, "brand_new"],
    ["a bulk insert", `async function f(db: X, orgs: Y[]) { const v = orgs.map((o) => ({ type: "brand_new" })); await db.insert(systemAlerts).values(v); }`, "brand_new"],
  ])("canary: %s of a new type is found", (_shape, src, type) => {
    const f: Found = { types: new Set(), unread: [], sites: 0 };
    scan("server/services/canary.ts", src, f);
    expect([...f.types]).toEqual([type]);
    expect(audienceOf(type)).toBeNull();
  });

  it.each([
    ["a type chosen at run time", "async function f(db: X, args: Y) { await db.insert(systemAlerts).values({ type: args.kind, title: 't' }); }"],
    ["a raw SQL insert", "async function f(db: X) { await db.execute(sql`INSERT INTO system_alerts (type) VALUES (${'x'})`); }"],
  ])("canary: %s is reported, not skipped", (_shape, src) => {
    const f: Found = { types: new Set(), unread: [], sites: 0 };
    scan("server/services/canary.ts", src, f);
    expect(f.unread).toHaveLength(1);
  });
});

/**
 * Every file that reads the table, and who it answers. `customer` files must go
 * through the shared predicate; a new reader fails until it is classified.
 */
const READERS: Record<string, "customer" | "founder" | "internal"> = {
  "server/services/portfolioHealth.ts": "customer",
  "server/services/proactiveMonitor.ts": "customer",
  "server/storage/supportOpsRepo.ts": "founder",
  "server/routes-admin.ts": "founder",
  "server/routes-founder-intelligence.ts": "founder",
  "server/routes-support-tickets.ts": "founder", // GET /api/founder/escalations only
  "server/services/alertAcknowledge.ts": "founder",
  "server/services/companyBriefingGenerator.ts": "founder",
  "server/services/founderBriefing.ts": "founder",
  "server/services/decisionsInbox.ts": "founder",
  "server/services/recourseDrafter.ts": "founder",
  "server/services/autonomousDecisionExecutor.ts": "founder",
  "server/services/agentDataResolvers.ts": "founder",
  "server/jobs/founderWeeklyDigest.ts": "founder",
  "server/services/autopilot/rootCause.ts": "founder",
  // Dedupe or bookkeeping reads that serve nobody
  "server/services/alerting.ts": "internal",
  "server/services/alertPolicy.ts": "internal",
  "server/services/finance/costWarning.ts": "internal", // its own type: was the founder told in the last 30 days?
  "server/services/planEnd.ts": "internal", // its own type: is the founder already told about this subscription?
  "server/services/planEndWriteOff.ts": "internal", // its own type: is the founder already told about this payment?
  "server/services/unitEconomics.ts": "internal",
  "server/services/usageLimits.ts": "internal",
  "server/services/churnEngine.ts": "internal",
  "server/services/externalStatusMonitor.ts": "internal",
  "server/services/lenderStripeNotices.ts": "internal", // was this organization already told?
  "server/services/leaseExpiryDetector.ts": "internal", // was this ended lease already raised?
  "server/services/refunds/requestGuaranteeRefund.ts": "internal",
  "server/services/refunds/openCorrections.ts": "internal", // its own two types: the double and late charges still to put right
  "server/jobs/autonomousHealthMonitor.ts": "internal",
  "server/jobs/growthAutomation.ts": "internal",
  "server/jobs/redemptionClockRefresh.ts": "internal",
  "server/jobs/redemptionPush.ts": "internal", // one redemption type, to the alert's own organization
};

describe("every reader of system_alerts has a declared audience", () => {
  it("the readers are exactly the classified files", () => {
    const readers: string[] = [];
    for (const f of listServerSources()) {
      const sf = parseSource(rel(f), fs.readFileSync(f, "utf8"));
      let reads = false;
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(from|innerJoin|leftJoin)$/.test(n.expression.name.text) && /(^|\.)systemAlerts$/.test(n.arguments[0]?.getText(sf) ?? "")) reads = true;
        if (ts.isPropertyAccessExpression(n) && n.name.text === "systemAlerts" && /\.query$/.test(n.expression.getText(sf))) reads = true;
        ts.forEachChild(n, visit);
      };
      visit(sf);
      if (reads) readers.push(rel(f));
    }
    expect(readers.sort()).toEqual(Object.keys(READERS).sort());
  });
});
