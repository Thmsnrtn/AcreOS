/**
 * Speech to text, the one way in.
 *
 * Platform AI runs on OpenRouter (utils/openaiClient.ts), which does not serve
 * /v1/audio/transcriptions. Transcription therefore goes to OpenAI itself with
 * OPENAI_API_KEY. Two of the three callers used to send audio through the
 * OpenRouter client, where it could never succeed; all three now come here.
 */
import { z } from "zod";
import { reportAiCreditRefusal } from "./aiProviderCredit";

const TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions";
const TIMEOUT_MS = 120_000;

const responseSchema = z.object({
  text: z.string(),
  duration: z.coerce.number().optional(),
  segments: z
    .array(
      z.object({
        text: z.string(),
        start: z.number(),
        end: z.number(),
        avg_logprob: z.number().optional(),
      }),
    )
    .optional(),
});

export type AudioTranscription = z.infer<typeof responseSchema>;

export function isTranscriptionConfigured(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

/** Throws when no key is set, or when the provider does not return a transcript. */
export async function transcribeAudio(audio: {
  data: Buffer | ArrayBuffer;
  /** The extension tells the provider which audio format this is. */
  filename: string;
  mimeType: string;
}): Promise<AudioTranscription> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("Audio transcription is not configured (OPENAI_API_KEY is not set)");

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio.data)], { type: audio.mimeType }), audio.filename);
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");

  // AI_SPEND_EXEMPTION: whisper_transcription — deliberately unmetered;
  // see server/services/aiSpendExemptions.ts (P1-5 R2).
  const response = await fetch(TRANSCRIPTIONS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
    const refusal = Object.assign(new Error(`Transcription provider answered ${response.status}`), {
      status: response.status,
      code: body?.error?.code,
    });
    reportAiCreditRefusal(refusal, { provider: "openai", speech: true });
    throw refusal;
  }
  return responseSchema.parse(await response.json());
}
