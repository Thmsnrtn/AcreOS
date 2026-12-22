/**
 * One Pax turn as the two composers see it: which files may go, how the
 * answer stream is read, and what to say when no answer comes. The side rail
 * and the Pax page share it so a failure reads the same on both.
 */
import {
  PAX_ATTACHMENT_MAX_TOTAL_BYTES,
  PAX_PICTURE_MAX_BYTES,
  formatAttachmentSize,
  paxAttachmentType,
} from "@shared/pax/attachments";
import { refusalFromBody } from "@/lib/refusal";

// ── Files ───────────────────────────────────────────────────────────────────

export function readAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read"));
    reader.readAsDataURL(file);
  });
}

/** Sort picked files into those that may be attached and why the rest may not. */
export function checkPaxFiles(
  picked: File[],
  opts: { already?: File[]; maxFiles: number; pictures: boolean },
): { accepted: File[]; refused: string[] } {
  const already = opts.already ?? [];
  const accepted: File[] = [];
  const refused: string[] = [];
  let total = already.reduce((sum, f) => sum + f.size, 0);
  let overCount = false;
  for (const file of picked) {
    if (already.length + accepted.length >= opts.maxFiles) {
      overCount = true;
      continue;
    }
    const type = paxAttachmentType({ name: file.name, mimeType: file.type }, { pictures: opts.pictures });
    if (!type.ok) {
      refused.push(type.message);
    } else if (file.size === 0) {
      refused.push(`${file.name} is empty, so there is nothing for Pax to read.`);
    } else if (type.kind === "picture" && file.size > PAX_PICTURE_MAX_BYTES) {
      refused.push(
        `${file.name} is ${formatAttachmentSize(file.size)}. Pax can read a picture up to ${formatAttachmentSize(PAX_PICTURE_MAX_BYTES)}.`,
      );
    } else if (total + file.size > PAX_ATTACHMENT_MAX_TOTAL_BYTES) {
      refused.push(
        `${file.name} is ${formatAttachmentSize(file.size)}. ` +
          (opts.maxFiles === 1
            ? `The limit is ${formatAttachmentSize(PAX_ATTACHMENT_MAX_TOTAL_BYTES)}.`
            : `The limit is ${formatAttachmentSize(PAX_ATTACHMENT_MAX_TOTAL_BYTES)} for all the files on one message.`),
      );
    } else {
      total += file.size;
      accepted.push(file);
    }
  }
  if (overCount) refused.push(`You can attach up to ${opts.maxFiles} files at a time.`);
  return { accepted, refused };
}

// ── Failures ────────────────────────────────────────────────────────────────

export interface PaxFailure {
  message: string;
  action?: { label: string; href: string };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object";
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

const NO_ANSWER: PaxFailure = {
  message: "Pax stopped before finishing this answer. Nothing you typed was lost, so you can send it again.",
};

export const PAX_CONNECTION_FAILURE: PaxFailure = {
  message: "The connection dropped before Pax could answer. Nothing you typed was lost, so you can send it again.",
};

/** The request was refused before any answer began. `body` is the parsed JSON, if any. */
export function paxHttpFailure(status: number, body: unknown): PaxFailure {
  const refusal = refusalFromBody(body);
  if (refusal) return { message: refusal.description, action: refusal.action };

  const b = isObject(body) ? body : {};
  const details = isObject(b.details) ? b.details : {};
  if (status === 429 && details.reason === "byok_required") {
    return {
      message:
        str(details.message) ??
        "You've used this month's included AI. Add your own AI key to keep going without limits — your data and drafts stay fully accessible.",
      action: details.byokAvailable
        ? { label: "Add your AI key", href: str(details.byokSettingsUrl) ?? "/settings/byok" }
        : { label: "Upgrade plan", href: str(details.upgradeUrl) ?? "/pricing" },
    };
  }
  if (b.error === "rate_limit_exceeded") {
    return { message: "That's more messages than Pax can take in a minute. Wait a moment, then send it again." };
  }
  if (status === 413) {
    return { message: `Those files are too big to send. The limit is ${formatAttachmentSize(PAX_ATTACHMENT_MAX_TOTAL_BYTES)} for all the files on one message.` };
  }
  return { message: str(b.message) ?? "Pax couldn't be reached. Nothing you typed was lost, so you can send it again." };
}

// ── The answer stream ───────────────────────────────────────────────────────

/** One event of /api/ai/chat/stream. Which fields are set depends on `type`. */
export interface PaxStreamEvent {
  type?: string;
  content?: string;
  error?: string;
  toolCall?: { name: string; arguments?: string; result?: unknown };
  artifactType?: string;
  title?: string;
  data?: unknown;
  pendingAction?: { pendingActionId?: number };
}

/**
 * Read a turn's event stream, handing every event to `onEvent`. Resolves with
 * the reason when the turn failed, or null when it finished.
 *
 * A chunk can end in the middle of a line, so the tail is held for the next
 * one; parsing each chunk on its own dropped whatever event it cut in half.
 */
export async function readPaxTurn(
  response: Response,
  onEvent: (data: PaxStreamEvent) => void,
): Promise<PaxFailure | null> {
  const reader = response.body?.getReader();
  if (!reader) return NO_ANSWER;
  const decoder = new TextDecoder();
  let pending = "";
  let failure: PaxFailure | null = null;
  let finished = false;

  const take = (line: string) => {
    if (!line.startsWith("data: ")) return;
    let data: PaxStreamEvent;
    try {
      data = JSON.parse(line.slice(6)) as PaxStreamEvent;
    } catch {
      return;
    }
    if (data.type === "error") failure = { message: str(data.error) ?? str(data.content) ?? NO_ANSWER.message };
    if (data.type === "done") finished = true;
    onEvent(data);
  };

  while (true) {
    const { done, value } = await reader.read();
    pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    lines.forEach(take);
    if (done) break;
  }
  take(pending);
  return failure ?? (finished ? null : NO_ANSWER);
}
