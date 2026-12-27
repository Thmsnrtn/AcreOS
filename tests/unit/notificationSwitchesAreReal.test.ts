/**
 * Every switch in Settings → Notifications is one a sender reads.
 *
 * The screen drew four switches for each of 23 events. For 14 of them nothing
 * in the server ever asked, so "A seller replies: email" could be on for a year
 * and send nothing, and "A closing is 3 days away" switched a tax alert.
 *
 * LIVE_NOTIFICATIONS (server/services/notificationLivePairs.ts) is what the
 * screen now draws. This reads every file under server/ with the TypeScript
 * parser, finds every place a preference is asked for, works out which event and
 * channel it asks about, and holds that set equal to the list in both
 * directions. Comments and strings are never read as code.
 *
 * The ways a preference can be asked for are ENTRY_POINTS. A sender that found
 * another way would not be seen, so the last test holds who may read the stored
 * column at all.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { listServerSources, ownerFunctionName, parseSource, rel, unwrap } from "../helpers/serverPopulation";
import { LIVE_NOTIFICATIONS } from "../../server/services/notificationLivePairs";
import { NOTIFICATION_SCHEMA, notificationPrefsService } from "../../server/services/notificationPreferences";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const CHANNELS = ["inApp", "email", "sms", "push"];

interface Source {
  file: string;
  sf: ts.SourceFile;
}
/** One place a preference is asked for: which event, which channel, and who decides to send. */
interface Asked {
  pair: string;
  file: string;
  symbol: string;
}

/**
 * How each function names its event, and the channels it asks about on the
 * caller's behalf. `null` channels: the call itself names the channel. The
 * channels of the three wrappers are checked against their own bodies below.
 */
const ENTRY_POINTS: Record<string, { event: (call: ts.CallExpression) => ts.Expression | undefined; channels: string[] | null; map?: string; wrapper?: string }> = {
  shouldNotify: { event: (c) => c.arguments[2], channels: null },
  getPushEligibility: { event: (c) => c.arguments[1], channels: ["push"] },
  notifyActiveMembersInApp: { event: (c) => c.arguments[1], channels: ["inApp"], wrapper: "server/services/orgMemberNotices.ts" },
  dispatchTeamNotice: { event: (c) => field(c.arguments[0], "eventId"), channels: ["inApp", "email"], wrapper: "server/services/notificationDispatcher.ts" },
  pushOrgEvent: { event: (c) => field(c.arguments[1], "family"), channels: ["push"], map: "ORG_PUSH_FAMILY_EVENT_ID", wrapper: "server/services/orgPushFanout.ts" },
};

function field(e: ts.Expression | undefined, name: string): ts.Expression | undefined {
  const o = e && unwrap(e);
  if (!o || !ts.isObjectLiteralExpression(o)) return undefined;
  for (const p of o.properties) if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer;
  return undefined;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

const calleeName = (c: ts.CallExpression): string | null => {
  const e = unwrap(c.expression);
  return ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
};

/** A const by name: in this file, else anywhere (they are imported by name). */
function constant(name: string, here: ts.SourceFile, all: Source[]): ts.Expression | null {
  for (const sf of [here, ...all.map((s) => s.sf)]) {
    if (sf !== here && !sf.text.includes(name)) continue;
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) if (d.name.getText(sf) === name && d.initializer) return unwrap(d.initializer);
    }
  }
  return null;
}

function mapValues(o: ts.Expression | null): Map<string, string> {
  const out = new Map<string, string>();
  if (o && ts.isObjectLiteralExpression(o)) {
    for (const p of o.properties) {
      if (ts.isPropertyAssignment(p) && ts.isStringLiteral(unwrap(p.initializer))) {
        out.set(ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(), (unwrap(p.initializer) as ts.StringLiteral).text);
      }
    }
  }
  return out;
}

/** The strings an expression can be, or null when that cannot be read off the source. */
function strings(e: ts.Expression | undefined, sf: ts.SourceFile, all: Source[]): string[] | null {
  if (!e) return null;
  const x = unwrap(e);
  if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return [x.text];
  if (ts.isIdentifier(x)) {
    // A local const first (`const preferenceId = MAP[event.type]`), then a module const.
    let scope: ts.Node | undefined = x.parent;
    while (scope && !ts.isSourceFile(scope)) {
      if (ts.isBlock(scope)) {
        for (const st of scope.statements) {
          if (!ts.isVariableStatement(st)) continue;
          for (const d of st.declarationList.declarations) if (d.name.getText(sf) === x.text && d.initializer) return strings(d.initializer, sf, all);
        }
      }
      if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText(sf) === x.text)) return null;
      scope = scope.parent;
    }
    const c = constant(x.text, sf, all);
    return c ? strings(c, c.getSourceFile(), all) : null;
  }
  if (ts.isElementAccessExpression(x) && ts.isIdentifier(x.expression)) {
    const values = [...mapValues(constant(x.expression.text, sf, all)).values()];
    return values.length > 0 ? values : null;
  }
  return null;
}

function readSenders(all: Source[]): { asked: Asked[]; unread: string[]; wrapperChannels: Record<string, string[]>; calls: Record<string, number> } {
  const asked: Asked[] = [];
  const unread: string[] = [];
  const wrapperChannels: Record<string, string[]> = {};
  const calls: Record<string, number> = {};
  for (const { file, sf } of all) {
    walk(sf, (n) => {
      if (!ts.isCallExpression(n)) return;
      const name = calleeName(n);
      const entry = name && Object.hasOwn(ENTRY_POINTS, name) ? ENTRY_POINTS[name] : null;
      if (!name || !entry) return;
      calls[name] = (calls[name] ?? 0) + 1;
      const symbol = ownerFunctionName(n);
      const channels = entry.channels ?? strings(n.arguments[3], sf, all);
      const at = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${name}`;
      if (!channels) return void unread.push(`${at}: cannot read which channel`);
      // Inside a wrapper the event is the caller's, and each caller is read in its own right.
      if (ENTRY_POINTS[symbol]?.wrapper === file) {
        wrapperChannels[symbol] = [...new Set([...(wrapperChannels[symbol] ?? []), ...channels])];
        return;
      }
      let events = strings(entry.event(n), sf, all);
      if (events && entry.map) {
        const map = mapValues(constant(entry.map, sf, all));
        events = events.every((e) => map.has(e)) ? events.map((e) => map.get(e)!) : null;
      }
      if (!events) return void unread.push(`${at}: cannot read which event`);
      for (const event of events) for (const channel of channels) asked.push({ pair: `${event} ${channel}`, file, symbol });
    });
  }
  return { asked, unread, wrapperChannels, calls };
}

const sources: Source[] = listServerSources().map((p) => ({ file: rel(p), sf: parseSource(p, fs.readFileSync(p, "utf8")) }));
const real = readSenders(sources);
const line = (a: Asked) => `${a.pair} ← ${a.file} ${a.symbol}`;
const declared = LIVE_NOTIFICATIONS.flatMap((l) => l.channels.map((c) => ({ pair: `${l.eventId} ${c}`, file: l.file, symbol: l.symbol })));
const fixture = (text: string): ReturnType<typeof readSenders> => readSenders([{ file: "server/x.ts", sf: parseSource("server/x.ts", text) }]);

describe("every notification switch does what it says", () => {
  it("the switches on the screen are exactly the pairs a sender checks, and each names that sender", () => {
    expect(real.unread).toEqual([]);
    expect([...new Set(real.asked.map(line))].sort()).toEqual(declared.map(line).sort());
  });

  it("read the whole server and every way of asking, not an empty set", () => {
    expect(sources.length).toBeGreaterThan(1500);
    expect(new Set(real.asked.map((a) => a.pair)).size).toBeGreaterThanOrEqual(20);
    for (const name of Object.keys(ENTRY_POINTS)) expect(real.calls[name] ?? 0, `no call of ${name} was found`).toBeGreaterThan(0);
  });

  it("each wrapper asks about the channels its callers are credited with", () => {
    for (const [name, entry] of Object.entries(ENTRY_POINTS)) {
      if (entry.wrapper) expect([...(real.wrapperChannels[name] ?? [])].sort(), name).toEqual([...entry.channels!].sort());
    }
  });

  it("every event a sender checks is in the schema, and the screen draws no pair twice", () => {
    const known = NOTIFICATION_SCHEMA.flatMap((c) => c.events.map((e) => e.id));
    expect(real.asked.filter((a) => !known.includes(a.pair.split(" ")[0]))).toEqual([]);
    const drawn = notificationPrefsService.getSchema().flatMap((c) => c.events.flatMap((e) => e.channels.map((ch) => `${e.id} ${ch}`)));
    expect([...drawn].sort()).toEqual(declared.map((d) => d.pair).sort());
    expect(new Set(drawn).size).toBe(drawn.length);
    expect(LIVE_NOTIFICATIONS.flatMap((l) => l.channels).every((c) => CHANNELS.includes(c))).toBe(true);
  });

  it("every named sender is called from somewhere", () => {
    const called = new Set<string>();
    for (const { sf } of sources) walk(sf, (n) => { if (ts.isCallExpression(n)) called.add(calleeName(n) ?? ""); });
    expect(LIVE_NOTIFICATIONS.map((l) => l.symbol).filter((s) => !called.has(s))).toEqual([]);
  });

  it("nobody reads the stored choices except the preferences service", () => {
    const readers = sources.filter(({ sf }) => {
      let reads = false;
      walk(sf, (n) => { if ((ts.isPropertyAccessExpression(n) && n.name.text === "notificationPrefs") || (ts.isStringLiteral(n) && n.text === "notification_prefs")) reads = true; });
      return reads;
    });
    expect(readers.map((r) => r.file)).toEqual(["server/services/notificationPreferences.ts"]);
  });

  describe("the reader itself", () => {
    it("sees a new sender nobody declared, by each way of asking", () => {
      const seen = fixture(`
        const ID = "deal.offer_sent";
        const ORG_PUSH_FAMILY_EVENT_ID = { ladder_ready: "finance.payment_missed" };
        async function one(u: string) { return prefs.shouldNotify(u, 1, ID, "sms"); }
        class A { async two() { await notifyActiveMembersInApp(1, "lead.high_intent", about, notice); } }
        const three = async () => { await dispatchTeamNotice({ orgId: 1, eventId: "campaign.send_complete", items: [] }); };
        function four() { return pushOrgEvent(1, { family: "ladder_ready", about }); }
        function five(ids: string[]) { return svc.getPushEligibility(ids, "system.ai_insight"); }
      `);
      expect(seen.unread).toEqual([]);
      expect(seen.asked.map((a) => `${a.pair} ${a.symbol}`)).toEqual([
        "deal.offer_sent sms one",
        "lead.high_intent inApp two",
        "campaign.send_complete inApp three",
        "campaign.send_complete email three",
        "finance.payment_missed push four",
        "system.ai_insight push five",
      ]);
    });

    it("does not take a comment or a string for a sender", () => {
      expect(fixture(`
        // prefs.shouldNotify(u, 1, "deal.offer_sent", "sms")
        const doc = 'notifyActiveMembersInApp(1, "lead.high_intent", about, n)';
      `).asked).toEqual([]);
    });

    it("reports a sender whose event or channel it cannot read, rather than passing over it", () => {
      expect(fixture(`function f(id: string) { return prefs.shouldNotify("u", 1, id, "sms"); }`).unread).toHaveLength(1);
      expect(fixture(`function f(ch: string) { return prefs.shouldNotify("u", 1, "lead.responded", ch); }`).unread).toHaveLength(1);
      expect(fixture(`function f(n: Notice) { return dispatchTeamNotice(n); }`).unread).toHaveLength(1);
    });
  });
});
