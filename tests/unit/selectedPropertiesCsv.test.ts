/** The ticked properties' file: no cell runs as a formula, and a quote stays inside its cell. */
import { expect, it } from "vitest";
import { selectedPropertiesCsv } from "../../client/src/lib/selected-properties-csv";

const row = { apn: "12-3", county: "Llano", state: "TX", sizeAcres: "10", status: "owned", purchasePrice: "9000", marketValue: null };

it("keeps an ordinary row as it is, blank where there is no value", () => {
  expect(selectedPropertiesCsv([row])).toBe('apn,county,state,sizeAcres,status,purchasePrice,marketValue\n"12-3","Llano","TX","10","owned","9000",""');
});

it("a parcel number or county that starts like a formula is text, and a quote does not end the cell", () => {
  const [, line] = selectedPropertiesCsv([{ ...row, apn: '=HYPERLINK("http://x","y")', county: "@SUM(A1)", purchasePrice: "-500" }]).split("\n");
  expect(line).toBe(`"'=HYPERLINK(""http://x"",""y"")","'@SUM(A1)","TX","10","owned","-500",""`);
});
