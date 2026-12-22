/**
 * Speech to text goes to a provider that does it, through one helper.
 *
 * Pax voice input and call-recording transcription sent their audio to the
 * platform chat provider, which has no transcription endpoint, so neither ever
 * produced a word. Voice input answered 500; a call recording was saved as
 * "[Transcription placeholder - no audio available]" at confidence 1.0.
 *
 * The real routes and services run here; the network and the database are
 * stubbed and no real key is read.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  record: {} as Record<string, unknown>,
  updates: [] as Array<Record<string, unknown>>,
  events: [] as Array<{ eventType: string }>,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
  requireFounder: (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7, subscriptionTier: "pro" };
    n();
  },
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [h.record] }) }) }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        h.updates.push(v);
        return { where: () => ({ returning: async () => [{ ...h.record, ...v }] }) };
      },
    }),
    insert: () => ({ values: async (v: { eventType: string }) => void h.events.push(v) }),
  },
  withTransaction: async () => undefined,
}));

import { transcribeAudio } from "../../server/services/audioTranscription";
import { voiceCallAIService } from "../../server/services/voiceCallAI";
import { registerAIRoutes } from "../../server/routes-ai";
import fieldScoutRouter from "../../server/routes-field-scout";

const OPENAI = "https://api.openai.com/v1/audio/transcriptions";
const RECORDING = "https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1.mp3";
const savedKeys = { openai: process.env.OPENAI_API_KEY, router: process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY };

let calls: Array<{ url: string; auth: string | null; form?: FormData }>;
let provider: () => Response;

beforeEach(() => {
  h.record = { id: 9, organizationId: 7, duration: 30, transcriptRaw: null, audioUrl: RECORDING };
  h.updates = [];
  h.events = [];
  calls = [];
  provider = () => Response.json({ text: "Hello there", duration: 4.2, segments: [{ text: "Hello", start: 0, end: 1, avg_logprob: 0 }, { text: "there", start: 1, end: 2 }] });
  process.env.OPENAI_API_KEY = "test-transcription-key";
  // Present on purpose: the chat provider's key must not make voice "work".
  process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY = "test-chat-key";
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization"), form: init?.body instanceof FormData ? init.body : undefined });
    if (url === RECORDING) return new Response(new Uint8Array([1, 2, 3]));
    if (url === OPENAI) return provider();
    return new Response("not found", { status: 404 });
  }));
});
afterAll(() => {
  vi.unstubAllGlobals();
  for (const [name, value] of [["OPENAI_API_KEY", savedKeys.openai], ["AI_INTEGRATIONS_OPENROUTER_API_KEY", savedKeys.router]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const app = express();
registerAIRoutes(app);
app.use("/field", (req, _res, next) => {
  (req as unknown as { organization: unknown }).organization = { id: 7 };
  next();
}, fieldScoutRouter);
const speak = (path: string) => request(app).post(path).attach("audio", Buffer.from([1, 2, 3]), { filename: "recording.mp4", contentType: "audio/mp4" });

describe("the helper", () => {
  it("sends the audio, under its own name, to the transcription provider", async () => {
    await transcribeAudio({ data: Buffer.from([1, 2, 3]), filename: "a.mp4", mimeType: "audio/mp4" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: OPENAI, auth: "Bearer test-transcription-key" });
    const file = calls[0].form?.get("file") as File;
    expect(file.name).toBe("a.mp4");
    expect(file.type).toBe("audio/mp4");
    expect(file.size).toBe(3);
  });

  it("without its key it refuses and sends nothing", async () => {
    delete process.env.OPENAI_API_KEY;
    await expect(transcribeAudio({ data: Buffer.from([1]), filename: "a.mp3", mimeType: "audio/mpeg" })).rejects.toThrow(/not configured/);
    expect(calls).toEqual([]);
  });
});

describe("Pax voice input", () => {
  it("returns the words", async () => {
    expect((await request(app).get("/api/ai/voice-input")).body).toEqual({ available: true });
    const res = await speak("/api/ai/voice/transcribe");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ transcript: "Hello there" });
    expect(calls.map((c) => c.url)).toEqual([OPENAI]);
  });

  it("with no transcription key: not offered, and a 503 that says so", async () => {
    delete process.env.OPENAI_API_KEY;
    expect((await request(app).get("/api/ai/voice-input")).body).toEqual({ available: false });
    const res = await speak("/api/ai/voice/transcribe");
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/Voice input isn't available.*type your message/);
    expect(calls).toEqual([]);
  });

  it("when the provider fails, says the recording was not turned into text", async () => {
    provider = () => new Response("quota", { status: 429 });
    const res = await speak("/api/ai/voice/transcribe");
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/couldn't be turned into text/);
  });
});

describe("field voice memos", () => {
  it("return the words and the length, and claim no confidence", async () => {
    const res = await speak("/field/voice/transcribe");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ text: "Hello there", duration: 4.2 });
  });
});

describe("call recordings", () => {
  it("are transcribed, without guessing who said what", async () => {
    await voiceCallAIService.transcribeCall(9, RECORDING);
    expect(calls.map((c) => c.url)).toEqual([RECORDING, OPENAI]);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({
      transcriptRaw: "Hello there",
      transcriptionConfidence: null,
      transcriptFormatted: [
        { speaker: "Unknown", text: "Hello", startTime: 0, endTime: 1, confidence: 1 },
        { speaker: "Unknown", text: "there", startTime: 1, endTime: 2 },
      ],
    });
    expect(h.events.map((e) => e.eventType)).toEqual(["call_transcribed"]);
  });

  it.each([
    ["no key", () => { delete process.env.OPENAI_API_KEY; }],
    ["the provider fails", () => { provider = () => new Response("down", { status: 500 }); }],
    ["nothing was said", () => { provider = () => Response.json({ text: "" }); }],
  ])("%s: the record is left as it was, not marked transcribed", async (_n, arrange) => {
    arrange();
    const result = await voiceCallAIService.transcribeCall(9, RECORDING);
    expect(result).toBe(h.record);
    expect(h.updates).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("coaching figures that need to know the speaker stay unknown without one", async () => {
    h.record.transcriptFormatted = [{ speaker: "Unknown", text: "Is it for sale? Yes", startTime: 0, endTime: 1 }];
    await voiceCallAIService.generateCoachingInsights(9);
    expect(h.updates[0].coachingInsights).toEqual({});
  });
});
