/** A receipt drops the sentence around a fact that does not exist, and only that. */
import { describe, expect, it } from "vitest";
import { omitAbsentReceiptFacts } from "../../server/services/receiptText";

const TEMPLATE = "Hi {{name}},\nWe received {{amount}} for {{periodLabel}}. Next payment due {{nextDueDate}}. Thank you!\n\n{{orgName}}";

describe("omitAbsentReceiptFacts", () => {
  it("leaves the text alone when every fact is known", () => {
    expect(omitAbsentReceiptFacts(TEMPLATE, { nextDueDate: "2027-01-01", periodLabel: "December" })).toBe(TEMPLATE);
  });

  it("drops the sentence naming a missing due date, wherever it sits", () => {
    expect(omitAbsentReceiptFacts(TEMPLATE, { nextDueDate: null, periodLabel: "December" })).toBe(
      "Hi {{name}},\nWe received {{amount}} for {{periodLabel}}. Thank you!\n\n{{orgName}}",
    );
    expect(omitAbsentReceiptFacts("Paid.\nNext due {{nextDueDate}}\nThanks", { nextDueDate: "" })).toBe("Paid.\n\nThanks");
    expect(omitAbsentReceiptFacts("Next due {{nextDueDate}}", { nextDueDate: null })).toBe("");
  });

  it("drops only the words around a missing period", () => {
    expect(omitAbsentReceiptFacts(TEMPLATE, { nextDueDate: "2027-01-01", periodLabel: null })).toContain("We received {{amount}}. Next payment due");
  });

  it("an unknown variable keeps its placeholder, so a broken template still shows", () => {
    expect(omitAbsentReceiptFacts(TEMPLATE, {})).toBe(TEMPLATE);
  });

  it("reads long text once", () => {
    const started = performance.now();
    omitAbsentReceiptFacts("a".repeat(400_000), { nextDueDate: null });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
