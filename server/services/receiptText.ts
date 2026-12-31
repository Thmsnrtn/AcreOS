/**
 * Receipt wording when a fact is known to be absent.
 *
 * The emitters send `null` for a next due date or period that does not exist
 * (a paid-off loan, a lease's last month, rent held as credit), and a null
 * renders blank. That mailed tenants "Next payment due ." This drops the words
 * around the blank instead. It runs on the stored template at send time because
 * an installed workflow keeps its own copy of the text.
 *
 * `undefined` is left alone: a name nothing supplies stays in the text, and the
 * engine then refuses to send it, naming the field.
 */
const PERIOD_FIELDS = ["rentPeriodLabel", "periodLabel"];

function knownAbsent(value: unknown): boolean {
  return value === null || value === "";
}

/** Drops each sentence holding `slot`, and keeps the line breaks around it. */
function withoutSentencesNaming(template: string, slot: string): string {
  // Odd entries are the delimiters. Split, not one pattern: the text is the
  // customer's own and may be long, and this reads it once.
  const parts = template.split(/([.!?\n])/);
  let kept = "";
  for (let i = 0; i < parts.length; i += 2) {
    const end = parts[i + 1] ?? "";
    if (!parts[i].includes(slot)) kept += parts[i] + end;
    else if (end === "\n") kept += end;
  }
  return kept;
}

export function omitAbsentReceiptFacts(template: string, variables: Record<string, unknown>): string {
  let text = template;
  if (knownAbsent(variables.nextDueDate)) {
    text = withoutSentencesNaming(text, "{{nextDueDate}}");
  }
  for (const field of PERIOD_FIELDS) {
    if (!knownAbsent(variables[field])) continue;
    const slot = `{{${field}}}`;
    for (const phrase of [` for ${slot}`, ` (${slot})`, ` ${slot}`]) {
      text = text.split(phrase).join("");
    }
  }
  return text;
}
