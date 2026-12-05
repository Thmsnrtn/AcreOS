/**
 * PaxMessageText — the ONE place a customer sees model-authored text.
 *
 * Models write light markdown (`**bold**`, `---`, bullets). A bare
 * `<p className="whitespace-pre-wrap">{msg.content}</p>` prints those marks
 * literally, which on the flagship AI surface reads as broken. This turns the
 * light markdown models actually emit into real React elements.
 *
 * SAFETY — model text is untrusted:
 *   - Output is React elements only. No dangerouslySetInnerHTML, no raw HTML
 *     passthrough: any `<tag>` in the text is a text node and renders as
 *     literal characters.
 *   - Links are only `http(s)://…` and in-app paths starting with a single `/`.
 *     Anything else (javascript:, data:, mailto:, `//host`, backslash tricks)
 *     is left as the literal source text, never an <a>.
 *
 * PARTIAL INPUT — one caller renders streaming text, so every input must be
 * safe: an unclosed marker or half a fence never throws. With `streaming` an
 * unclosed `**` / `*` / `` ` `` is auto-closed so the customer never sees the
 * raw mark flicker in and out; without it an unclosed marker stays literal
 * (a lone `*` in "5 * 3" is just a star).
 *
 * Supported: paragraphs, bold, italic, inline code, fenced code, `#`–`###`
 * headings (chat scale), unordered (`-` `*` `•`) and ordered (`1.`) lists with
 * one nesting level, `---` rules, links. Single newlines are kept as breaks.
 *
 * The customer's OWN messages are never passed through here — keep those plain.
 */

import { Fragment, useMemo, type ReactNode } from "react";
import { Link } from "wouter";
import { cn } from "@/lib/utils";

// ─── Links ──────────────────────────────────────────────────────────────────

type SafeHref = { kind: "external" | "internal"; href: string } | null;

function classifyHref(raw: string): SafeHref {
  const href = raw.trim();
  if (!href || /[\s\u0000-\u001f\\]/.test(href)) return null;
  // In-app path: one leading slash. `//host` is protocol-relative = external.
  if (href.startsWith("/") && !href.startsWith("//")) return { kind: "internal", href };
  try {
    const u = new URL(href);
    if ((u.protocol === "http:" || u.protocol === "https:") && /^https?:\/\//i.test(href)) {
      return { kind: "external", href };
    }
  } catch {
    /* not a URL */
  }
  return null;
}

// ─── Inline ─────────────────────────────────────────────────────────────────

const isWord = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined): boolean => !c || /\s/.test(c);

interface InlineOpts {
  streaming: boolean;
  allowLinks: boolean;
}

/** Index of the closing `marker` for an opener ending at `from`, or -1. */
function findCloser(text: string, marker: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const at = text.indexOf(marker, i);
    if (at === -1) return -1;
    // A closer must follow content, not whitespace; for `_` it must also end a word.
    const prev = text[at - 1];
    const next = text[at + marker.length];
    const flankOk = !isSpace(prev) && (marker[0] !== "_" || !isWord(next));
    // `**` must not be mistaken for the first half of a `***` / `*` boundary.
    if (at > from && flankOk && !(marker === "*" && (next === "*" || prev === "*"))) return at;
    i = at + marker.length;
  }
  return -1;
}

function renderInline(text: string, opts: InlineOpts, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = "";
  let n = 0;
  const flush = () => {
    if (buf) {
      out.push(buf);
      buf = "";
    }
  };
  const key = () => `${keyPrefix}-${n++}`;

  let i = 0;
  while (i < text.length) {
    const c = text[i];

    // inline code
    if (c === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push(
          <code key={key()} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">
            {text.slice(i + 1, end)}
          </code>,
        );
        i = end + 1;
        continue;
      }
      if (end === -1 && opts.streaming && i + 1 < text.length) {
        flush();
        out.push(
          <code key={key()} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">
            {text.slice(i + 1)}
          </code>,
        );
        i = text.length;
        continue;
      }
    }

    // link [label](url)
    if (c === "[" && opts.allowLinks) {
      const close = text.indexOf("](", i + 1);
      if (close > i) {
        const urlEnd = text.indexOf(")", close + 2);
        if (urlEnd > close) {
          const label = text.slice(i + 1, close);
          const target = classifyHref(text.slice(close + 2, urlEnd));
          if (target && label.trim() && !label.includes("[")) {
            flush();
            const children = renderInline(label, { ...opts, allowLinks: false }, key());
            const cls = "text-primary underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm";
            // Re-checked at the point of use (belt and braces over classifyHref):
            // an external href must literally start with http(s)://, an in-app one
            // with a single "/". Anything else cannot reach an href attribute.
            const external = /^https?:\/\//i.test(target.href) ? target.href : null;
            const internal = /^\/(?!\/)/.test(target.href) ? target.href : null;
            if (target.kind === "internal" && internal) {
              out.push(
                <Link key={key()} href={internal} className={cls}>
                  {children}
                </Link>,
              );
            } else if (target.kind === "external" && external) {
              out.push(
                <a key={key()} href={external} target="_blank" rel="noopener noreferrer" className={cls}>
                  {children}
                </a>,
              );
            } else {
              buf += text.slice(i, urlEnd + 1);
            }
            i = urlEnd + 1;
            continue;
          }
          // Not a safe link: keep the whole source as inert text.
          buf += text.slice(i, urlEnd + 1);
          i = urlEnd + 1;
          continue;
        }
      }
    }

    // bold / italic
    if (c === "*" || c === "_") {
      const double = text[i + 1] === c;
      const marker = double ? c + c : c;
      const after = text[i + marker.length];
      const before = text[i - 1];
      const canOpen = !isSpace(after) && (c === "*" || !isWord(before)) && after !== c;
      if (canOpen) {
        const closeAt = findCloser(text, marker, i + marker.length);
        const innerStart = i + marker.length;
        const Tag = double ? "strong" : "em";
        if (closeAt !== -1) {
          flush();
          out.push(<Tag key={key()}>{renderInline(text.slice(innerStart, closeAt), opts, key())}</Tag>);
          i = closeAt + marker.length;
          continue;
        }
        if (opts.streaming) {
          // Unclosed while streaming: render what is there as emphasised, no raw mark.
          flush();
          const rest = text.slice(innerStart);
          if (rest) out.push(<Tag key={key()}>{renderInline(rest, opts, key())}</Tag>);
          i = text.length;
          continue;
        }
      }
      // Literal run of marker characters: consume the whole run so `**` isn't re-read as `*`.
      let j = i;
      while (text[j] === c) j++;
      // While streaming, a marker run at the very end is half a closer that has
      // not finished arriving ("…Friday.*" on the way to "…Friday.**"): drop it
      // rather than flash it.
      if (!(opts.streaming && j === text.length)) buf += text.slice(i, j);
      i = j;
      continue;
    }

    buf += c;
    i++;
  }
  flush();
  return out;
}

// ─── Blocks ─────────────────────────────────────────────────────────────────

type Block =
  | { t: "p"; lines: string[] }
  | { t: "h"; level: 1 | 2 | 3; text: string }
  | { t: "hr" }
  | { t: "code"; text: string }
  | { t: "list"; ordered: boolean; items: ListItem[] };

interface ListItem {
  text: string;
  children: { ordered: boolean; items: string[] } | null;
}

const FENCE = /^\s*```/;
const HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST = /^(\s*)([-*•]|\d{1,3}[.)])\s+(.*)$/;

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (FENCE.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence (or end of input when the fence is still open)
      blocks.push({ t: "code", text: body.join("\n") });
      continue;
    }
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ t: "hr" });
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h && h[2]) {
      blocks.push({ t: "h", level: Math.min(h[1].length, 3) as 1 | 2 | 3, text: h[2] });
      i++;
      continue;
    }
    const li = LIST.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = LIST.exec(lines[i]);
        if (!m || HR.test(lines[i])) break;
        const isOrdered = /\d/.test(m[2]);
        const indent = m[1].replace(/\t/g, "  ").length;
        if (indent >= 2 && items.length > 0) {
          const parent = items[items.length - 1];
          if (!parent.children) parent.children = { ordered: isOrdered, items: [] };
          parent.children.items.push(m[3]);
          i++;
          continue;
        }
        if (isOrdered !== ordered) break;
        items.push({ text: m[3], children: null });
        i++;
      }
      blocks.push({ t: "list", ordered, items });
      continue;
    }

    // paragraph: runs until a blank line or the start of another block
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !FENCE.test(lines[i]) &&
      !HR.test(lines[i]) &&
      !(HEADING.exec(lines[i])?.[2]) &&
      !(para.length > 0 && LIST.test(lines[i]))
    ) {
      para.push(lines[i++]);
    }
    blocks.push({ t: "p", lines: para });
  }
  return blocks;
}

// ─── Component ──────────────────────────────────────────────────────────────

export interface PaxMessageTextProps {
  /** Model-authored text. Never pass what the customer typed. */
  content: string;
  /** True while the text is still arriving — unclosed marks auto-close. */
  streaming?: boolean;
  className?: string;
  "data-testid"?: string;
}

export function PaxMessageText({ content, streaming = false, className, ...rest }: PaxMessageTextProps) {
  const blocks = useMemo(() => parseBlocks(typeof content === "string" ? content : ""), [content]);
  const opts: InlineOpts = { streaming, allowLinks: true };

  const inline = (text: string, k: string) => renderInline(text, opts, k);

  return (
    <div className={cn("space-y-2 text-sm leading-relaxed break-words", className)} data-testid={rest["data-testid"]}>
      {blocks.map((b, bi) => {
        const k = `b${bi}`;
        switch (b.t) {
          case "hr":
            return <hr key={k} className="border-border" />;
          case "code":
            return (
              <pre key={k} className="overflow-x-auto rounded-md bg-muted p-2.5 font-mono text-xs leading-relaxed">
                <code>{b.text}</code>
              </pre>
            );
          case "h":
            return (
              <p key={k} role="heading" aria-level={b.level + 2} className="pt-1 font-semibold text-foreground">
                {inline(b.text, k)}
              </p>
            );
          case "list": {
            const List = b.ordered ? "ol" : "ul";
            return (
              <List key={k} className={cn("space-y-0.5 pl-5", b.ordered ? "list-decimal" : "list-disc")}>
                {b.items.map((it, ii) => {
                  const Sub = it.children?.ordered ? "ol" : "ul";
                  return (
                    <li key={ii}>
                      {inline(it.text, `${k}-${ii}`)}
                      {it.children && (
                        <Sub className={cn("mt-0.5 space-y-0.5 pl-5", it.children.ordered ? "list-decimal" : "list-disc")}>
                          {it.children.items.map((c, ci) => (
                            <li key={ci}>{inline(c, `${k}-${ii}-${ci}`)}</li>
                          ))}
                        </Sub>
                      )}
                    </li>
                  );
                })}
              </List>
            );
          }
          case "p":
            return (
              <p key={k}>
                {b.lines.map((l, li) => (
                  <Fragment key={li}>
                    {li > 0 && <br />}
                    {inline(l, `${k}-${li}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
