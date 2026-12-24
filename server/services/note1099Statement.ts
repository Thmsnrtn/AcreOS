/**
 * DEFECT-0101: the one statement of where 1099-INT output stands, shared by
 * every Pax surface that can be asked for one.
 *
 * The refusal itself lives in `form1099Refusal.ts`. Every route that would
 * generate a 1099-INT answers 422, and so does the worker. That is the gate.
 * This file is the WORDS: Pax's persona knowledge (chat path) and the
 * `taxForms` product-facts topic (chat `get_product_facts`, support
 * `get_product_facts_view`) both read this constant. So the support path
 * cannot drift from the chat path, and neither can drift from the gate.
 *
 * When a reviewer settles the direction and the founder opens the ladder flag
 * (`tax.1099int.direction_reviewed`) for an account, this statement stops
 * being true for that account, and the product-facts topic has to become
 * org-aware before that flag is opened for any customer.
 */

/** What a customer is told. Neutral voice: it reads correctly quoted to the investor or held as persona knowledge. */
export const NOTE_1099_INT_STATEMENT =
  "Eighty Chains keeps each borrower's interest totals, but it does not produce a 1099-INT yet: that output is withheld " +
  "until a tax review settles which information return applies, and a request to generate one is refused with that reason. " +
  "Which form applies, and whether the note holder files one at all, is a question for the investor's tax adviser.";

/** What Pax must never do while the output is withheld. */
export const NOTE_1099_INT_RULE =
  "Never say a 1099-INT is ready to file, and never offer to generate one; give the interest totals that are recorded instead.";
