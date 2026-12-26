/**
 * An account notice arrives with its text.
 *
 * The alert email's callers hand over their words as `alertMessage` (beside
 * `alertTitle`), and the template read `message`. So a notice arrived as a
 * headline and a button with nothing between them. Nothing failed: the data is
 * an open record, the send succeeded, and the gap only shows in the inbox.
 *
 * These run the REAL senders and the REAL template, and stop at sendEmail —
 * the last step before the provider — so a caller and the template that stop
 * agreeing on a name again fail here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The last test reads every server file.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const user = { id: "u-1", email: "owner@example.test" };
const now = new Date("2026-12-26T12:00:00.000Z");

const h = vi.hoisted(() => ({ rows: [] as unknown[][], clerkEmail: "" }));

// Every read or write chain ends in the next queued result.
vi.mock("../../server/db", () => {
  const chain = (): any =>
    new Proxy(() => undefined, {
      get: (_t, key) => (key === "then" ? (ok: (v: unknown) => void) => ok(h.rows.shift() ?? []) : () => chain()),
      apply: () => chain(),
    });
  return { db: { select: chain, insert: chain, update: chain } };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/auditEventsChain", () => ({ chainAndInsertAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@clerk/express", () => ({
  clerkClient: {
    users: {
      getUser: async () => ({ primaryEmailAddressId: "e", emailAddresses: [{ id: "e", emailAddress: h.clerkEmail }] }),
    },
  },
}));

import { emailService } from "../../server/services/emailService";
import { recordAndAlertIfNew } from "../../server/services/loginAnomalyDetector";
import { detectAndAlertEmailChange } from "../../server/services/emailChangeDetector";

let sent: Array<{ to: string; subject: string; html: string }>;

beforeEach(() => {
  h.rows = [];
  sent = [];
  vi.spyOn(emailService, "sendEmail").mockImplementation(async (o: any) => {
    sent.push(o);
    return { success: true, attempts: 1 } as any;
  });
});
afterEach(() => vi.restoreAllMocks());

/** What the reader sees between the headline and the button. */
const paragraphs = (html: string) => Array.from(html.matchAll(/<p>([\s\S]*?)<\/p>/g)).map((m) => m[1]);

describe("account notices carry their text", () => {
  it("a new sign-in notice says when, where and on what device, and what to do", async () => {
    h.rows = [
      [{ id: 1, firstSeenAt: now, lastSeenAt: now, sessionCount: 1, notifiedAt: null }],
      [{ c: 2 }],
      [user],
    ];
    await recordAndAlertIfNew({ userId: user.id, sessionId: "s-1", ip: "203.0.113.9", userAgent: "Mozilla/5.0 (Macintosh) Firefox/130.0", headers: {} } as any);

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(user.email);
    const text = paragraphs(sent[0].html);
    expect(text[0]).toMatch(/A new sign-in to your .* account just happened/);
    expect(text[1]).toMatch(/^When: .*<br>Where: .*203\.0\.113\.9\)<br>Device: \S/);
    expect(text.some((p) => /If this was you, no action needed/.test(p))).toBe(true);
    expect(text.some((p) => /sign out everywhere and change your password/.test(p))).toBe(true);
  });

  it("an email change tells the old address and the new one what changed", async () => {
    h.clerkEmail = "new@example.test";
    h.rows = [[user]];
    await detectAndAlertEmailChange({ userId: user.id, clerkUserId: "c-1", sessionId: "s-2" } as any);

    expect(sent.map((m) => m.to).sort()).toEqual(["new@example.test", "owner@example.test"]);
    for (const mail of sent) {
      const text = paragraphs(mail.html).join("\n");
      expect(text).toContain("Old email: owner@example.test<br>New email: new@example.test");
      expect(text).toMatch(/sign in immediately/);
    }
  });

  it("the words are shown as text, not read as markup", async () => {
    await emailService.sendTransactionalEmail("alert", {
      to: user.email,
      templateData: { alertTitle: "T", alertMessage: "Device: <b>X</b> & co\nsecond line\n\nnew paragraph" },
    });
    expect(paragraphs(sent[0].html)).toEqual(["Device: &lt;b&gt;X&lt;/b&gt; &amp; co<br>second line", "new paragraph"]);
  });

  it("every sender of an alert hands its words over under the name the template reads", () => {
    const root = path.join(__dirname, "../../server");
    const senders: string[] = [];
    const wordless: string[] = [];
    for (const entry of fs.readdirSync(root, { recursive: true }) as string[]) {
      if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
      const source = fs.readFileSync(path.join(root, entry), "utf8");
      for (const call of source.matchAll(/sendTransactionalEmail\(\s*["']alert["'][\s\S]*?\n\s*\}\);/g)) {
        senders.push(entry);
        if (!/\balertMessage\b/.test(call[0])) wordless.push(entry);
      }
    }
    expect(senders.length).toBeGreaterThanOrEqual(3);
    expect(wordless).toEqual([]);
  });
});
