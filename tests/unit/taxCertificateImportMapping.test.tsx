// @vitest-environment jsdom
/**
 * The certificate importer's client-side mapping: which header lands on which
 * field, and how a cell becomes the create field the server judges — dollars
 * to integer cents, percent to basis points, M/D/YYYY to an ISO day. A cell it
 * cannot read passes through UNCHANGED, so the server names the problem
 * rather than the client guessing a value.
 */
import { describe, expect, it } from "vitest";
import {
  dollarsToCents,
  mapCertRow,
  percentToBps,
  suggestCertMapping,
  toIsoDate,
} from "../../client/src/components/tax/ImportCertificatesDialog";

describe("certificate import mapping", () => {
  it("auto-matches a county export's headers, each header used once", () => {
    const headers = ["Parcel ID", "County Name", "State", "Certificate #", "Sale Date", "Face Amount", "Bid Rate %", "Owner", "Type", "Notes"];
    expect(suggestCertMapping(headers)).toEqual({
      apn: 0, county: 1, state: 2, certificateNumber: 3, saleDate: 4, purchaseAmount: 5, rate: 6, ownerName: 7, saleType: 8,
    });
  });

  it("converts dollars → cents, percent → bps, M/D/YYYY → ISO; unreadable cells pass through", () => {
    expect(dollarsToCents("$1,234.50")).toBe(123_450);
    expect(dollarsToCents("0.07")).toBe(7);
    expect(dollarsToCents("about 400")).toBe("about 400");
    expect(percentToBps("14.25%")).toBe(1_425);
    expect(percentToBps("18")).toBe(1_800);
    expect(percentToBps("n/a")).toBe("n/a");
    expect(toIsoDate("6/1/2024")).toBe("2024-06-01");
    expect(toIsoDate("2024-06-01")).toBe("2024-06-01");
    expect(toIsoDate("6/1/24")).toBe("6/1/24");
  });

  it("maps a row to the create fields, leaves blanks out, and takes the default sale type only for a blank cell", () => {
    const mapping = { state: 0, county: 1, apn: 2, saleDate: 3, purchaseAmount: 4, rate: 5, saleType: 6, ownerOccupied: 7 };
    expect(mapCertRow(["fl", "Polk", "12-34", "6/1/2024", "$4,200.00", "14.25", "", "yes"], mapping, "lien")).toEqual({
      state: "FL", county: "Polk", apn: "12-34", saleType: "lien", saleDate: "2024-06-01", purchaseAmountCents: 420_000, bidDownRateBps: 1_425, ownerOccupiedAtSale: true,
    });
    expect(mapCertRow(["GA", "Fulton", "9", "2024-06-01", "100", "", "Tax Deed", ""], mapping, "lien")).toEqual({
      state: "GA", county: "Fulton", apn: "9", saleType: "deed", saleDate: "2024-06-01", purchaseAmountCents: 10_000,
    });
  });
});
