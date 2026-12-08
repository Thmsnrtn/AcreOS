/**
 * Strip `#` comments from a shell script (a workflow step's `run:` body),
 * preserving line count.
 *
 * Shell is not TypeScript, so `stripComments` — a TS parser — cannot read it,
 * and `stripYamlComments` only removes whole-line YAML comments: a run script
 * also carries trailing comments (`flyctl status  # was: releases list`).
 *
 * A `#` starts a comment only at the start of a word — at column 0 or after
 * whitespace — and outside single or double quotes, which is the POSIX rule.
 * So `${#arr}`, `$#`, `a#b` and `"a # b"` are left alone. A backslash escapes
 * the next character inside double quotes only; single quotes have no escapes.
 * Heredoc bodies are not recognised and are read as script lines.
 */
export function stripShellComments(script: string): string {
  return script
    .split("\n")
    .map((line) => {
      let quote: string | null = null;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
          if (c === "\\" && quote === '"') i++;
          else if (c === quote) quote = null;
          continue;
        }
        if (c === "'" || c === '"') quote = c;
        else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}
