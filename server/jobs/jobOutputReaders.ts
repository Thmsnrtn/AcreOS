/**
 * jobOutputReaders.ts — every scheduled job's output, and who reads it.
 *
 * Why this file exists
 * ────────────────────
 * On 2026-12-18 the nightly autonomous deal machine had, for eleven days,
 * recorded per-org tax-sale matches (`perOrgFeedstock` in its run result)
 * that NOTHING read. The job was green in job health, the deadman was
 * satisfied, the roster parity test was satisfied — every gate this repo had
 * asked "did the job RUN?" and none asked "did its OUTPUT reach anyone?".
 * Customers never saw a single match.
 *
 * That class — a job does work whose output reaches no surface — is what this
 * register makes impossible to reintroduce silently. It maps every job in
 * JOB_ROSTER (the deadman's roster, itself parity-checked against every
 * registration site by jobRosterCoverage.test.ts) to how its output reaches a
 * human or a downstream consumer. `tests/unit/jobOutputsHaveReaders.test.ts`
 * reads the CODE to confirm each claim — the register's say-so proves nothing:
 *
 *   - the writer really writes the output (a write-shaped use of the table,
 *     or an exported symbol, or — for a side effect — a call into the rail);
 *   - the reader really reads it (a read-shaped use of the table, or an
 *     import of the writer's module that uses the symbol), is a production
 *     file, is not the writer, and is itself imported by production code;
 *   - the writer is reachable from the job's registration site through the
 *     import graph.
 *
 * A job whose output genuinely reaches nobody today goes in JOB_OUTPUT_DEBT
 * with the reason, and the debt count is a ratchet that may only shrink. A
 * debt entry whose output has since gained a reader FAILS the test — move it
 * into the register and lower the baseline in the same commit.
 *
 * RUN RESULTS. Some jobs persist a run-result JSON blob on a
 * `background_jobs` row. Those blobs are exactly where `perOrgFeedstock` hid,
 * so they get their own, finer population: every key written into a
 * `result:` object is DERIVED from the source by the test and must appear in
 * RUN_RESULT_READERS (a reader that reads that job type's rows AND that key)
 * or in RUN_RESULT_DEBT.
 *
 * Dependency-free on purpose (pure data), like jobRegistry.ts.
 */

export type JobOutputKind =
  /** A customer reads it — a customer route or client page. */
  | "customer-surface"
  /** The founder reads it — a founder route, the Letter, Decisions, a page. */
  | "founder-surface"
  /** Another job / background consumer reads it and carries it onward. */
  | "downstream-job"
  /**
   * The job's EFFECT is the output: a message handed to a delivery rail, a
   * row the product already reads, a cleanup that keeps a hot table usable.
   * `reader` names the rail or the surface that the effect lands in.
   */
  | "side-effect-only";

export interface JobOutputReader {
  /** JOB_ROSTER name. */
  job: string;
  kind: JobOutputKind;
  /** Production module that produces the output (repo-relative path). */
  writer: string;
  /**
   * What carries the output from writer to reader. One of:
   *   - a schema table export (`systemAlerts`) — writer must write it, reader
   *     must read it (or call `readVia.symbol`, defined where the table is read);
   *   - `table.column` (`organizations.churnRiskScore`) — as above, and both
   *     sides must name the column;
   *   - an exported symbol of `writer` (`getRecentRankings`) — reader must
   *     import `writer` and use it;
   *   - a symbol exported by `reader` (a delivery RAIL — email, push) that
   *     `writer` imports and calls (`sendEmail`);
   *   - `file:<dir>` — a generated file artifact: writer writes files under
   *     the directory, reader reads them, the job's entry names the writer.
   */
  output: string;
  /** Production module that consumes the output (repo-relative path). */
  reader: string;
  /**
   * When the reader reaches a table through an accessor defined elsewhere
   * (a storage repo method, a service's list function). The accessor must
   * read the table (or, for a `table.column` output, name the column).
   */
  readVia?: { file: string; symbol: string };
  /** When the writer reaches a table through an accessor defined elsewhere (e.g. `storage.updateProperty`). */
  writeVia?: { file: string; symbol: string };
  /**
   * Required when `writer` is a SHARED SINK (named as writer by three or
   * more entries — the alert spine, the pager, the dispatch queue …): the
   * job's own module and the sink function it calls. Without it, "the alert
   * spine writes system_alerts" says nothing about whether THIS job ever
   * raises one. The test checks the producer calls `calls` and is entered by
   * the job's registration.
   */
  producer?: { file: string; calls: string };
  note: string;
}

/**
 * A job whose effect IS the absence of something — a purge of expired rows,
 * an in-memory sweep — or a reconfiguration of infrastructure. There is no
 * output for anyone to read. The test reads `symbol`'s body in `writer` and
 * requires a destructive or mutating-API shape AND no insert / update…set:
 * a job that starts recording rows cannot stay in this list.
 */
export interface JobNoOutput {
  job: string;
  writer: string;
  /** The function (or method) whose body does the work. */
  symbol: string;
  effect: "purge" | "infra";
  reason: string;
}

export interface JobOutputDebt {
  job: string;
  /** Table (or table.column) the job writes that nothing reads. */
  output: string;
  writer: string;
  reason: string;
}

export interface RunResultReader {
  /** The `background_jobs.type` the job writes (literal value). */
  type: string;
  /** Key in the `result` object (`...spread` for a spread, `*` for an opaque object). */
  key: string;
  reader: string;
  /**
   * When the reader selects the rows but a parser in a module it imports reads
   * the key (the reader hands it `result`): that module and the function the
   * reader calls.
   */
  readVia?: { file: string; symbol: string };
  note: string;
}

export interface RunResultDebt {
  type: string;
  key: string;
  reason: string;
}

// ── Common sinks (paths only; the test checks every use) ───────────────────
const ALERT_SPINE = "server/services/alertSpine.ts"; // raiseAlert → domain-audit finding (+ system_alerts, + page if critical)
const SUPPORT_OPS_REPO = "server/storage/supportOpsRepo.ts"; // storage.createSystemAlert → system_alerts
/**
 * The founder alert list API (GET /api/admin/alerts → storage.getSystemAlerts,
 * whole rows). Known gap, recorded rather than hidden: no client page calls
 * that endpoint today, so a system alert's CONTENT reaches the founder only
 * through counts (Pulse, the daily briefing) and — for org-scoped alerts —
 * the customer's help panel. See the 2026-12-18 next-moves entry.
 */
const FOUNDER_ALERT_LIST = "server/routes-admin.ts";
const SYSTEM_ALERT_ROWS = { file: SUPPORT_OPS_REPO, symbol: "getSystemAlerts" };
const EMAIL_RAIL = "server/services/emailService.ts";
const PAGER = "server/services/solene/pagerService.ts";
const PAGER_READER = "server/routes-solene-page.ts";
const DISPATCH_QUEUE = "server/services/solene/dispatchQueue.ts";
const DISPATCH_READER = "server/routes-autopilot.ts";
const DECISIONS_READER = "server/routes-founder-now.ts";
const FOUNDER_COLLAB = "server/services/solene/founderCollab.ts";
const FOUNDER_COLLAB_READER = "server/routes-founder-collab.ts";
const DOMAIN_AUDIT = "server/services/audit/domainAudit.ts";
const DOMAIN_AUDIT_READER = "server/routes-founder-audit.ts";
const ROSY_RIVER = "server/services/rosyRiver.ts";
const EVENT_MESH = "server/services/eventMeshV12.ts";
const EVENT_MESH_DRAIN = "server/services/eventMeshDrain.ts";
const AUTONOMY_FINAL_MILE = "server/services/autonomyFinalMile.ts";

const JOB_OUTPUT_READERS: JobOutputReader[] = [
  // ── Lead / campaign engines ──────────────────────────────────────────────
  { job: "lead_nurturing", kind: "customer-surface", writer: "server/services/leadNurturer.ts",
    output: "leads.nurturingStage", reader: "server/routes-leads.ts",
    note: "Scores each active org's leads into a nurturing stage; the Leads list returns it." },
  { job: "campaign_optimizer", kind: "customer-surface", writer: "server/services/campaignOptimizer.ts",
    output: "campaignOptimizations", reader: "server/routes-campaigns.ts",
    writeVia: { file: "server/storage/campaignRepo.ts", symbol: "createCampaignOptimization" },
    readVia: { file: "server/storage/campaignRepo.ts", symbol: "getCampaignOptimizations" },
    note: "Saves optimisation suggestions per campaign; the campaign routes list them for the customer to apply." },
  { job: "autonomous_decision_executor", kind: "founder-surface", writer: "server/services/autonomousDecisionExecutor.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Executes or escalates inbox decisions; the founder's Decisions surface reads the items." },
  { job: "decision_default_apply", kind: "founder-surface", writer: "server/services/decisionDefaults.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Applies the founder's per-class default to pending cards (through the founder's own approve path) and stamps each card's provenance or away-hold into its context bundle; the founder's Decisions surface reads the items, and the Letter's held-for-you count reads the hold stamps." },
  { job: "finance_agent", kind: "customer-surface", writer: "server/storage/paymentRemindersRepo.ts",
    output: "paymentReminders", reader: "server/routes-pax-controls.ts",
    note: "Creates payment reminders for notes; Pax controls list them to the customer." },
  { job: "refund_sla_sweep", kind: "founder-surface", writer: "server/services/refunds/refundQueue.ts",
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Raises the refund-queue SLA alert the founder sees. Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "connect_dispute_escalation", kind: "customer-surface", writer: "server/storage/automationRepo.ts",
    output: "notifications", reader: "server/routes-sovereign-integration.ts",
    readVia: { file: "server/storage/automationRepo.ts", symbol: "getNotifications" },
    note: "Chargeback deadline tiers become in-app notifications for the lender." },
  { job: "connect_endpoint_assertion", kind: "founder-surface", writer: "server/services/connectEndpointAssertion.ts",
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    note: "Connect webhook endpoint drift lands as a domain-audit finding." },
  { job: "clerk_domain_probe", kind: "founder-surface", writer: ALERT_SPINE,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    writeVia: { file: DOMAIN_AUDIT, symbol: "recordFinding" }, readVia: { file: DOMAIN_AUDIT, symbol: "listFindings" },
    producer: { file: "server/services/clerkDomainProbe.ts", calls: "raiseAlert" },
    note: "Clerk domain/proxy drift raises an alert through the spine. raiseAlert records every alert as a domain-audit finding the founder command view lists." },
  { job: "connect_onboarding_stall", kind: "founder-surface", writer: SUPPORT_OPS_REPO,
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Lender onboarding stalls raise a system alert (and a lender notification). Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "atlas_pending_confirmation_nudge", kind: "side-effect-only", writer: "server/jobs/atlasPendingConfirmationNudger.ts",
    output: "sendPushToPerson", reader: "server/services/pushNotificationService.ts",
    note: "Pushes the founder a nudge about a chat tool call awaiting confirmation." },
  { job: "founder_digest", kind: "side-effect-only", writer: "server/services/founderDigest.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The daily founder digest is an email." },
  { job: "alerting", kind: "founder-surface", writer: "server/services/alerting.ts",
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Daily alert check writes system alerts. Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "digest", kind: "side-effect-only", writer: "server/services/digest.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Weekly customer digests are emails to subscribers." },
  { job: "domain_audit", kind: "founder-surface", writer: DOMAIN_AUDIT,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    note: "Domain detectors write findings the founder audit route lists." },
  { job: "operator_cycle", kind: "founder-surface", writer: FOUNDER_COLLAB,
    output: "soleneFounderAsks", reader: FOUNDER_COLLAB_READER,
    note: "The Operator's daily cognition turns into founder asks." },
  { job: "scheduled_tasks", kind: "customer-surface", writer: "server/storage/agentWorkflowsRepo.ts",
    output: "scheduledTaskRuns", reader: "server/routes-today.ts",
    note: "Runs customers' scheduled Pax tasks; each run is recorded and Today reads them." },
  { job: "workflow_delay_resume", kind: "side-effect-only", writer: "server/jobs/workflowDelayResume.ts",
    output: "workflowEngine", reader: "server/services/workflow-engine.ts",
    note: "Resumes customer workflow runs parked on a delay step; the engine carries them on." },
  { job: "pax_nudges", kind: "customer-surface", writer: "server/services/paxNudges.ts",
    output: "paxNudges", reader: "server/routes-ai.ts",
    readVia: { file: "server/services/paxNudges.ts", symbol: "openNudgesFor" },
    note: "Generates Pax nudges; the Pax nudge route serves them." },
  { job: "voice_learning_refresh", kind: "customer-surface", writer: "server/services/voiceLearning.ts",
    output: "voiceLearningService", reader: "server/routes-voice-learning.ts",
    note: "Rebuilds each org's voice profile cache; drafting and the voice route read it." },
  { job: "autonomous_deal_machine", kind: "customer-surface", writer: "server/jobs/autonomousDealMachine.ts",
    output: "campaigns", reader: "server/routes-campaigns.ts",
    readVia: { file: "server/storage/campaignRepo.ts", symbol: "getCampaigns" },
    note: "Creates each org's Auto Follow-Up Sequence campaign, which the campaign list shows; the run's per-org slice feeds the morning briefing (RUN_RESULT_READERS). Enrolment rows and tax-sale matches are debt." },
  { job: "autonomous_health_monitor", kind: "founder-surface", writer: "server/jobs/autonomousHealthMonitor.ts",
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Health findings and stuck-job terminations become system alerts. Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "customer_concentration", kind: "side-effect-only", writer: "server/jobs/customerConcentration.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Concentration breaches are emailed to the founder (snapshot table is debt below)." },

  // ── Wall-clock daily (gate watcher, tripwires, servicing) ───────────────
  { job: "gate_watcher_daily", kind: "founder-surface", writer: FOUNDER_COLLAB,
    output: "soleneFounderAsks", reader: FOUNDER_COLLAB_READER,
    note: "Crossed growth gates become founder asks." },
  { job: "lq22_tripwire_daily", kind: "founder-surface", writer: "server/services/lq22Tripwire.ts",
    output: "founderSettings", reader: "server/services/founderSettings.ts",
    note: "Trips the LQ-22 freeze flag in founder settings, which every gated path reads." },
  { job: "note_payment_due_scan", kind: "downstream-job", writer: EVENT_MESH,
    output: "eventMeshEvents", reader: EVENT_MESH_DRAIN,
    readVia: { file: EVENT_MESH, symbol: "getUnprocessedEvents" },
    note: "Due/overdue note payments publish mesh events; the drain routes them to notifications." },
  { job: "borrower_servicing_wind_down", kind: "side-effect-only", writer: "server/services/borrower/servicingWindDown.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Wind-down notices to lenders and borrowers are emails." },
  { job: "serviced_late_fee_assessment", kind: "customer-surface", writer: "server/services/notes/servicedLateFees.ts",
    output: "lateFeeAssessments", reader: "server/services/periodicStatements/index.ts",
    note: "Assessed late fees appear on the borrower's periodic statement." },
  { job: "lease_expiry_scan", kind: "downstream-job", writer: EVENT_MESH,
    output: "eventMeshEvents", reader: EVENT_MESH_DRAIN,
    readVia: { file: EVENT_MESH, symbol: "getUnprocessedEvents" },
    note: "Leases nearing expiry publish mesh events the drain routes onward." },
  { job: "rent_cycle_daily", kind: "customer-surface", writer: "server/services/rental/rentChargeGenerator.ts",
    output: "rentCharges", reader: "server/routes-rent-ledger.ts",
    note: "Generates rent charges; the rent ledger reads them." },
  { job: "ach_autopay_cycle", kind: "customer-surface", writer: "server/services/achAutopay.ts",
    output: "achDebitAttempts", reader: "server/routes-finance.ts",
    note: "Borrower ACH debits are recorded as attempts the Finance routes read." },
  { job: "acquired_note_aging", kind: "customer-surface", writer: "server/jobs/acquiredNoteAging.ts",
    output: "acquiredNotes", reader: "server/routes-notes.ts",
    note: "Ages acquired notes' delinquency status; the notes routes read it." },
  { job: "doctrine_ingest_daily", kind: "downstream-job", writer: "server/services/solene/doctrineIngest.ts",
    output: "soleneEmbeddedRecords", reader: "server/services/solene/founderPrecedent.ts",
    note: "Embeds doctrine; precedent retrieval reads the records." },
  { job: "connections_sweep_weekly", kind: "founder-surface", writer: DISPATCH_QUEUE,
    output: "soleneDispatchQueue", reader: DISPATCH_READER,
    producer: { file: "server/services/solene/connectionsSweep.ts", calls: "enqueueDispatch" },
    note: "Enqueues the weekly connections sweep dispatch." },
  { job: "customer_unit_economics", kind: "founder-surface", writer: "server/services/unitEconomics.ts",
    output: "readUnitEconomicsRollup", reader: "server/routes-founder-money.ts",
    note: "Per-org unit economics; the founder money route reads the rollup." },
  { job: "api_telemetry_rollup", kind: "side-effect-only", writer: "server/services/apiTelemetryRollup.ts",
    output: "apiTelemetrySamples", reader: "server/middleware/apiTelemetry.ts",
    note: "Retention: deletes aged raw samples from the table the telemetry middleware writes and reads (the monthly rollup it writes is debt below)." },
  { job: "reserve_floor_check", kind: "founder-surface", writer: "server/services/reserveFloorChecker.ts",
    output: "reserveFloorChecks", reader: "server/routes-admin-finance.ts",
    note: "Daily reserve-vs-floor check rows; the founder finance admin reads them." },
  { job: "parcel_delta_detector", kind: "customer-surface", writer: "server/services/parcelDeltaDetector.ts",
    output: "parcelAlerts", reader: "server/routes-parcel-alerts.ts",
    note: "Parcel changes become parcel alerts customers read." },
  { job: "founder_weekly_digest", kind: "side-effect-only", writer: "server/jobs/founderWeeklyDigest.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The founder's weekly digest is an email." },
  { job: "cost_optimizer_weekly_digest", kind: "side-effect-only", writer: "server/jobs/costOptimizerWeeklyDigest.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The cost optimiser digest is an email to the founder." },
  { job: "mrr_snapshot_weekly", kind: "founder-surface", writer: "server/services/finance/runwayModel.ts",
    output: "mrrSnapshots", reader: "server/services/forecasting/outlook.ts",
    note: "Weekly MRR snapshots feed the founder outlook and runway model." },
  { job: "lcs_calibration_weekly", kind: "customer-surface", writer: "server/services/lcsCalibrator.ts",
    output: "getCurrentWeights", reader: "server/services/landCredit.ts",
    note: "Recalibrated Land Credit Score weights are what every new score uses." },
  { job: "growth_automation", kind: "side-effect-only", writer: "server/jobs/growthAutomation.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Re-engagement and referral emails to customers." },
  { job: "churn_engine_daily", kind: "founder-surface", writer: "server/services/churnEngine.ts",
    output: "organizations.churnRiskScore", reader: "server/routes-admin.ts",
    note: "Scores churn risk per org; the founder customers-health panel reads it via admin." },
  { job: "founder_briefing_daily", kind: "founder-surface", writer: "server/services/founderBriefing.ts",
    output: "raiseAlert", reader: ALERT_SPINE,
    note: "The daily briefing is delivered through the alert spine to the founder." },
  { job: "atlas_morning_brief_daily", kind: "founder-surface", writer: "server/jobs/morningBrief.ts",
    output: "aiMessages", reader: "server/routes-founder-chat.ts",
    note: "Atlas posts the morning brief into the founder's chat thread." },
  { job: "error_boundary_spike_detect", kind: "founder-surface", writer: PAGER,
    output: "solenePageEvents", reader: PAGER_READER,
    producer: { file: "server/services/customer-surface/errorBoundaryAggregator.ts", calls: "sendSolenePage" },
    note: "A customer error-boundary spike pages the founder." },
  { job: "outcome_analyzer", kind: "downstream-job", writer: "server/services/outcomeAnalyzer.ts",
    output: "agentMemory", reader: "server/services/atlasMemory.ts",
    note: "Outcome lessons are written to agent memory that Atlas recalls." },
  { job: "telemetry_optimizer", kind: "downstream-job", writer: "server/services/telemetryOptimizer.ts",
    output: "aiModelConfigs", reader: "server/services/aiRouter.ts",
    note: "Tunes model configs the AI router reads on every call." },
  { job: "model_intelligence", kind: "founder-surface", writer: "server/services/modelIntelligence.ts",
    output: "openrouterModelCatalog", reader: "server/routes-admin.ts",
    note: "Refreshes the model catalog the admin route lists." },
  { job: "self_assessment", kind: "founder-surface", writer: "server/services/selfAssessmentAgent.ts",
    output: "agentTasks", reader: "server/routes-admin.ts",
    note: "Self-assessment files agent tasks the admin route lists." },
  { job: "evolution_pipeline", kind: "founder-surface", writer: "server/services/evolutionPipeline.ts",
    output: "evolutionHistory", reader: "server/routes-admin.ts",
    note: "Evolution proposals and their history." },
  { job: "codebase_monitor", kind: "founder-surface", writer: ROSY_RIVER,
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/services/codebaseMonitor.ts", calls: "notifyFounder" },
    note: "Codebase findings are filed through Rosy River into Decisions." },
  { job: "telemetry_digest", kind: "founder-surface", writer: ROSY_RIVER,
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/services/telemetryDigest.ts", calls: "notifyFounder" },
    note: "Telemetry digest findings land in Decisions via Rosy River." },
  { job: "multi_week_planner", kind: "founder-surface", writer: ROSY_RIVER,
    output: "agentTasks", reader: "server/routes-rosy-river.ts",
    producer: { file: "server/services/multiWeekPlanner.ts", calls: "notifyFounder" },
    note: "The multi-week plan is filed as Rosy River tasks." },
  { job: "personality_drift", kind: "founder-surface", writer: ROSY_RIVER,
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/services/personalityDriftSampler.ts", calls: "notifyFounder" },
    note: "Drift reports are filed into Decisions via Rosy River." },
  { job: "trial_engine", kind: "customer-surface", writer: "server/services/trialEngine.ts",
    output: "subscriptionHistory", reader: "server/routes-subscription.ts",
    note: "Trial expiries become subscription history the billing routes read." },
  { job: "annual_renewal_notice", kind: "side-effect-only", writer: "server/services/annualRenewalNotice.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The auto-renewal notice is a legally required email." },
  { job: "customer_health", kind: "founder-surface", writer: "server/services/customerHealthEngine.ts",
    output: "customerHealthScores", reader: "server/routes-customer-health.ts",
    note: "Daily health scores per customer." },
  { job: "onboarding_scheduler", kind: "downstream-job", writer: "server/services/onboardingScheduler.ts",
    output: "onboardingSteps", reader: "server/services/onboardingAutonomy.ts",
    note: "Schedules onboarding steps the onboarding sweeper fires." },
  { job: "access_review_quarterly", kind: "side-effect-only", writer: "server/jobs/accessReview.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The quarterly access review is emailed to the founder." },
  { job: "prompt_evolution_monthly", kind: "founder-surface", writer: "server/services/promptEvolutionMetaAgent.ts",
    output: "agentPromptEvolutions", reader: "server/routes-founder-inspector.ts",
    note: "Prompt-change proposals the founder inspector lists." },
  { job: "outcome_driven_evolution_nightly", kind: "founder-surface", writer: "server/services/agentEvolutionEngine.ts",
    output: "agentPromptEvolutions", reader: "server/routes-founder-inspector.ts",
    note: "Outcome-driven prompt proposals." },
  { job: "experiment_sweep_weekly", kind: "founder-surface", writer: "server/services/decisionExperiments.ts",
    output: "listExperiments", reader: "server/routes-founder-intelligence.ts",
    note: "Auto-completes decision experiments the founder lists." },
  { job: "agent_memory_consolidation_weekly", kind: "downstream-job", writer: "server/services/agentMemoryConsolidation.ts",
    output: "getRecentNotesForAgent", reader: "server/services/companyMind.ts",
    note: "Weekly memory notes are recalled into the agents' context." },
  { job: "expansion_radar_weekly", kind: "founder-surface", writer: "server/services/expansionRadar.ts",
    output: "expansionCandidates", reader: "server/services/founderTodo.ts",
    note: "Expansion candidates appear on the founder todo." },
  { job: "onboarding_sweeper", kind: "customer-surface", writer: "server/services/onboardingAutonomy.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Fires due onboarding steps (emails to the new customer)." },
  { job: "customer_letters_monthly", kind: "customer-surface", writer: "server/services/customerNarrative.ts",
    output: "getCustomerLetter", reader: "server/routes-customer-letter.ts",
    note: "The monthly customer letter the customer reads." },
  { job: "action_preview_sweeper", kind: "founder-surface", writer: "server/services/actionPreview.ts",
    output: "listPendingPreviews", reader: "server/routes-founder-intelligence.ts",
    note: "Sweeps orphaned previews out of the founder's pending-preview list." },
  { job: "dispatch_reaper", kind: "founder-surface", writer: DISPATCH_QUEUE,
    output: "soleneDispatchQueue", reader: DISPATCH_READER,
    note: "Reaps orphaned in-progress dispatches so the queue the founder sees is true." },
  { job: "mail_flusher", kind: "customer-surface", writer: "server/services/mail/mailFlusher.ts",
    output: "mailShipments", reader: "server/routes-outreach-mail.ts",
    note: "Sends due mail shipments; the outreach mail routes show their status." },
  { job: "buyer_blast_finisher", kind: "customer-surface", writer: "server/services/wholesale/buyerBlastSend.ts",
    output: "buyerBlasts", reader: "server/routes-buyer-blasts.ts",
    note: "Finishes interrupted buyer blasts; the Buyer blasts page shows who was reached." },
  { job: "offer_mail_transport", kind: "customer-surface", writer: "server/services/settlementRail/offerMailTransport.ts",
    output: "offerLetters", reader: "server/routes-team-messaging.ts",
    readVia: { file: "server/storage/acquisitionRepo.ts", symbol: "getOfferLetters" },
    note: "Mails queued offer letters and records their status." },
  { job: "proof_chain_audit", kind: "founder-surface", writer: PAGER,
    output: "solenePageEvents", reader: PAGER_READER,
    producer: { file: "server/jobs/proofChainAuditJob.ts", calls: "sendSolenePage" },
    note: "A broken proof-receipt chain pages the founder." },
  { job: "strategic_proposals_weekly", kind: "founder-surface", writer: "server/services/strategicProposals.ts",
    output: "listPendingProposals", reader: "server/routes-founder-intelligence.ts",
    note: "Weekly strategic proposals the founder reviews." },
  { job: "strategic_proposals_monthly_synthesis", kind: "founder-surface", writer: "server/services/strategicProposals.ts",
    output: "listSynthesizedForMonth", reader: "server/services/founderNarrative.ts",
    note: "The monthly synthesis feeds the founder letter." },
  { job: "founder_letter_monthly", kind: "founder-surface", writer: "server/services/founderNarrative.ts",
    output: "getCurrentLetter", reader: "server/routes-founder-intelligence.ts",
    note: "The Letter." },
  { job: "forecasting_monthly", kind: "founder-surface", writer: "server/services/forecasting/forecastLedger.ts",
    output: "liveTrackRecord", reader: "server/services/forecasting/outlook.ts",
    note: "Issues and scores forecasts; the outlook reads the live track record." },
  { job: "owner_optout_deadlines", kind: "founder-surface", writer: "server/services/decisionsInbox.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/services/trust/ownerOptOut.ts", calls: "decisionsInboxService" },
    note: "Owner opt-out deadlines nearing expiry become Decisions cards." },
  { job: "defect_intake", kind: "founder-surface", writer: "server/services/decisionsInbox.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/jobs/defectIntakeJob.ts", calls: "decisionsInboxService" },
    note: "A production failure that keeps recurring becomes one deduped Decisions card (self-operation S5)." },
  { job: "giving_monthly", kind: "founder-surface", writer: "server/services/trust/givingService.ts",
    output: "founderGivingView", reader: "server/routes-giving.ts",
    note: "The month's giving pledge awaits the founder's approval." },
  { job: "collateral_watch", kind: "customer-surface", writer: "server/services/trust/collateralWatchService.ts",
    output: "parcelAlerts", reader: "server/routes-parcel-alerts.ts",
    note: "Collateral parcel changes become parcel alerts." },
  { job: "autonomy_outcome_grader", kind: "founder-surface", writer: "server/services/autonomyHealth.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Grades past autonomous decisions on the inbox rows." },
  { job: "outcome_ledger_check_ins", kind: "founder-surface", writer: "server/services/outcomeLedger.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Outcome check-ins become founder Decisions cards." },
  { job: "company_briefing_generator", kind: "founder-surface", writer: "server/services/companyBriefingGenerator.ts",
    output: "companyBriefingCache", reader: "server/routes-founder-intelligence.ts",
    note: "The cached company briefing." },
  { job: "periodic_statements_monthly", kind: "customer-surface", writer: "server/services/periodicStatements/index.ts",
    output: "periodicStatements", reader: "server/routes-borrower.ts",
    note: "Monthly borrower statements in the borrower portal." },
  { job: "periodic_statement_delivery", kind: "customer-surface", writer: "server/services/periodicStatements/delivery.ts",
    output: "periodicStatements", reader: "server/services/periodicStatements/onNote.ts",
    note: "Whether each statement was emailed, on the lender's note page." },
  { job: "trust_evolution", kind: "founder-surface", writer: "server/services/trustEvolution.ts",
    output: "trustEvolutionLog", reader: "server/routes-founder-inspector.ts",
    note: "Agent trust changes the founder inspector shows." },
  { job: "agent_reaction_processor", kind: "founder-surface", writer: "server/services/agentAuthorityGate.ts",
    output: "agentActionLog", reader: "server/routes-founder-inspector.ts",
    note: "Agent reactions run through the authority gate, which logs every action." },
  { job: "agent_proactive_engine", kind: "founder-surface", writer: "server/services/agentAuthorityGate.ts",
    output: "agentActionLog", reader: "server/routes-founder-inspector.ts",
    note: "Proactive agent actions run through the authority gate's action log." },
  { job: "v5_maintenance", kind: "downstream-job", writer: "server/services/outcomeVerifiers.ts",
    output: "outcomeVerificationQueue", reader: "server/services/trustEvolution.ts",
    note: "Verifies queued outcomes; trust evolution reads the verdicts." },
  { job: "pax_continuous_audit", kind: "founder-surface", writer: "server/services/pax/continuousAudit.ts",
    output: "paxAuditFindings", reader: "server/routes-pax-audit.ts",
    note: "Pax drift findings." },
  { job: "transparency_report_aggregation", kind: "customer-surface", writer: "server/jobs/transparencyReportAggregator.ts",
    output: "transparencyReports", reader: "server/routes-transparency.ts",
    note: "The public transparency report." },

  // ── Solene / team loops ──────────────────────────────────────────────────
  { job: "solene_audit_per_week", kind: "founder-surface", writer: "server/services/solene/selfAudit.ts",
    output: "soleneAuditFindings", reader: "server/routes-solene-audit.ts",
    note: "Weekly self-audit findings." },
  { job: "solene_audit_per_session", kind: "founder-surface", writer: "server/services/solene/selfAudit.ts",
    output: "soleneAuditFindings", reader: "server/routes-solene-audit.ts",
    note: "Per-session self-audit findings." },
  { job: "solene_morning_pulse", kind: "founder-surface", writer: "server/services/solene/continuousLoop.ts",
    output: "soleneMorningPulse", reader: "server/services/autopilot/narrate.ts",
    note: "The morning pulse the autopilot narration (the Letter) reads." },
  { job: "solene_continuous_tick", kind: "founder-surface", writer: DISPATCH_QUEUE,
    output: "soleneDispatchQueue", reader: DISPATCH_READER,
    producer: { file: "server/services/solene/continuousLoop.ts", calls: "enqueueDispatch" },
    note: "The continuous tick queues dispatches (and asks the founder when needed)." },
  { job: "solene_loop_watchdog", kind: "founder-surface", writer: PAGER,
    output: "solenePageEvents", reader: PAGER_READER,
    note: "A stalled loop pages the founder." },
  { job: "solene_agent_claims_expiry", kind: "downstream-job", writer: "server/services/solene/agentClaims.ts",
    output: "listActiveClaims", reader: "server/services/solene/dispatchRunner.ts",
    note: "Expires stale claims so the dispatch runner's active-claim view is true." },
  { job: "autopilot_auto_witness_sweep", kind: "founder-surface", writer: "server/services/autopilot/autoWitness.ts",
    output: "autopilotPendingActions", reader: "server/routes-autopilot.ts",
    writeVia: { file: "server/services/autopilot/pendingHands.ts", symbol: "approvePendingHand" },
    readVia: { file: "server/services/autopilot/pendingHands.ts", symbol: "listPendingHands" },
    note: "Approves frozen actions under founder-issued witness grants; the founder's pending-hands queue (routes-autopilot) reflects every delegated approval." },
  { job: "evolution_regression_scan", kind: "founder-surface", writer: "server/services/evolutionPipeline.ts",
    output: "evolutionHistory", reader: "server/routes-admin.ts",
    note: "Regression checks on merged evolution PRs." },
  { job: "solene_team_state_regenerator", kind: "downstream-job", writer: "server/services/solene/teamState.ts",
    output: "runtimeTeamStatePath", reader: "server/services/solene/dispatchRunner.ts",
    note: "Regenerates the runtime team-state file dispatched agents read." },
  { job: "solene_weekly_retro", kind: "downstream-job", writer: "scripts/generate-weekly-retro.mjs",
    output: "file:docs/company/retros", reader: "server/services/solene/selfAudit.ts",
    note: "Spawns scripts/generate-weekly-retro.mjs, which writes the weekly retro skeleton under docs/company/retros; Solene's self-audit staleness detector reads them. Weak reader: the files land on the worker's disk and no human surface shows them." },
  { job: "solene_failure_modes_seed", kind: "downstream-job", writer: "server/services/solene/failureModeLibrary.ts",
    output: "soleneFailureModes", reader: "server/services/solene/incidentFailureModeDraft.ts",
    note: "Seeds the failure-mode library incident drafting reads." },
  { job: "team_system_audit_weekly", kind: "founder-surface", writer: "server/services/team-system-audit/index.ts",
    output: "teamSystemAuditFindings", reader: "server/routes-team-system-audit.ts",
    note: "Weekly team-system audit findings." },
  { job: "team_system_audit_continuous", kind: "founder-surface", writer: "server/services/team-system-audit/index.ts",
    output: "teamSystemAuditFindings", reader: "server/routes-team-system-audit.ts",
    note: "Continuous team-system audit findings." },
  { job: "solene_monthly_team_member_review", kind: "downstream-job", writer: "scripts/generate-team-member-review.mjs",
    output: "file:docs/company/role-development/reviews", reader: "server/services/solene/selfAudit.ts",
    note: "Spawns scripts/generate-team-member-review.mjs, which writes the monthly team-member review skeletons under docs/company/role-development/reviews; Solene's self-audit staleness detector reads them. Weak reader: the files land on the worker's disk and no human surface shows them." },
  { job: "solene_quarterly_arc_review", kind: "downstream-job", writer: "scripts/generate-solene-arc-review.mjs",
    output: "file:docs/company/role-development/arc", reader: "server/services/solene/selfAudit.ts",
    note: "Spawns scripts/generate-solene-arc-review.mjs, which writes the quarterly arc review skeleton under docs/company/role-development/arc; Solene's self-audit staleness detector reads them. Weak reader: the files land on the worker's disk and no human surface shows them." },

  // ── Revenue / billing / ledger ───────────────────────────────────────────
  { job: "sequence_processor", kind: "customer-surface", writer: "server/services/sequenceProcessor.ts",
    output: "campaignDeliveryEvents", reader: "server/routes-campaigns.ts",
    note: "Sends due sequence steps; delivery events show on the campaign." },
  { job: "recognition_worker", kind: "founder-surface", writer: "server/services/recognitionWorker.ts",
    output: "accountLedgerEntries", reader: "server/services/trialBalance.ts",
    note: "Posts recognised revenue to the ledger the trial balance reads." },
  { job: "asc606_monthly_recognition", kind: "founder-surface", writer: "server/services/revenueRecognition.ts",
    output: "revenueRecognitionPeriods", reader: "server/routes-founder-financials.ts",
    note: "Monthly ASC 606 recognition periods." },
  { job: "dsar_overdue_alert", kind: "founder-surface", writer: "server/services/decisionsInbox.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    producer: { file: "server/services/privacy/dsarBreachAlert.ts", calls: "decisionsInboxService" },
    note: "Overdue privacy requests become Decisions cards." },
  { job: "etl_orchestrator", kind: "founder-surface", writer: "server/services/etlOrchestrator.ts",
    output: "etlRuns", reader: "server/routes-etl.ts",
    note: "ETL runs the founder ETL panel lists." },
  { job: "cost_optimizer", kind: "founder-surface", writer: "server/jobs/costOptimizer.ts",
    output: "costOptimizationRuns", reader: "server/routes-founder-cost.ts",
    note: "Cost optimiser recommendations." },
  { job: "property_vision_reimaging", kind: "founder-surface", writer: "server/services/propertyVisionReimaging.ts",
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Significant parcel visual changes raise a system alert (the snapshot rows are debt below). Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "migration_jobs", kind: "customer-surface", writer: "server/services/migrationJobs.ts",
    output: "getImportJob", reader: "server/routes-import-export.ts",
    note: "Runs customers' import/export jobs; the import-export routes show progress and results." },
  { job: "revenue_protection", kind: "founder-surface", writer: "server/services/revenueProtection.ts",
    output: "churnRiskScores", reader: "server/routes-founder-intelligence.ts",
    note: "6-hourly churn risk scores (and retention emails)." },
  { job: "ofac_sdn_refresh", kind: "downstream-job", writer: "server/services/sanctionsList.ts",
    output: "checkSignup", reader: "server/middleware/getOrCreateOrg.ts",
    note: "Refreshes the SDN list every signup is screened against." },
  { job: "sanctions_list_entries_sync", kind: "downstream-job", writer: "server/services/compliance/sanctionsListSync.ts",
    output: "sanctionsListEntries", reader: "server/services/compliance/ofacScreening.ts",
    note: "Syncs list entries OFAC screening reads." },
  { job: "index_analyzer", kind: "founder-surface", writer: "server/jobs/indexAnalyzer.ts",
    output: "getLastReport", reader: "server/routes-admin.ts",
    note: "The latest index-analysis report on the admin route." },
  { job: "land_credit_score_recalc", kind: "customer-surface", writer: "server/jobs/landCreditScoreRecalculation.ts",
    output: "landCreditScores", reader: "server/routes-land-credit.ts",
    writeVia: { file: "server/services/landCredit.ts", symbol: "calculateCreditScore" },
    readVia: { file: "server/services/landCredit.ts", symbol: "getScoreHistory" },
    note: "Scores saved again each month; the score badge on a property reads them." },
  { job: "referral_reward_maturity", kind: "customer-surface", writer: "server/services/referralReward.ts",
    output: "referrals", reader: "server/routes-referral.ts",
    note: "Matures referral rewards; the referral route shows status and credit." },
  { job: "pending_action_expiry_sweep", kind: "customer-surface", writer: "server/services/approvalKernel.ts",
    output: "pendingActions", reader: "server/routes-pax-insights.ts",
    note: "Expires stale pending actions customers see in Pax insights." },
  { job: "county_market_rollup", kind: "customer-surface", writer: "server/services/dataCoop/countyRollupJob.ts",
    output: "countyMarketRollups", reader: "server/routes-market-heat.ts",
    note: "County market rollups behind market heat." },
  { job: "db_backup", kind: "side-effect-only", writer: "server/jobs/dbBackup.ts",
    output: "raiseAlert", reader: ALERT_SPINE,
    note: "The backup object lands in S3; a failure raises an alert." },
  { job: "backup_restore_verify", kind: "side-effect-only", writer: "server/jobs/backupRestoreVerify.ts",
    output: "raiseAlert", reader: ALERT_SPINE,
    note: "A failed restore proof raises an alert." },
  { job: "backup_restore_verify", kind: "founder-surface", writer: "server/jobs/backupRestoreVerify.ts",
    output: "backupVerified", reader: "server/services/backupReadiness.ts",
    note: "The latest proof (passed, failed, stale or never) is an item on the founder's launch-readiness list (/api/founder/launch-readiness)." },
  { job: "krieger_mobile_feel_audit", kind: "founder-surface", writer: DISPATCH_QUEUE,
    output: "soleneDispatchQueue", reader: DISPATCH_READER,
    producer: { file: "server/services/krieger/mobileFeelAudit.ts", calls: "enqueueDispatch" },
    note: "Mobile-feel findings are dispatched." },
  { job: "iris_perf_monitor", kind: "founder-surface", writer: "server/services/iris/perfMonitor.ts",
    output: "getRecentSamples", reader: "server/routes-iris-perf.ts",
    note: "Performance samples and regressions." },
  { job: "soren_seo_tracker", kind: "founder-surface", writer: "server/services/soren/seoTracker.ts",
    output: "getRecentRankings", reader: "server/routes-soren-seo.ts",
    note: "SEO rankings." },
  { job: "anthropic_watch", kind: "founder-surface", writer: "server/services/external-watch/anthropicWatch.ts",
    output: "externalWatchEvents", reader: "server/routes-external-watch.ts",
    note: "Anthropic changelog items." },
  { job: "daily_ai_cost_guard", kind: "side-effect-only", writer: "server/services/dailyAiCostGuard.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "AI spend over the guard is emailed to the founder." },
  { job: "npm_watch", kind: "founder-surface", writer: "server/services/external-watch/npmWatch.ts",
    output: "externalWatchEvents", reader: "server/routes-external-watch.ts",
    note: "npm advisories (the immune-response report it triggers is read by the board report)." },
  { job: "model_upgrade_backfill", kind: "founder-surface", writer: PAGER,
    output: "solenePageEvents", reader: PAGER_READER,
    producer: { file: "server/services/external-watch/modelUpgradePath.ts", calls: "sendSolenePage" },
    note: "A recommended model upgrade pages the founder (the recommendation rows are debt below)." },
  { job: "beatrice_reg_watch", kind: "downstream-job", writer: "server/services/beatrice/regWatch.ts",
    output: "beatriceRegEvents", reader: "server/services/solene/continuousLoop.ts",
    note: "Regulatory events the continuous loop reads." },
  { job: "nps_prompt_scheduler", kind: "customer-surface", writer: "server/jobs/runScheduledJobs.ts",
    output: "npsPromptQueue", reader: "server/routes-organization.ts",
    note: "Queues NPS prompts the customer's org route serves." },
  { job: "lifecycle_dispatch", kind: "side-effect-only", writer: "server/jobs/lifecycleDispatch.ts",
    output: "sendLifecycleMessage", reader: "server/services/lifecycleProgram.ts",
    note: "Lifecycle messages to customers through the lifecycle program's outbox." },
  { job: "recourse_sweep", kind: "founder-surface", writer: "server/services/recourseDrafter.ts",
    output: "recourseDrafts", reader: "server/routes-founder-recourse.ts",
    note: "Drafts the founder's personal replies to negative signals; /founder/recourse lists them (and a push wakes the founder when new ones land)." },
  { job: "resume_expired_pauses", kind: "customer-surface", writer: "server/jobs/resumeExpiredPauses.ts",
    output: "organizations.subscriptionPaused", reader: "server/middleware/subscriptionPauseGate.ts",
    readVia: { file: "server/services/orgOperating.ts", symbol: "orgActRefusal" },
    note: "Lifts expired subscription pauses (and resumes Stripe); the pause gate stops refusing the org's mutations once the flag clears." },
  { job: "data_source_probe", kind: "founder-surface", writer: "server/jobs/dataSourceProbe.ts",
    output: "providerHealth", reader: "server/routes-founder-intelligence.ts",
    note: "Data provider health." },
  { job: "burn_rate_monitor", kind: "founder-surface", writer: "server/services/reliability/burnRateMonitor.ts",
    output: "incidents", reader: "server/routes-incidents.ts",
    note: "SLO burn opens incidents." },
  { job: "health_check_periodic", kind: "customer-surface", writer: "server/services/healthCheck.ts",
    output: "healthCheckService", reader: "server/routes-health.ts",
    note: "Integration health status the health route serves." },
  { job: "external_status_monitor", kind: "founder-surface", writer: "server/services/externalStatusMonitor.ts",
    output: "systemAlerts", reader: FOUNDER_ALERT_LIST, readVia: SYSTEM_ALERT_ROWS,
    note: "Vendor outages become system alerts (and user notifications). Read through the founder alert list API; no client page lists alerts yet, so the content reaches the founder as counts." },
  { job: "daily_autonomous_summary", kind: "founder-surface", writer: AUTONOMY_FINAL_MILE,
    output: "agentEvents", reader: DECISIONS_READER,
    note: "The daily autonomous summary is an agent event on /founder/now." },
  { job: "check_delegation_completions", kind: "founder-surface", writer: AUTONOMY_FINAL_MILE,
    output: "agentEvents", reader: DECISIONS_READER,
    note: "Delegation completions are agent events." },
  { job: "retry_failed_actions", kind: "founder-surface", writer: AUTONOMY_FINAL_MILE,
    output: "agentEvents", reader: DECISIONS_READER,
    note: "Retries of failed actions are agent events." },
  { job: "execute_resolved_consensus", kind: "founder-surface", writer: AUTONOMY_FINAL_MILE,
    output: "agentEvents", reader: DECISIONS_READER,
    note: "Executed consensus decisions are agent events." },
  { job: "weekly_alert_digest", kind: "side-effect-only", writer: "server/services/alertPolicy.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "The weekly alert digest is an email." },
  { job: "dunning_tasks", kind: "side-effect-only", writer: "server/services/dunning.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Dunning emails to customers with failed payments." },
  { job: "synthetic_checks", kind: "founder-surface", writer: "server/services/syntheticChecks.ts",
    output: "syntheticCheckRuns", reader: "server/routes-lifecycle.ts",
    note: "Synthetic check runs." },
  { job: "reconciliation_cron", kind: "founder-surface", writer: ALERT_SPINE,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    writeVia: { file: DOMAIN_AUDIT, symbol: "recordFinding" }, readVia: { file: DOMAIN_AUDIT, symbol: "listFindings" },
    producer: { file: "server/services/reconciliation.ts", calls: "raiseAlert" },
    note: "A reconciliation mismatch raises an alert (the run rows are debt below). raiseAlert records every alert as a domain-audit finding the founder command view lists." },
  { job: "ledger_dead_letter_replay", kind: "founder-surface", writer: "server/services/financial-ledger.ts",
    output: "financialLedger.amountCents", reader: "server/routes-finance-ledger.ts",
    note: "Replays dead-lettered ledger writes into the ledger; the finance ledger route sums amountCents by bucket." },
  { job: "disclosure_timing_dispatch", kind: "side-effect-only", writer: "server/services/disclosureTimingDispatcher.ts",
    output: "emailService", reader: EMAIL_RAIL,
    note: "Timed disclosures are emails to borrowers." },
  { job: "fair_lending_audit", kind: "founder-surface", writer: "server/services/fairLendingAudit.ts",
    output: "fairLendingAuditRuns", reader: "server/routes-founder-compliance.ts",
    note: "Monthly fair-lending audit." },
  { job: "agent_initiative_engine", kind: "founder-surface", writer: "server/services/agentInitiativeEngine.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Agent initiatives that need the founder become Decisions cards." },
  { job: "outcome_verification", kind: "founder-surface", writer: "server/services/outcomeVerificationLoop.ts",
    output: "agentEvents", reader: DECISIONS_READER,
    note: "Verified outcomes are agent events." },
  { job: "county_endpoint_discovery", kind: "founder-surface", writer: "server/services/countyEndpointDiscovery.ts",
    output: "countyGisEndpoints.isActive", reader: "server/routes-founder-coverage.ts",
    note: "Discovered county GIS endpoints; the founder coverage panel counts active / review-required endpoints." },
  { job: "county_discovery_queue_drain", kind: "customer-surface", writer: "server/services/coverageLedger.ts",
    output: "countyDiscoveryQueue", reader: "server/routes-county-coverage.ts",
    note: "Drains customer-requested county discovery (runDiscoveryQueueDrain); the county coverage route shows progress." },
  { job: "county_parcel_pipeline", kind: "customer-surface", writer: "server/services/landData/ownedParcelStore.ts",
    output: "parcelSnapshots", reader: "server/services/dueDiligence.ts",
    note: "Stores county parcel snapshots due diligence reads." },
  { job: "county_assessor_ingest", kind: "customer-surface", writer: "server/jobs/countyAssessorIngest.ts",
    output: "countyMarkets", reader: "server/routes-epic-services.ts",
    note: "County market intel rows." },
  { job: "land_profile_prewarm", kind: "customer-surface", writer: "server/services/propertyEnrichment.ts",
    output: "properties.enrichmentData", reader: "server/routes-properties.ts",
    writeVia: { file: "server/services/property/savePropertyReadings.ts", symbol: "savePropertyReadings" },
    readVia: { file: "server/storage/propertyRepo.ts", symbol: "getProperty" },
    note: "Pre-warms the land profile of new properties (prewarmLandProfile → savePropertyReadings); the property routes serve enrichmentData." },
  { job: "stripe_drift_detector", kind: "founder-surface", writer: "server/services/stripeDriftDetector.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Stripe drift findings become Decisions cards." },
  { job: "vendor_secret_rotation", kind: "founder-surface", writer: "server/services/vendorSecretRotation.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Expiring vendor secrets become Decisions cards." },
  { job: "agent_retract_cron", kind: "founder-surface", writer: "server/services/agentRetractCron.ts",
    output: "agentProposalObservations", reader: "server/routes-founder-cockpit.ts",
    note: "Retraction evaluations of agent proposals." },
  { job: "pillar_reviewer", kind: "founder-surface", writer: "server/services/pillarReviewer.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Stale/dead pillars become Decisions cards." },
  { job: "schema_drift_detector", kind: "founder-surface", writer: "server/services/schemaDriftDetector.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Schema drift becomes Decisions cards." },
  { job: "dlq_poison_job_surfacer", kind: "founder-surface", writer: "server/routes-founder-dlq.ts",
    output: "decisionsInboxItems", reader: DECISIONS_READER,
    note: "Poison DLQ jobs become Decisions cards." },
  { job: "redemption_clock_refresh", kind: "customer-surface", writer: "server/jobs/redemptionClockRefresh.ts",
    output: "taxCertificates", reader: "server/routes-tax-certificates.ts",
    note: "Refreshes redemption deadlines on tax certificates." },
  { job: "redemption_push", kind: "side-effect-only", writer: "server/jobs/redemptionPush.ts",
    output: "pushOrgEvent", reader: "server/services/orgPushFanout.ts",
    note: "Pushes the day's last-week redemption alerts to the organization's phones at an hour people are awake." },
  { job: "running_costs_check", kind: "founder-surface", writer: ALERT_SPINE,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    writeVia: { file: DOMAIN_AUDIT, symbol: "recordFinding" }, readVia: { file: DOMAIN_AUDIT, symbol: "listFindings" },
    producer: { file: "server/services/finance/costWarning.ts", calls: "raiseAlert" },
    note: "Tells the founder, by email and in the alerts list, when running costs pass subscription income." },
  { job: "audit_chain_verify", kind: "founder-surface", writer: ALERT_SPINE,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    writeVia: { file: DOMAIN_AUDIT, symbol: "recordFinding" }, readVia: { file: DOMAIN_AUDIT, symbol: "listFindings" },
    producer: { file: "server/jobs/runScheduledJobs.ts", calls: "raiseAlert" },
    note: "A broken audit-events chain raises an alert. raiseAlert records every alert as a domain-audit finding the founder command view lists." },
  { job: "job_deadman_monitor", kind: "founder-surface", writer: DOMAIN_AUDIT,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    note: "Dark jobs are recorded as reliability findings (and paged)." },
  { job: "support_resolve_calibration_grader", kind: "founder-surface", writer: ALERT_SPINE,
    output: "domainAuditFindings", reader: DOMAIN_AUDIT_READER,
    writeVia: { file: DOMAIN_AUDIT, symbol: "recordFinding" }, readVia: { file: DOMAIN_AUDIT, symbol: "listFindings" },
    producer: { file: "server/services/andrei/supportResolverCalibration.ts", calls: "raiseAlert" },
    note: "Resolver calibration drift raises an alert. raiseAlert records every alert as a domain-audit finding the founder command view lists." },
];

/**
 * Outputs that reach NOBODY today. Each one is a job doing real work (and
 * spending real compute, sometimes real API money) whose result no surface,
 * no job and no person reads. The test re-checks every entry: if the output
 * has gained a live reader, the entry fails until it moves into
 * JOB_OUTPUT_READERS and the baseline comes down.
 *
 * Ordered by value lost — the build queue.
 */
const JOB_OUTPUT_DEBT: JobOutputDebt[] = [
  { job: "pre_churn_ladder_sweep", output: "preChurnRungs", writer: "server/jobs/runScheduledJobs.ts",
    reason: "Daily sweep climbs at-risk customers up a pre-churn ladder and records each rung — nothing reads pre_churn_rungs and nothing sends the rung's intervention, so churn signals are detected and then dropped." },
  { job: "property_vision_reimaging", output: "propertyVisionSnapshots", writer: "server/services/propertyVisionReimaging.ts",
    reason: "Per-parcel visual snapshots (paid imagery + vision calls) are read only by the job itself to diff the next run; no customer property page or founder surface shows them — only the significant-change alert escapes." },
  { job: "customer_concentration", output: "customerConcentration", writer: "server/jobs/customerConcentration.ts",
    reason: "Revenue-concentration snapshots are written nightly and never read; only the breach email reaches the founder, so the trend the snapshots exist for is invisible." },
  { job: "reconciliation_cron", output: "reconciliationRuns", writer: "server/services/reconciliation.ts",
    reason: "Every reconciliation run's record (rules checked, mismatches, clean passes) is written and never read; only a mismatch alert escapes, so 'reconciliation ran clean' is unprovable from any surface." },
  { job: "model_upgrade_backfill", output: "soleneModelUpgradeRecommendations", writer: "server/services/external-watch/modelUpgradePath.ts",
    reason: "Model-upgrade recommendations are read only by the module that writes them (dedupe); no founder surface lists them — only the page escapes." },
  { job: "embedding_refresh", output: "dealPatterns.embeddingVector", writer: "server/jobs/embeddingRefresh.ts",
    reason: "Refreshes deal-pattern embeddings (paid embedding calls) for vector similarity, but the only similarity reader, server/services/vectorSearch.ts, is imported by no production file — the vectors are refreshed for nobody." },
  { job: "api_telemetry_rollup", output: "apiTelemetryRollupMonthly", writer: "server/services/apiTelemetryRollup.ts",
    reason: "Monthly per-route API telemetry rollups are written and never read by any founder panel or job." },
  { job: "vm_resource_tracker", output: "vmResourceUsage", writer: "server/jobs/vmResourceTracker.ts",
    reason: "VM CPU/memory samples are written on every tick and never read by any cost or capacity surface." },
  { job: "autonomous_deal_machine", output: "campaignLeads", writer: "server/jobs/autonomousDealMachine.ts",
    reason: "Auto-enrolment rows linking leads to the follow-up campaign are written and never read — the campaign surfaces do not show which leads the machine enrolled." },
  { job: "periodic_statements_monthly", output: "periodicStatementSkips", writer: "server/services/periodicStatements/index.ts",
    reason: "Why a borrower's periodic statement was skipped (the compliance record of a missed statement) is written and never surfaced to the lender or the founder." },
  { job: "feature_engineering", output: "properties.aiInsights", writer: "server/jobs/featureEngineeringJob.ts",
    reason: "GHOST COLUMN: precomputed property features are written as `aiInsights` through an untyped cast in featureEngineeringJob.ts, but properties has no aiInsights column — drizzle drops the unknown key, leaving an empty SET, so the write cannot land (by reading of code and drizzle's buildUpdateSet; not executed). Nothing could read it, and the job's totalFailed run telemetry is itself unread." },
  { job: "api_queue", output: "apiJobs", writer: "server/services/apiQueue.ts",
    reason: "Polls api_jobs every 10 seconds, but nothing enqueues into it any more (the last producer, communications.ts's Lob enqueue, was removed in B6) and no file but apiQueue.ts reads it — the job processes an empty queue." },
];

/**
 * Ratchet: the number of JOB_OUTPUT_DEBT entries. May only SHRINK. When a
 * debt entry gains a real reader, move it into JOB_OUTPUT_READERS and lower
 * this number in the same commit.
 */
const JOB_OUTPUT_DEBT_BASELINE = 12;

/**
 * Keys of `background_jobs.result` (the run-result blob) and who reads them.
 * The test DERIVES the keys from every `.update(backgroundJobs).set({ … result: { … } })`
 * in server/ — this list cannot go stale silently.
 */
const RUN_RESULT_READERS: RunResultReader[] = [
  { type: "autonomous_deal_machine", key: "perOrg", reader: "server/jobs/autonomousDealMachine.ts",
    note: "The 13:00 UTC customer morning briefing, in the same module, reads each org's slice of the latest run." },
  { type: "autonomous_deal_machine", key: "newDealsFound", reader: "server/jobs/founderWeeklyDigest.ts",
    note: "The founder weekly digest sums result->>'newDealsFound' across the week's runs." },
  { type: "autonomous_deal_machine", key: "perOrgFeedstock", reader: "server/routes-today-overnight-matches.ts",
    readVia: { file: "server/services/overnightMatches.ts", symbol: "overnightMatchesForOrg" },
    note: "GET /api/today/overnight-matches selects the latest run row and hands its result to overnightMatchesForOrg, the per-org fence, which reads only the caller's own perOrgFeedstock slice; the Today panel renders it (#1469)." },
];

/** Run-result keys nobody reads. Same ratchet discipline as JOB_OUTPUT_DEBT. */
const RUN_RESULT_DEBT: RunResultDebt[] = [
  { type: "autonomous_deal_machine", key: "hotDealsFound", reason: "Run telemetry: platform-wide hot-deal count, read by no digest or panel." },
  { type: "autonomous_deal_machine", key: "leadsAutoEnrolled", reason: "Run telemetry: platform-wide auto-enrolment count, read by no digest or panel." },
  { type: "autonomous_deal_machine", key: "followUpsScheduled", reason: "Run telemetry: platform-wide follow-up count, read by no digest or panel." },
  { type: "autonomous_deal_machine", key: "orgsProcessed", reason: "Run telemetry: how many orgs the machine served — read by nothing, so a run that silently skipped every org looks like any other." },
  { type: "autonomous_deal_machine", key: "orgsFailed", reason: "Run telemetry: per-run org failure count — read by nothing; partial failures are invisible to the founder." },
  { type: "autonomous_deal_machine", key: "durationMs", reason: "Run telemetry: run duration, read by nothing." },
  { type: "county_assessor_ingest", key: "*", reason: "The ingest summary (counties, rows, failures) is stored opaque and read by nothing." },
  { type: "feature_engineering", key: "totalProcessed", reason: "Run telemetry, read by nothing." },
  { type: "feature_engineering", key: "totalFailed", reason: "Run telemetry: feature-engineering failures, read by nothing." },
  { type: "land_credit_score_recalculation", key: "totalChecked", reason: "Run telemetry, read by nothing." },
  { type: "land_credit_score_recalculation", key: "totalRecalculated", reason: "Run telemetry, read by nothing." },
  { type: "land_credit_score_recalculation", key: "totalDropped", reason: "Run telemetry: scores dropped this run — read by nothing." },
  { type: "land_credit_score_recalculation", key: "totalFailed", reason: "Run telemetry: recalculation failures — read by nothing." },
];
const RUN_RESULT_DEBT_BASELINE = 13;

/**
 * Jobs with no output by design: purges and infrastructure reconfiguration.
 * Verified against each `symbol`'s body by the test (destructive shape, no
 * recording shape) — a job that starts writing rows cannot stay here.
 */
const JOB_NO_OUTPUT: JobNoOutput[] = [
  { job: "idempotency_cache_cleanup", writer: "server/middleware/idempotency.ts", symbol: "_runIdempotencyMemSweep", effect: "purge",
    reason: "Evicts expired entries from the in-memory idempotency cache; the eviction is the whole effect." },
  { job: "clean_expired_job_locks", writer: "server/storage/platformOpsRepo.ts", symbol: "cleanExpiredJobLocks", effect: "purge",
    reason: "Deletes expired job_locks rows so crashed holders cannot wedge a job." },
  { job: "clean_borrower_sessions", writer: "server/storage/platformOpsRepo.ts", symbol: "cleanExpiredBorrowerSessions", effect: "purge",
    reason: "Deletes expired borrower portal sessions." },
  { job: "data_retention", writer: "server/jobs/dataRetention.ts", symbol: "runDataRetention", effect: "purge",
    reason: "Applies the retention schedule (DELETE of rows past their window); failures already reach jobSupervisor." },
  { job: "archival_sweep", writer: "server/jobs/archival.ts", symbol: "runArchivalSweep", effect: "purge",
    reason: "Moves cold rows to R2 parquet and deletes them from primary; the archive is a recovery copy, not a product surface." },
  { job: "fly_night_mode", writer: "scripts/fly-night-mode.ts", symbol: "setMinMachines", effect: "infra",
    reason: "Scales Fly min_machines between day and night; the machine count is the effect." },
];

/**
 * The register, as one export: a test-only index (see the header). One
 * export keeps the reachability ratchet's allowlist to a single entry.
 */
export const JOB_OUTPUT_REGISTER = {
  readers: JOB_OUTPUT_READERS,
  debt: JOB_OUTPUT_DEBT,
  debtBaseline: JOB_OUTPUT_DEBT_BASELINE,
  noOutput: JOB_NO_OUTPUT,
  runResultReaders: RUN_RESULT_READERS,
  runResultDebt: RUN_RESULT_DEBT,
  runResultDebtBaseline: RUN_RESULT_DEBT_BASELINE,
} as const;
