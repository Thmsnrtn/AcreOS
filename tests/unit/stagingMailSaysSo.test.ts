/**
 * Mail sent from staging says so in its subject.
 *
 * Staging runs the same scheduled briefings and alerts as production, to the
 * same inboxes, over test organizations. Nothing in the message said which app
 * sent it, so a test organization's plan read as real monthly revenue.
 *
 * The transport tests run the REAL emailService.sendEmail and read the subject
 * off the message handed to the provider, so a second send path that skips the
 * label fails here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../server/services/trust/ownerSuppression", async () => (await import("../helpers/ownerSuppressionAllowAll")).ownerSuppressionAllowAll);

const sent = vi.hoisted(() => ({ raw: [] as string[] }));
vi.mock("@aws-sdk/client-ses", () => ({
  SESClient: class {
    async send(cmd: { input?: { RawMessage?: { Data?: Uint8Array } } }) {
      if (cmd.input?.RawMessage?.Data) sent.raw.push(Buffer.from(cmd.input.RawMessage.Data).toString("utf8"));
      return { MessageId: "m-1" };
    }
  },
  SendEmailCommand: class { constructor(public input: unknown) {} },
  SendRawEmailCommand: class { constructor(public input: unknown) {} },
  GetSendQuotaCommand: class { constructor(public input: unknown) {} },
}));
vi.mock("../../server/storage", () => ({
  storage: new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) }),
  db: {},
}));
vi.mock("../../server/services/orgEmailIdentity", () => ({ getIdentityForSend: vi.fn().mockResolvedValue(null) }));
vi.mock("../../server/services/emailSuppressions", () => ({
  filterSuppressed: vi.fn(async (addrs: string[]) => ({ allowed: addrs, suppressed: [] })),
}));
vi.mock("../../server/services/emailWarmup", () => ({ reserveSend: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock("../../server/services/unsubscribeTokens", () => ({
  issueToken: vi.fn().mockResolvedValue("tok"),
  buildUnsubscribeUrl: vi.fn().mockReturnValue("https://example.test/u/tok"),
  buildUnsubscribeMailto: () => "unsubscribe@example.test",
}));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { emailService } from "../../server/services/emailService";
import { subjectForThisApp } from "../../server/utils/deployEnvironment";

const env = (app?: string) => ({ FLY_APP_NAME: app }) as NodeJS.ProcessEnv;

describe("the subject says which app sent it", () => {
  it("labels staging, once", () => {
    const once = subjectForThisApp("Weekly briefing", env("acreos-staging"));
    expect(once).toBe("[Staging] Weekly briefing");
    expect(subjectForThisApp(once, env("acreos-staging"))).toBe(once);
  });

  it.each(["acreos", "", undefined])("leaves the subject alone when the app is %s", (app) => {
    expect(subjectForThisApp("Weekly briefing", env(app))).toBe("Weekly briefing");
  });
});

describe("the message handed to the provider", () => {
  const subjectSent = async () => {
    const r = await emailService.sendEmail({
      to: "reader@example.test",
      subject: "Weekly briefing",
      html: "<p>hi</p>",
      purpose: "system",
    } as Parameters<typeof emailService.sendEmail>[0]);
    expect(r.success).toBe(true);
    expect(sent.raw).toHaveLength(1);
    return /^Subject: (.*)\r$/m.exec(sent.raw[0])?.[1];
  };

  beforeEach(() => {
    sent.raw.length = 0;
    vi.stubEnv("AWS_ACCESS_KEY_ID", "platform-key");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "platform-secret");
    vi.stubEnv("AWS_SES_FROM_EMAIL", "no-reply@example.test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("carries the label on staging", async () => {
    vi.stubEnv("FLY_APP_NAME", "acreos-staging");
    expect(await subjectSent()).toBe("[Staging] Weekly briefing");
  });

  it("carries the plain subject in production", async () => {
    vi.stubEnv("FLY_APP_NAME", "acreos");
    expect(await subjectSent()).toBe("Weekly briefing");
  });
});
