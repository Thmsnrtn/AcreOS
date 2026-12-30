/**
 * Every message sent to a whole organization says what it is: about a record, so
 * it follows the assigned-leads rule, or carrying no lead detail, with the reason.
 *
 * The population is every CALL that can reach an organization's sockets or
 * phones, found by parsing server/ (a parse never reads a comment). A new send
 * fails here until it is classed, and so does a changed payload on one classed
 * as carrying no lead detail: the payload is part of what was classed.
 * Whether a scoped send really skips the right people is proved against a real
 * database in teamMessagesFollowLeadScope.realdb.test.ts.
 */
import fs from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { listServerSources, ownerFunctionName, parseSource, rel, unwrap } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Methods that reach every socket of an organization, on any receiver (the server is also passed around untyped). */
const SOCKET_SENDS = new Set(["broadcastToOrg", "broadcastAgentEvent"]);
/** Functions that reach a whole organization and take, or need, a subject. */
const SUBJECT_SENDS = new Set(["broadcastToOrgAbout", "pushOrgEvent", "sendPushToOrg"]);
/** The senders themselves: what they pass on is classed where they are called. */
const DOORS = new Set([
  "server/websocket.ts > broadcastToOrg",
  "server/websocket.ts > broadcastAgentEvent",
  "server/services/orgBroadcast.ts > broadcastToOrgAbout",
  "server/services/orgPushFanout.ts > pushOrgEvent",
]);

interface Send {
  at: string;
  /** True when the call itself decides who gets it: a subject, or a recipient test. */
  scoped: boolean;
  payload: string;
}

const flat = (n: ts.Node | undefined, sf: ts.SourceFile) => (n ? n.getText(sf).replace(/\s+/g, " ").replace(/,(?= [}\])])/g, "") : "");

function sendsIn(file: string, text: string): Send[] {
  const sf = parseSource(file, text);
  const out: Send[] = [];
  /** A channel or a subject held in a constant is read through it; two constants of one name are not guessed between. */
  const constants = new Map<string, ts.Expression | null>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && n.parent.flags & ts.NodeFlags.Const) {
      constants.set(n.name.text, constants.has(n.name.text) ? null : unwrap(n.initializer));
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const through = (e: ts.Expression | undefined) => (e && ts.isIdentifier(e) ? (constants.get(e.text) ?? undefined) : e);
  /** A subject written out that is not "about nothing". One that cannot be read here does not count. */
  const hasSubject = (e: ts.Expression | undefined) => {
    const about = through(e);
    return !!about && ts.isObjectLiteralExpression(about) && !/["']no_record["']/.test(flat(about, sf));
  };
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    // The name of what is used: `x.name`, `x["name"]`, or a bare `name`.
    let name: string | null = null;
    if (ts.isPropertyAccessExpression(n)) name = n.name.text;
    else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) name = n.argumentExpression.text;
    else if (ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n.parent)) name = n.text;
    if (name === null || !(SOCKET_SENDS.has(name) || SUBJECT_SENDS.has(name) || name === "broadcast")) return;
    if (ts.isIdentifier(n) && !SUBJECT_SENDS.has(name)) return; // the methods are only ever reached through a receiver
    const owner = `${file} > ${ownerFunctionName(n)}`;
    if (DOORS.has(owner)) return;

    let use: ts.Node = n;
    while (ts.isParenthesizedExpression(use.parent) || ts.isNonNullExpression(use.parent) || ts.isAsExpression(use.parent)) use = use.parent;
    const call = use.parent;
    if (!ts.isCallExpression(call) || call.expression !== use) {
      // An import, an export or a declaration names it; anything else hands the sender on, unread.
      const names = ts.isImportSpecifier(call) ? !call.propertyName || call.name.text === name : ts.isFunctionDeclaration(call) || ts.isBindingElement(call);
      if (!names && name !== "broadcast") out.push({ at: `${owner} > ${name} handed on`, scoped: false, payload: flat(call, sf) });
      return;
    }
    const args = call.arguments.map(unwrap);
    if (name === "broadcast") {
      // Only a channel that is, or could be, an organization's.
      const channel = through(args[0]) ?? args[0];
      if (!channel || ts.isObjectLiteralExpression(channel)) return; // agentCommsService.broadcast({ … }): agents, not people
      const fixed = ts.isStringLiteralLike(channel) ? channel.text : ts.isTemplateExpression(channel) ? channel.head.text : null;
      if (fixed !== null && !fixed.startsWith("org:") && fixed !== "") return;
      out.push({ at: `${owner} > broadcast ${flat(args[1], sf)}`, scoped: args.length > 3, payload: flat(args[2], sf) });
    } else if (name === "broadcastToOrgAbout") {
      out.push({ at: `${owner} > ${flat(args[2], sf)}`, scoped: hasSubject(args[1]), payload: flat(args[3], sf) });
    } else if (SUBJECT_SENDS.has(name)) {
      const event = args[1];
      const field = (key: string) =>
        event && ts.isObjectLiteralExpression(event) ? event.properties.find((p) => p.name?.getText(sf) === key) : undefined;
      const about = field("about");
      const subject = about && (ts.isShorthandPropertyAssignment(about) ? about.name : ts.isPropertyAssignment(about) ? unwrap(about.initializer) : undefined);
      out.push({ at: `${owner} > push ${flat(field("family"), sf)}`, scoped: hasSubject(subject), payload: flat(event, sf) });
    } else {
      out.push({ at: `${owner} > ${flat(args[1], sf)}`, scoped: args.length > 3, payload: flat(args[2], sf) });
    }
  };
  visit(sf);
  return out;
}

/** About a record, or about more than everyone may see. How many calls; every one must decide who gets it. */
const SCOPED: Record<string, number> = {
  'server/jobs/redemptionPush.ts > runRedemptionPush > push family: "redemption_alert"': 1,
  'server/routes-comments.ts > <module> > "entity_comment"': 1,
  'server/routes-team-messaging.ts > registerTeamMessagingRoutes > "message.new"': 1,
  "server/services/approvalKernel.ts > publishNeedsYou > PAX_NEEDS_YOU_EVENT": 2,
  'server/services/borrowerMessageNotify.ts > notifyLenderOfBorrowerMessage > push family: "borrower_message"': 1,
  'server/services/connectDisputes.ts > notifyLenderOfBorrowerDispute > push family: "borrower_dispute"': 1,
  "server/services/eventMeshDrain.ts > <module> > `event_mesh:${event.eventType}`": 1,
  'server/services/financeAgent.ts > ensureLadderRung > push family: "ladder_ready"': 1,
  'server/services/notificationDispatcher.ts > dispatchPaxAskEvent > "notification"': 2,
  'server/services/notificationDispatcher.ts > sendInAppOrg > "notification"': 1,
  'server/services/paxNudges.ts > pushUrgentNudge > push family: "pax_nudge"': 1,
  "server/services/realtimeAlerts.ts > deliverToWebSocket > 'notification'": 1,
};

/** No lead detail. `payload` is the exact text that was read, so a new field in it has to be read again. */
const NO_LEAD_DETAIL: Array<{ at: string; payload: string; why: string }> = [
  {
    at: 'server/routes-team-messaging.ts > registerTeamMessagingRoutes > "presence.update"',
    payload: "{ userId, status }",
    why: "who is online or away",
  },
  {
    at: 'server/routes-team-messaging.ts > registerTeamMessagingRoutes > "channel.created"',
    payload: "{ channel }",
    why: "a new channel's name and members, before anyone has written in it",
  },
  {
    at: 'server/services/approvalKernel.ts > proposePendingAction > "pending_action.created"',
    payload: "{ id: inserted[0].id }",
    why: "a signal to read the list again; the ask is read back through the filtered route",
  },
  {
    at: "server/services/approvalKernel.ts > publishNeedsYou > PAX_NEEDS_YOU_EVENT",
    payload: "{ count }",
    why: "sent this way only when no member of the organization is limited",
  },
  {
    at: 'server/services/connectOnboardingStalls.ts > notifyLenderOfOnboardingStall > push family: "onboarding_stall"',
    payload:
      '{ family: "onboarding_stall", about: { kind: "no_record" }, title: STALL_NOTICE_TITLE, body, url: STALL_NOTICE_URL, tag: `onboarding-stall-${notice.accountId}` }',
    why: "the organization's own payment account setup",
  },
  {
    at: 'server/services/inboundEmailService.ts > processInboundEmail > "inbox.unread"',
    payload: '{ channel: "email" }',
    why: "a signal to read the inbox again; it says only that the message was an email",
  },
  {
    at: 'server/services/rental/rentMoneyBack.ts > tellLandlordOfRentDispute > push family: "rent_dispute"',
    payload:
      '{ family: "rent_dispute", about, title: notice.title, body: notice.body, url: "/rent-roll", tag: `rent-dispute-${notice.disputeId}` }',
    why: "a dispute over a rent payment: its amount and deadline, and no person's name",
  },
  {
    at: 'server/services/smsService.ts > handleIncomingSMS > "inbox.unread"',
    payload: '{ channel: "sms" }',
    why: "a signal to read the inbox again; it says only that the message was a text",
  },
  {
    at: 'server/services/kpiStreamingService.ts > broadcastKpi > broadcast "kpi.update"',
    payload: "{ orgId, ...payload }",
    why: "counts and sums over the whole organization; the payload type has no record in it",
  },
  {
    at: 'server/services/notificationDispatcher.ts > dispatchPaxAskEvent > "notification"',
    payload: "toast({ limited: !membersRead })",
    why: "sent this way only when no member is limited, or without the count when that cannot be read",
  },
];

const all: Send[] = [];
let filesRead = 0;

beforeAll(() => {
  for (const f of listServerSources()) {
    filesRead++;
    all.push(...sendsIn(rel(f), fs.readFileSync(f, "utf8")));
  }
}, REPO_SWEEP_TIMEOUT_MS);

describe("every org-wide send is classed", () => {
  it("the population is read", () => {
    expect(filesRead).toBeGreaterThan(1500);
    expect(all.length).toBeGreaterThanOrEqual(23);
    // Each door still has callers here, so no shape has quietly stopped matching.
    for (const kind of ["> push ", "> broadcast ", '"inbox.unread"', "event_mesh:"]) {
      expect(all.some((x) => x.at.includes(kind)), kind).toBe(true);
    }
  });

  it("a send that decides who gets it is in SCOPED, as many times as it is made", () => {
    const counts: Record<string, number> = {};
    for (const x of all.filter((y) => y.scoped)) counts[x.at] = (counts[x.at] ?? 0) + 1;
    expect(counts).toEqual(SCOPED);
  });

  it("a send to everyone is in NO_LEAD_DETAIL, with the payload that was read", () => {
    const line = (x: { at: string; payload: string }) => `${x.at} :: ${x.payload}`;
    expect(
      all.filter((x) => !x.scoped).map(line).sort(),
      "A send that reaches the whole organization. If it can say anything about a lead, send it with broadcastToOrgAbout or give the push its `about`; if not, add it here with the reason.",
    ).toEqual(NO_LEAD_DETAIL.map(line).sort());
    expect(NO_LEAD_DETAIL.every((x) => x.why.length > 20)).toBe(true);
  });
});

describe("canaries: each way of writing a send is read", () => {
  const read = (code: string) => sendsIn("server/canary.ts", code).map((x) => [x.at.split(" > ").slice(1).join(" > "), x.scoped]);

  it.each([
    ["a method call", 'function f() { wsServer.broadcastToOrg(1, "a", { lead }); }', [['f > "a"', false]]],
    ["with a recipient test", 'function f() { wsServer.broadcastToOrg(1, "a", { lead }, (id) => ok(id)); }', [['f > "a"', true]]],
    ["on an untyped receiver", 'class C { g() { (this.ws as any)?.broadcastToOrg(1, "a", {}); } }', [['g > "a"', false]]],
    ["by bracket", 'function f() { ws["broadcastToOrg"](1, "a", {}); }', [['f > "a"', false]]],
    ["the agent method", 'function f() { ws.broadcastAgentEvent(1, "a", {}); }', [['f > "a"', false]]],
    ["the channel by template", 'const f = () => ws.broadcast(`org:${id}`, "a", {});', [['f > broadcast "a"', false]]],
    ["the channel in a variable", 'function f(channel) { ws.broadcast(channel, "a", {}); }', [['f > broadcast "a"', false]]],
    ["the channel built from a variable", 'function f() { ws.broadcast(`${kind}:${id}`, "a", {}); }', [['f > broadcast "a"', false]]],
    ["with a subject", 'function f() { void broadcastToOrgAbout(1, { kind: "payload", data }, "a", {}); }', [['f > "a"', true]]],
    ["with a subject that says it has none", 'function f() { broadcastToOrgAbout(1, { kind: "no_record" }, "a", {}); }', [['f > "a"', false]]],
    ["a push", 'function f() { pushOrgEvent(1, { family: "x", about: { kind: "record" } }); }', [['f > push family: "x"', true]]],
    ["a push about nothing", 'function f() { pushOrgEvent(1, { family: "x", about: { kind: "no_record" } }); }', [['f > push family: "x"', false]]],
    ["a push whose subject is a constant", 'function f() { const about = { kind: "record" } as const; pushOrgEvent(1, { family: "x", about }); }', [['f > push family: "x"', true]]],
    ["a constant subject about nothing", 'function f() { const about = { kind: "no_record" } as const; pushOrgEvent(1, { family: "x", about }); }', [['f > push family: "x"', false]]],
    ["a subject that cannot be read here", 'function f(about) { broadcastToOrgAbout(1, about, "a", {}); }', [['f > "a"', false]]],
    ["a push whose event is built elsewhere", "function f() { pushOrgEvent(1, event); }", [["f > push ", false]]],
    ["a push past the shared sender", "function f() { sendPushToOrg(1, payload); }", [["f > push ", false]]],
    ["a sender handed on", "function f() { const send = ws.broadcastToOrg; }", [["f > broadcastToOrg handed on", false]]],
    ["a sender renamed on import", 'import { pushOrgEvent as p } from "./x";', [["<module> > pushOrgEvent handed on", false]]],
  ])("%s", (_what, code, expected) => expect(read(code)).toEqual(expected));

  it("a comment, a string, a plain import and another channel are not sends", () => {
    expect(read(`
      import { pushOrgEvent, broadcastToOrgAbout } from "./x";
      // ws.broadcastToOrg(1, "a", { lead });
      const doc = 'ws.broadcastToOrg(1, "a", {})';
      const channel = "founder:activity";
      function f() { ws.broadcast(channel, "a", {}); ws.broadcast(\`deal:\${id}\`, "a", {}); agents.broadcast({ body: "x" }); }
    `)).toEqual([]);
  });
});
