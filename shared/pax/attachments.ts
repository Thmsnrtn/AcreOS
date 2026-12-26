/**
 * What a customer may attach to Pax, in one place.
 *
 * The two composers, the knowledge panel, the project panel and the server all
 * read this file, so the type a picker offers, the size it allows and what the
 * server accepts cannot drift apart. They used to: every composer offered
 * 10 MB while the server refused a body over 1 MB, and offered PDF while the
 * server read a PDF's raw bytes as text.
 */

export type PaxAttachmentKind = "text" | "csv" | "docx" | "pdf" | "picture";

const MB = 1024 * 1024;

export const PAX_ATTACHMENT_MAX_FILES = 5;
/** All files on one message together, or one knowledge / project file. */
export const PAX_ATTACHMENT_MAX_TOTAL_BYTES = 5 * MB;
/** One picture. The model provider refuses a picture over 5 MB once encoded. */
export const PAX_PICTURE_MAX_BYTES = 3.5 * MB;
/**
 * The JSON body limit for the routes that carry attachments. Files travel as
 * base64 (4 characters per 3 bytes), so 5 MB of files is about 6.7 MB of body;
 * the rest is room for the message itself.
 */
export const PAX_ATTACHMENT_BODY_LIMIT_BYTES = 8 * MB;

const KIND_BY_EXTENSION: Record<string, PaxAttachmentKind> = {
  txt: "text",
  text: "text",
  md: "text",
  json: "text",
  csv: "csv",
  docx: "docx",
  pdf: "pdf",
  png: "picture",
  jpg: "picture",
  jpeg: "picture",
  gif: "picture",
  webp: "picture",
};

/** Used only when the name has no extension this file knows. */
const KIND_BY_MIME: Record<string, PaxAttachmentKind> = {
  "text/plain": "text",
  "text/markdown": "text",
  "application/json": "text",
  "text/csv": "csv",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/pdf": "pdf",
  "image/png": "picture",
  "image/jpeg": "picture",
  "image/gif": "picture",
  "image/webp": "picture",
};

/** What to do instead, for the types people really try. */
const INSTEAD_BY_EXTENSION: Record<string, string> = {
  xlsx: "Save it as a CSV and attach that.",
  xls: "Save it as a CSV and attach that.",
  numbers: "Export it as a CSV and attach that.",
  doc: "Save it as a .docx or a PDF and attach that.",
  pages: "Export it as a .docx or a PDF and attach that.",
  rtf: "Save it as a .docx or a PDF and attach that.",
  heic: "Save it as a JPG and attach that.",
  heif: "Save it as a JPG and attach that.",
  tif: "Save it as a JPG and attach that.",
  tiff: "Save it as a JPG and attach that.",
  bmp: "Save it as a JPG and attach that.",
};

const DOCUMENT_EXTENSIONS = [".pdf", ".docx", ".csv", ".txt", ".md", ".json"];
const PICTURE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];

/** `accept` for a picker that takes documents only (knowledge, projects). */
export const PAX_DOCUMENT_ACCEPT = DOCUMENT_EXTENSIONS.join(",");
/** `accept` for a chat composer. */
export const PAX_CHAT_ACCEPT = [...DOCUMENT_EXTENSIONS, ...PICTURE_EXTENSIONS].join(",");

export const PAX_DOCUMENT_TYPES_LABEL = "PDF, Word (.docx), CSV and text files";
export const PAX_CHAT_TYPES_LABEL = "PDF, Word (.docx), CSV, text files and pictures";

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < MB) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(Math.ceil((bytes / MB) * 10) / 10).toFixed(1)} MB`;
}

export type PaxAttachmentTypeVerdict =
  | { ok: true; kind: PaxAttachmentKind }
  | { ok: false; message: string };

/**
 * Can Pax read this type of file? Judged on the name first: browsers report a
 * CSV as "application/vnd.ms-excel" on a PC with Excel, and as "" on others.
 */
export function paxAttachmentType(
  file: { name: string; mimeType?: string },
  opts: { pictures: boolean },
): PaxAttachmentTypeVerdict {
  const ext = extensionOf(file.name);
  const mime = (file.mimeType ?? "").split(";")[0].trim().toLowerCase();
  // An extension we know to be unreadable is not rescued by its reported type.
  const kind = KIND_BY_EXTENSION[ext] ?? (INSTEAD_BY_EXTENSION[ext] ? undefined : KIND_BY_MIME[mime]);
  if (!kind) {
    const instead =
      INSTEAD_BY_EXTENSION[ext] ??
      `Attach one of these instead: ${opts.pictures ? PAX_CHAT_TYPES_LABEL : PAX_DOCUMENT_TYPES_LABEL}.`;
    return { ok: false, message: `Pax can't read ${file.name}. ${instead}` };
  }
  if (kind === "picture" && !opts.pictures) {
    return {
      ok: false,
      message: `Pax can't keep a picture here (${file.name}). Attach it to a chat message instead, or add one of these: ${PAX_DOCUMENT_TYPES_LABEL}.`,
    };
  }
  return { ok: true, kind };
}

/** The message sent when files are attached and nothing is typed. */
export function paxAttachmentOnlyMessage(count: number): string {
  return count === 1 ? "Please look at the attached file." : "Please look at the attached files.";
}
