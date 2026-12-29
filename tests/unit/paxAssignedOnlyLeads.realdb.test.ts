/**
 * A person limited to the leads assigned to them is limited through Pax too —
 * every Pax tool, run for real, as that person.
 *
 * The defect: `executeTool` checked a caller's role but never WHICH leads they
 * may see. A VA with their own leads asked Pax for all of them, with phone
 * numbers and notes, and could change any lead by its number.
 *
 * Population: every tool in `toolDefinitions`, taken from the module at run
 * time. Each is called with arguments built from its own schema that point at a
 * lead assigned to SOMEONE ELSE (and at the note, buyer, match, blast, inbox
 * message and activity that hang off it), as three restricted people: a VA, a
 * member and an admin with the assigned-only switch on (the last two hold the
 * finance and audit scopes a VA lacks, so those tools really run). No result
 * may hold any of that lead's text, and the lead must not change.
 *
 * Vacuity: the owner runs the same calls, and every tool classed as a narrowed
 * read must show the lead's text to the owner — so a tool that stopped reading
 * leads here, or a seed that stopped reaching it, fails instead of passing.
 *
 * AI and network calls are stubbed; nothing is sent and no model is asked.
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("paxAssignedOnlyLeads");

const H = vi.hoisted(() => ({ modelSaw: [] as string[], modelReplies: [] as unknown[] }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/aiSpendGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/aiSpendGuard")>()),
  assertAiSpendAllowed: async () => undefined,
  meteredChatCompletion: async (_client: unknown, request: { messages: unknown }) => {
    H.modelSaw.push(JSON.stringify(request.messages));
    return H.modelReplies.shift() ?? { choices: [{ message: { content: "A draft." } }] };
  },
}));
vi.mock("../../server/services/aiRouter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/aiRouter")>()),
  selectProviderAndModel: () => ({ client: {}, model: "stub", provider: "stub" }),
}));
vi.mock("../../server/services/parcel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/parcel")>()),
  lookupParcelByAPN: async () => ({ found: false, error: "stub" }),
}));
vi.mock("../../server/services/aiOfferService", () => ({
  generateOfferSuggestions: async () => ({ success: false, error: "stub" }),
  generateOfferLetter: async () => ({ success: true, letter: "A letter.", subject: "An offer" }),
}));
vi.mock("../../server/services/comps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/comps")>()),
  getComparableProperties: async () => ({ success: true, comps: [], marketAnalysis: null }),
}));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: { enrichByCoordinates: async () => ({}) } }));
vi.mock("../../server/services/browserAutomation", () => ({
  browseWeb: async () => ({ success: false, url: "", title: "", content: "", links: [], tables: [], error: "stub" }),
}));
// Filing a real ticket would start the founder alert; its text is the caller's own words either way.
vi.mock("../../server/ai/supportAgent", () => ({ createSupportTicket: async () => ({ id: 1, status: "open" }) }));
vi.mock("../../server/services/supportNotifications", () => ({ notifyFounderOfTicket: async () => undefined }));

const tag = `pax-assigned-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
/** Appears in the other member's lead, and in the rows that hang off it, and nowhere else. */
const SECRET = `Zsecret${Math.random().toString(36).slice(2, 10)}`;
const SECRET_PHONE = "5205550177";
const SECRET_EMAIL = `${SECRET.toLowerCase()}@elsewhere.test`;
const describeReal = realDbAvailable ? describe : describe.skip;

type Person = "va" | "member" | "admin";
const PEOPLE: Person[] = ["va", "member", "admin"];

describeReal("Pax, for a person limited to their assigned leads (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let tools: typeof import("../../server/ai/tools");
  let rules: typeof import("../../server/ai/paxLeadScope");
  let storage: typeof import("../../server/storage").storage;
  let org: import("../../shared/schema").Organization;
  const ownerId = `${tag}-owner`;
  const userOf = (p: Person) => `${tag}-${p}`;
  const mine = {} as Record<Person, number>;
  let secretLead = 0;
  let unassignedLead = 0;
  const ids = { property: 0, deal: 0, note: 0, recipient: "" };
  let before: unknown;

  const insert = async (table: any, values: Record<string, unknown>) => {
    const rows = (await db.insert(table).values(values as never).returning()) as unknown[];
    return rows[0] as any;
  };
  const leadRow = async (id: number) => (await db.select().from(schema.leads).where(orm.eq(schema.leads.id, id)))[0];

  beforeAll(async () => {
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY ??= "stub-key";
    orm = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    tools = await import("../../server/ai/tools");
    rules = await import("../../server/ai/paxLeadScope");

    org = await insert(schema.organizations, { name: tag, slug: tag, ownerId });
    const organizationId = org.id;
    const member = (userId: string, role: string, viewOnlyAssignedLeads: boolean | null) =>
      insert(schema.teamMembers, { organizationId, userId, role, isActive: true, viewOnlyAssignedLeads });
    await member(ownerId, "owner", null);
    const other = await member(`${tag}-other`, "member", null);
    // A VA is restricted by the role's default; the others by the owner's switch.
    const team = {
      va: await member(userOf("va"), "va", null),
      member: await member(userOf("member"), "member", true),
      admin: await member(userOf("admin"), "admin", true),
    };
    const old = new Date(Date.now() - 90 * 86_400_000);
    const lead = (v: Record<string, unknown>) =>
      insert(schema.leads, { organizationId, status: "new", type: "seller", county: "Cochise", state: "AZ", lastContactedAt: old, ...v });
    for (const p of PEOPLE) mine[p] = (await lead({ firstName: "Mine", lastName: p, assignedTo: team[p].id })).id;
    const secretFields = { firstName: SECRET, lastName: "Owner", email: SECRET_EMAIL, phone: SECRET_PHONE, notes: `${SECRET} will take less` };
    secretLead = (await lead({ ...secretFields, assignedTo: other.id })).id;
    unassignedLead = (await lead({ ...secretFields, email: null, phone: null, assignedTo: null })).id;

    const property = await insert(schema.properties, {
      organizationId, apn: `${tag}-1`, county: "Cochise", state: "AZ", sizeAcres: "10", status: "under_contract", sellerId: secretLead, marketValue: "20000",
    });
    ids.property = property.id;
    ids.deal = (await insert(schema.deals, { organizationId, propertyId: property.id, type: "disposition", status: "negotiating", offerAmount: "5000" })).id;
    ids.note = (await insert(schema.notes, {
      organizationId, propertyId: property.id, borrowerId: secretLead, originalPrincipal: "10000", currentBalance: "9000", interestRate: "9",
      termMonths: 60, monthlyPayment: "200", startDate: old, firstPaymentDate: old, nextPaymentDate: new Date(), status: "active", atrExemptionCode: "legacy",
    })).id;
    const buyer = await insert(schema.buyerProfiles, { organizationId, leadId: secretLead, isActive: true });
    await insert(schema.buyerPropertyMatches, { organizationId, buyerProfileId: buyer.id, propertyId: property.id, matchScore: 90 });
    const blast = await insert(schema.buyerBlasts, { organizationId, propertyId: property.id, subject: "A parcel" });
    ids.recipient = (await insert(schema.buyerBlastRecipients, { organizationId, blastId: blast.id, buyerProfileId: buyer.id, status: "sent" })).id;
    await insert(schema.inboxMessages, {
      organizationId, leadId: secretLead, senderEmail: SECRET_EMAIL, senderName: SECRET, recipientEmail: "in@acre.test", subject: "Re", bodyText: `${SECRET} says yes`,
    });
    const conversation = await insert(schema.conversations, { organizationId, leadId: secretLead, channel: "sms" });
    await insert(schema.messages, { organizationId, conversationId: conversation.id, direction: "inbound", sender: "lead", content: `${SECRET} texted` });
    await insert(schema.activityLog, {
      organizationId, action: "created", entityType: "lead", entityId: secretLead, description: `Lead ${SECRET} Owner created`, userId: ownerId,
    });
    before = await leadRow(secretLead);
  }, 60_000);

  afterAll(async () => {
    if (org) await deleteOrgRows(db, [org.id]);
  }, 60_000);

  /** Arguments that point at the other member's lead, for the fields a tool declares. */
  const pointer = (): Record<string, unknown> => ({
    lead_id: secretLead, leadId: secretLead, leadIds: [secretLead], lead_ids: [secretLead],
    deal_id: ids.deal, dealId: ids.deal, property_id: ids.property, propertyId: ids.property, parcel_id: ids.property,
    note_id: ids.note, noteId: ids.note, entityType: "lead", entity_type: "lead", entityId: secretLead, entity_id: secretLead,
    attach_to: { kind: "lead", id: secretLead }, recipient_id: ids.recipient, response_notes: "said yes", offerAmount: 4000, offer_amount: 4000,
    to: SECRET_EMAIL, message: "Hello", subject: "Hello", body: "Hello", title: "Call", note: "Call", notes: "seen", query: "land", site: "https://county.test",
    url: "https://county.test", prompt: "x", details: "x", fact: "x", apn: "1-1", county: "Cochise", state: "AZ", sizeAcres: 1, first_name: "New", last_name: "Person",
    type: "acquisition", messageType: "email", followUpDate: "2027-01-02", due_date: "2027-01-02", buyer_name: "A Buyer", document_text: "APN: 123-456-789",
    include_inactive: true, days: 30, daysSinceContact: 14, limit: 50, channel: "email", recipients: 1, topic: "exports",
  });
  const argsFor = (name: string): Record<string, unknown> => {
    const def = (tools.toolDefinitions as Record<string, { parameters?: { properties?: Record<string, any>; required?: readonly string[] } }>)[name];
    const from = pointer();
    const out: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(def.parameters?.properties ?? {})) {
      const required = def.parameters?.required?.includes(key) ?? false;
      if (spec?.enum && !(key in from && spec.enum.includes(from[key]))) {
        if (required) out[key] = spec.enum.includes("dead") ? "dead" : spec.enum[0];
      } else if (key in from) out[key] = from[key];
      else if (required) out[key] = spec?.type === "number" || spec?.type === "integer" ? 1 : spec?.type === "array" ? [] : "x";
    }
    return out;
  };
  const run = (name: string, userId: string, args = argsFor(name)) => tools.executeTool(name, args, org, { userId, turnId: `${tag}-${name}` });
  // `spawn_subagent` starts a whole second turn; each tool that turn runs comes
  // back through executeTool as the same person (paxSubagentActsForItsSpawner).
  const TOOLS = () => Object.keys(tools.toolDefinitions).filter((n) => n !== "spawn_subagent");
  const holdsSecret = (v: unknown) => {
    const text = JSON.stringify(v).toLowerCase();
    return text.includes(SECRET.toLowerCase()) || text.includes(SECRET_PHONE);
  };

  it("the owner sees the lead through every tool classed as a narrowed read (vacuity)", async () => {
    const reads = Object.entries(rules.PAX_LEAD_RULES).filter(([, r]) => r.kind === "scoped" && r.narrowsRead).map(([n]) => n);
    expect(reads.length).toBeGreaterThanOrEqual(12);
    const blind: string[] = [];
    // Two of them answer in counts, and one is a write; the cases below cover those.
    for (const name of reads.filter((n) => !["get_pipeline_summary", "record_buyer_blast_response"].includes(n))) {
      const r = await run(name, ownerId);
      if (!r.success || !holdsSecret(r.data)) blind.push(`${name}: ${JSON.stringify(r).slice(0, 200)}`);
    }
    expect(blind).toEqual([]);
    for (const name of ["get_lead_details", "draft_outreach_message"]) expect(holdsSecret(await run(name, ownerId)), name).toBe(true);
  }, 60_000);

  it.each(PEOPLE)("no tool shows a restricted %s another member's lead, or changes it", async (person) => {
    H.modelSaw.length = 0;
    const names = TOOLS();
    expect(names.length).toBeGreaterThanOrEqual(122);
    const leaks: string[] = [];
    let answered = 0;
    for (const name of names) {
      const r = await run(name, userOf(person));
      if (r.success) answered++;
      if (holdsSecret(r)) leaks.push(name);
    }
    expect(leaks).toEqual([]);
    // Drafting tools put what they read in front of a model.
    expect(H.modelSaw.filter(holdsSecret)).toEqual([]);
    // The sweep really ran tools rather than being refused at the door.
    expect(answered).toBeGreaterThan(person === "va" ? 25 : 45);
    expect(await leadRow(secretLead)).toEqual(before);
    const asks = await db.select().from(schema.pendingActions).where(orm.eq(schema.pendingActions.organizationId, org.id));
    expect(asks.filter((a) => JSON.stringify(a.args).includes(`:${secretLead}`) && a.toolName.startsWith("send_"))).toEqual([]);
    const tasks = await db.select().from(schema.tasks).where(orm.and(orm.eq(schema.tasks.organizationId, org.id), orm.eq(schema.tasks.entityType, "lead")));
    expect(tasks.filter((t) => t.entityId === secretLead)).toEqual([]);
    // Since 2026-12-28 a lead they had Pax add is theirs. Put away, so the next case counts the one they started with.
    const { assignedTo } = await leadRow(mine[person]);
    const added = await db.update(schema.leads).set({ deletedAt: new Date() })
      .where(orm.and(orm.eq(schema.leads.assignedTo, assignedTo!), orm.ne(schema.leads.id, mine[person]))).returning();
    expect(added).toHaveLength(1);
  }, 180_000);

  it.each(PEOPLE)("a restricted %s still works with their own leads, and is told what a count covers", async (person) => {
    const u = userOf(person);
    const list = await run("get_leads", u, {});
    expect((list.data as Array<{ id: number }>).map((l) => l.id)).toEqual([mine[person]]);
    expect(list).toMatchObject({ matchingTotal: 1, coverage: expect.stringContaining("Covers only the leads assigned to the person asking") });
    expect((await run("get_pipeline_summary", u, {})).data).toMatchObject({ totalLeads: 1 });
    expect((await run("get_stale_leads", u, {})).data).toMatchObject({ staleCount: 1, listed: 1 });
    expect((await run("get_dashboard_stats", u, {})).data).toMatchObject({ totalLeads: 1 });
    expect((await run("get_system_context", u, {})).data).toMatchObject({ raw: { modules: { leads: { totalCount: 1 } }, alerts: { newLeads: 1 } } });
    expect((await run("get_lead_details", u, { lead_id: mine[person] })).data).toMatchObject({ id: mine[person] });
    const changed = await run("update_lead_status", u, { lead_id: mine[person], status: "contacted" });
    // Whatever the state machine allows from "new", it is not "no such lead".
    expect(JSON.stringify(changed)).not.toContain("No lead with that number");
    // The narrowed context was not cached for the next person.
    const owners = await run("get_system_context", ownerId, {});
    expect((owners.data as any).raw.modules.leads.totalCount).toBeGreaterThanOrEqual(5);
    expect(owners).not.toHaveProperty("coverage");
  });

  it("another member's lead, an unassigned lead and a lead that does not exist get the same answer", async () => {
    const calls: Array<[string, (id: unknown) => Record<string, unknown>]> = [
      ["get_lead_details", (id) => ({ lead_id: id })],
      ["update_lead_status", (id) => ({ lead_id: id, status: "dead" })],
      ["draft_outreach_message", (id) => ({ leadId: id, messageType: "sms" })],
      ["schedule_follow_up", (id) => ({ entityType: "lead", entityId: id, followUpDate: "2027-01-02", note: "Call" })],
      ["send_email", (id) => ({ lead_id: id, subject: "Hi", message: "Hi" })],
      ["send_sms", (id) => ({ lead_id: id, message: "Hi" })],
    ];
    for (const [name, args] of calls) {
      const missing = await run(name, userOf("va"), args(2_000_000_000));
      expect(missing.error, name).toContain("No lead with that number is in this account");
      for (const id of [secretLead, unassignedLead, String(secretLead), `0x${secretLead.toString(16)}`, ` ${secretLead}`]) {
        expect(await run(name, userOf("va"), args(id)), `${name} ${id}`).toEqual(missing);
      }
    }
  });

  it("a send to another member's lead by raw address is refused, before and after a tap", async () => {
    const sends: Array<[string, Record<string, unknown>]> = [
      ["send_email", { email: SECRET_EMAIL.toUpperCase(), subject: "Hi", message: "Hi" }],
      ["send_sms", { phone_number: "(520) 555-0177", message: "Hi" }],
      ["send_gmail", { to: `Them <${SECRET_EMAIL}>`, subject: "Hi", body: "Hi" }],
    ];
    for (const [name, args] of sends) {
      for (const trustedApproval of [false, true]) {
        const r = await tools.executeTool(name, args, org, { userId: userOf("va"), trustedApproval });
        expect(r.error, name).toContain("not on a lead assigned to you");
      }
      // The owner's identical call is parked for a tap, as before.
      expect((await tools.executeTool(name, args, org, { userId: ownerId })).success, name).toBe(true);
    }
    // An address on no lead is not refused by this rule.
    const free = await tools.executeTool("send_email", { email: "title@company.test", subject: "Hi", message: "Hi" }, org, { userId: userOf("va") });
    expect(free.success).toBe(true);
  });

  it("someone on no active membership sees no leads through the tools that need no permission", async () => {
    const r = await run("get_dashboard_stats", `${tag}-stranger`, {});
    expect(r.data).toMatchObject({ totalLeads: 0 });
    expect(holdsSecret(r)).toBe(false);
  });

  it("the older VA agent acts as the person who asked it", async () => {
    await storage.initializeVaAgents(org.id);
    const { vaAgentService } = await import("../../server/ai/vaService");
    const askForLeads = () => ({
      choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "get_leads", arguments: "{}" } }] } }],
    });
    for (const [user, sees] of [[ownerId, true], [userOf("va"), false]] as const) {
      H.modelSaw.length = 0;
      H.modelReplies.push(askForLeads(), { choices: [{ message: { role: "assistant", content: "ANALYSIS: done" } }] });
      const r = await vaAgentService.processAgentTask(org.id, "sales", "List my leads", user);
      expect(r.toolsUsed).toEqual(["get_leads"]);
      expect(H.modelSaw.some(holdsSecret), user).toBe(sees);
    }
    const action = (leadId: number) => ({ id: leadId, input: { leadId }, relatedLeadId: null }) as never;
    const all = [action(secretLead), action(mine.va)];
    expect(await vaAgentService.actionsInLeadScope(org, ownerId, all)).toHaveLength(2);
    expect((await vaAgentService.actionsInLeadScope(org, userOf("va"), all)).map((a) => a.id)).toEqual([mine.va]);
  });
});
