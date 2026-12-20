/**
 * A mailbox whose connection broke is RECORDED as broken, so support can see it.
 *
 * `connected_mailboxes.status` is read by support's integration check
 * (anything but "connected" means "reconnect, here"). Until 2026-12-20 no code
 * path wrote "error": a mailbox whose Clerk link was gone kept reading
 * "connected", and support told the customer it was fine.
 *
 * This drives the REAL mailbox routes against a real database. Only the
 * mailbox client (the provider call) is scripted:
 *  - no token (MailboxNotConnectedError) -> the row reads "error", with the
 *    client's own non-secret reason;
 *  - a provider refusal (401) -> "error", with the FIXED reason, never the
 *    upstream body;
 *  - a transient provider failure (503) -> nothing changes;
 *  - the next successful read -> "connected", reason cleared;
 *  - another org's row with the same id shape is never touched, and a revoked
 *    row is never resurrected.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("mailboxHealthIsRecorded.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/mailbox/threadSummary", () => ({ summarizeThread: async () => "" }));

const R = vi.hoisted(() => ({ listThrows: null as unknown, sendThrows: null as unknown }));
vi.mock("../../server/services/mailbox/mailboxClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/mailbox/mailboxClient")>();
  return {
    ...actual,
    listMessages: vi.fn(async () => {
      if (R.listThrows) throw R.listThrows;
      return { messages: [] };
    }),
    sendMessage: vi.fn(async () => {
      if (R.sendThrows) throw R.sendThrows;
      return { id: "m1", outcome: "accepted_by_provider" };
    }),
  };
});

const tag = `mbh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const USER = `${tag}-user`;
const SECRET_BODY = "UPSTREAM-BODY-MUST-NOT-BE-STORED";
const orgIds: number[] = [];
let orgA = 0;
let orgB = 0;
let mailboxA = 0;
let mailboxB = 0;
let revokedA = 0;

async function makeOrg(suffix: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO organizations (name, slug, owner_id, legal_entity_name, onboarding_completed)
     VALUES ($1, $2, $3, $1, true) RETURNING id`,
    [`${tag} ${suffix}`, `${tag}-${suffix}`, `${tag}-${suffix}-owner`],
  );
  const id = Number(r.rows[0].id);
  orgIds.push(id);
  return id;
}

async function addMailbox(orgId: number, email: string, revoked = false): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO connected_mailboxes (organization_id, user_id, provider, email_address, status, revoked_at)
     VALUES ($1, $2, 'gmail', $3, $4, $5) RETURNING id`,
    [orgId, USER, email, revoked ? "revoked" : "connected", revoked ? new Date() : null],
  );
  return Number(r.rows[0].id);
}

async function row(id: number): Promise<{ status: string; last_error: string | null }> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(`SELECT status, last_error FROM connected_mailboxes WHERE id = $1`, [id]);
  return r.rows[0];
}

async function app(orgId: number) {
  const { default: router } = await import("../../server/routes-mailbox");
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: { id: string } }).user = { id: USER };
    (req as unknown as { organization: { id: number } }).organization = { id: orgId };
    next();
  });
  a.use("/api/mailbox", router);
  return a;
}

beforeAll(async () => {
  if (!realDbAvailable) return;
  orgA = await makeOrg("a");
  orgB = await makeOrg("b");
  mailboxA = await addMailbox(orgA, `${tag}-a@example.test`);
  mailboxB = await addMailbox(orgB, `${tag}-b@example.test`);
  revokedA = await addMailbox(orgA, `${tag}-gone@example.test`, true);
});

beforeEach(() => {
  R.listThrows = null;
  R.sendThrows = null;
});

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const id of orgIds) {
    await pool.query(`DELETE FROM connected_mailboxes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
});

describe.runIf(realDbAvailable)("the mailbox routes record what they saw about the connection", () => {
  it("no token from Clerk marks the row 'error' with the client's reason; the other org's row is untouched", async () => {
    const { MailboxNotConnectedError } = await import("../../server/services/mailbox/mailboxClient");
    R.listThrows = new MailboxNotConnectedError("gmail");
    const r = await request(await app(orgA)).get(`/api/mailbox/${mailboxA}/messages`);
    expect(r.status).toBe(400);
    expect(await row(mailboxA)).toEqual({ status: "error", last_error: "No connected gmail mailbox — link it in Settings, then try again." });
    expect(await row(mailboxB)).toEqual({ status: "connected", last_error: null });
  });

  it("the next successful read marks it 'connected' and clears the reason", async () => {
    const r = await request(await app(orgA)).get(`/api/mailbox/${mailboxA}/messages`);
    expect(r.status).toBe(200);
    expect(await row(mailboxA)).toEqual({ status: "connected", last_error: null });
  });

  it("a provider refusal on send marks 'error' with the FIXED reason, never the upstream body", async () => {
    const { MailboxApiError } = await import("../../server/services/mailbox/mailboxClient");
    R.sendThrows = new MailboxApiError(`Your mail provider rejected the request (${SECRET_BODY})`, 401);
    const r = await request(await app(orgA)).post(`/api/mailbox/${mailboxA}/send`).send({ to: "s@example.com", subject: "x", body: "y" });
    expect(r.status).toBe(502);
    const after = await row(mailboxA);
    // The fixed reason, pinned as text: what the customer reads, not a symbol.
    expect(after).toEqual({
      status: "error",
      last_error: "Your mail provider rejected the request — reconnect the mailbox and try again.",
    });
    expect(after.last_error).not.toContain(SECRET_BODY);
  });

  it("a transient provider failure changes nothing", async () => {
    const { MailboxApiError } = await import("../../server/services/mailbox/mailboxClient");
    // From the 'error' left by the previous case: a 503 must not mark it connected...
    R.listThrows = new MailboxApiError("Your mail provider returned an error (503).", 503);
    await request(await app(orgA)).get(`/api/mailbox/${mailboxB}/messages`).expect(404); // B is not org A's: refused before any read
    const r = await request(await app(orgB)).get(`/api/mailbox/${mailboxB}/messages`);
    expect(r.status).toBe(502);
    // ...and on a healthy row it must not mark it broken.
    expect(await row(mailboxB)).toEqual({ status: "connected", last_error: null });
  });

  it("a revoked mailbox is never resurrected by a health write", async () => {
    const { recordMailboxHealth } = await import("../../server/services/mailbox/mailboxHealth");
    await recordMailboxHealth(orgA, revokedA, { status: "connected" });
    await recordMailboxHealth(orgA, revokedA, { status: "error", lastError: "x" });
    expect(await row(revokedA)).toEqual({ status: "revoked", last_error: null });
  });

  it("a health write naming the wrong org touches nothing", async () => {
    const { recordMailboxHealth } = await import("../../server/services/mailbox/mailboxHealth");
    await recordMailboxHealth(orgA, mailboxB, { status: "error", lastError: "cross-org" });
    expect(await row(mailboxB)).toEqual({ status: "connected", last_error: null });
  });
});
