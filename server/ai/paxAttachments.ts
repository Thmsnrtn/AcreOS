/**
 * Files a customer hands to Pax: read here, or refused here in plain words,
 * BEFORE anything is charged, stored or sent to a model.
 *
 * Used by the chat stream, the knowledge base and project uploads. Before this
 * existed a PDF went through a UTF-8 decode, so Pax was given (and the
 * knowledge base stored) the first few thousand characters of raw PDF bytes.
 */
import mammoth from "mammoth";
import {
  PAX_ATTACHMENT_MAX_FILES,
  PAX_ATTACHMENT_MAX_TOTAL_BYTES,
  PAX_PICTURE_MAX_BYTES,
  formatAttachmentSize,
  paxAttachmentType,
} from "@shared/pax/attachments";
import { logger } from "../utils/logger";
import type { PaxGuardInput } from "../services/paxHallucinationGuard";

export interface PaxAttachmentInput {
  name: string;
  /** A data URL or bare base64. */
  content: string;
  mimeType?: string;
}

export interface PreparedPaxAttachment {
  name: string;
  content: string;
  size: number;
  mimeType: string;
  /** Text already pulled out of a PDF or Word file. */
  text?: string;
}

export type PreparedPaxAttachments =
  | { ok: true; files: PreparedPaxAttachment[] }
  | { ok: false; message: string };

/** Decided from what the file is, not from what the browser said. */
const DOCUMENT_MIME = {
  text: "text/plain",
  csv: "text/csv",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};

const PDF_MAX_PAGES = 30;

function pictureMime(b: Buffer): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** The text of a plain-text file, or null when the bytes are not text. */
function decodeText(b: Buffer): string | null {
  let text: string;
  if (b[0] === 0xff && b[1] === 0xfe) {
    // Excel's "Unicode Text" export.
    text = new TextDecoder("utf-16le").decode(b);
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(b);
    } catch {
      // Excel on Windows saves "CSV (Comma delimited)" in this encoding.
      text = new TextDecoder("windows-1252").decode(b);
    }
  }
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text) ? null : text;
}

/** The text of a PDF's first pages. Throws when the file is not a PDF it can read. `unread` says what was left out. */
export async function readPdf(b: Buffer): Promise<{ text: string; unread: string }> {
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: new Uint8Array(b) });
  try {
    const result = await parser.getText({ first: PDF_MAX_PAGES });
    return {
      text: result.pages.map((p) => p.text).join("\n\n").trim(),
      unread:
        result.total > PDF_MAX_PAGES
          ? `\n[...only the first ${PDF_MAX_PAGES} of ${result.total} pages were read...]`
          : "",
    };
  } finally {
    await parser.destroy();
  }
}

async function prepareOne(
  file: PaxAttachmentInput,
  opts: { pictures: boolean },
): Promise<{ ok: true; file: PreparedPaxAttachment } | { ok: false; message: string }> {
  // eslint-disable-next-line no-control-regex
  const name = file.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200) || "attachment";
  const refuse = (message: string) => ({ ok: false as const, message });

  const type = paxAttachmentType({ name, mimeType: file.mimeType }, opts);
  if (!type.ok) return refuse(type.message);

  const comma = file.content.indexOf(",");
  const bytes = Buffer.from(comma === -1 ? file.content : file.content.slice(comma + 1), "base64");
  if (bytes.length === 0) return refuse(`${name} is empty, so there is nothing for Pax to read.`);

  const base = { name, content: bytes.toString("base64"), size: bytes.length };

  if (type.kind === "picture") {
    if (bytes.length > PAX_PICTURE_MAX_BYTES) {
      return refuse(
        `${name} is ${formatAttachmentSize(bytes.length)}. Pax can read a picture up to ${formatAttachmentSize(PAX_PICTURE_MAX_BYTES)}.`,
      );
    }
    const mimeType = pictureMime(bytes);
    if (!mimeType) return refuse(`${name} isn't a picture Pax can open. Save it as a JPG or PNG and attach that.`);
    return { ok: true, file: { ...base, mimeType } };
  }

  const prepared: PreparedPaxAttachment = { ...base, mimeType: DOCUMENT_MIME[type.kind] };

  if (type.kind === "pdf" || type.kind === "docx") {
    let text: string;
    let unread = "";
    try {
      if (type.kind === "pdf") ({ text, unread } = await readPdf(bytes));
      else text = (await mammoth.extractRawText({ buffer: bytes })).value.trim();
    } catch (err) {
      logger.warn("[pax] attached document could not be opened", {
        metadata: { kind: type.kind, bytes: bytes.length, error: err instanceof Error ? err.name : "unknown" },
      });
      return refuse(`Pax couldn't open ${name}. It may be damaged or password-protected.`);
    }
    if (type.kind === "pdf" && !/[\p{L}\p{N}]/u.test(text)) {
      return refuse(
        `${name} looks like a scan: it has no text Pax can read. ` +
          (opts.pictures ? "Attach a picture of the page instead." : "Add a version whose text you can select instead."),
      );
    }
    if (!text) return refuse(`${name} has no text in it, so there is nothing for Pax to read.`);
    // PostgreSQL text cannot hold NUL, and some PDFs yield one.
    return { ok: true, file: { ...prepared, text: text.replaceAll("\u0000", "") + unread } };
  }

  const text = decodeText(bytes);
  if (text === null) return refuse(`${name} isn't a plain text file, so Pax can't read it.`);
  if (!text.trim()) return refuse(`${name} is empty, so there is nothing for Pax to read.`);
  return { ok: true, file: { ...prepared, content: Buffer.from(text, "utf8").toString("base64") } };
}

export async function preparePaxAttachments(
  files: PaxAttachmentInput[],
  opts: { pictures: boolean },
): Promise<PreparedPaxAttachments> {
  if (files.length > PAX_ATTACHMENT_MAX_FILES) {
    return { ok: false, message: `Attach up to ${PAX_ATTACHMENT_MAX_FILES} files at a time.` };
  }
  const prepared: PreparedPaxAttachment[] = [];
  let total = 0;
  for (const file of files) {
    const one = await prepareOne(file, opts);
    if (!one.ok) return one;
    total += one.file.size;
    if (total > PAX_ATTACHMENT_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        message: `That is more than ${formatAttachmentSize(PAX_ATTACHMENT_MAX_TOTAL_BYTES)} of files. Attach less at a time.`,
      };
    }
    prepared.push(one.file);
  }
  return { ok: true, files: prepared };
}

/**
 * Tell the reply checker what the attachments said.
 *
 * It withholds a count or a record number that nothing read this turn
 * supports. An attached file IS something Pax read, so without this "your file
 * lists 12 leads" was thrown away as unsupported.
 *   - Text: a record number the file itself names is the file's, not a claim
 *     about this workspace. (Counts are covered by the caller, which passes
 *     the file's text as part of what the customer said.)
 *   - Picture: its numbers cannot be read by the checker, so when the picture
 *     is all Pax had to go on (no tool ran), these two checks stand aside.
 *     Once a tool ran, they apply as usual.
 */
export function groundInAttachments<T extends Partial<PaxGuardInput>>(
  ctx: T,
  attached: { files: Array<{ mimeType?: string }> | undefined; text: string },
): T {
  if (!attached.files?.length) return ctx;
  if (attached.files.some((f) => f.mimeType?.startsWith("image/")) && ctx.countGrounding?.toolResultCount === 0) {
    return { ...ctx, countGrounding: undefined, claimedLeadIds: undefined, claimedPropertyIds: undefined, claimedDealIds: undefined };
  }
  const inFile = new Set([...attached.text.matchAll(/\d+/g)].map((m) => Number(m[0])));
  const own = (ids: number[] | undefined) => ids?.filter((id) => !inFile.has(id));
  return {
    ...ctx,
    claimedLeadIds: own(ctx.claimedLeadIds),
    claimedPropertyIds: own(ctx.claimedPropertyIds),
    claimedDealIds: own(ctx.claimedDealIds),
  };
}
