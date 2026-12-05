// Shared by scripts/check-migrations-integrity.mjs and its tests.
// Classifies SQL as destructive on COMMENT-STRIPPED text, so a comment that
// records a removal ("we dropped table x") is never read as the removal.

// Blank line (-- …) and block comments, leaving single-quoted strings intact.
export function stripSqlComments(sql) {
  let out = "";
  for (let i = 0; i < sql.length; ) {
    const c = sql[i];
    const n = sql[i + 1];
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && n === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// DROP of anything not in this list is destructive (this includes the optional
// `COLUMN` / `IF EXISTS` spellings of dropping a column). Triggers, indexes,
// constraints, defaults, policies and functions are recreated from their
// migration; tables, columns, types and schemas are not.
const SAFE_DROP = "TRIGGER|INDEX|CONSTRAINT|DEFAULT|NOT\\s+NULL|POLICY|FUNCTION|RULE|EXPRESSION|IDENTITY";
const CLASSES = [
  ["drop", new RegExp(`\\bDROP\\s+(?!(?:${SAFE_DROP})\\b)`, "i")],
  ["truncate", /\bTRUNCATE\b/i],
  ["delete-rows", /\bDELETE\s+FROM\b/i],
  ["alter-type", /\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i],
  ["set-not-null", /\bSET\s+NOT\s+NULL\b/i],
  ["rename", /\bRENAME\s+(?:TO|COLUMN)\b/i],
];
const ADD_COLUMN = /\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+([^,;]*)/gi;

/** Returns the destructive classes a SQL text contains (empty array = none). */
export function destructiveClasses(sql) {
  const text = stripSqlComments(sql);
  const found = CLASSES.filter(([, rx]) => rx.test(text)).map(([name]) => name);
  for (const m of text.matchAll(ADD_COLUMN)) {
    if (/\bNOT\s+NULL\b/i.test(m[1]) && !/\bDEFAULT\b/i.test(m[1])) {
      found.push("add-not-null-no-default");
      break;
    }
  }
  return found;
}

const MARKER = /^[ \t]*--[ \t]*destructive-reviewed:[ \t]*(\S[^|\n]*?)[ \t]*\|[ \t]*rollback:[ \t]*(\S[^\n]*)$/im;

/** True when the raw text carries `-- destructive-reviewed: <why> | rollback: <how>`. */
export function hasReviewMarker(rawSql) {
  const m = MARKER.exec(rawSql);
  return Boolean(m && m[1].trim().length >= 8 && m[2].trim().length >= 8);
}
