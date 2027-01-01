/**
 * Where a lead's land is, when its address spells the state out (2026-12-31).
 *
 * "Smithville, Texas" was not read as a state, so the owner's own state stood
 * in for the land's: the lead was left out of a Texas mailing and could be
 * picked for one where the owner lives.
 */
import { describe, expect, it } from "vitest";
import { parcelStateOfLead } from "@shared/leads/parcelState";

const landOf = (propertyAddress: string | null, rest: { state?: string; notes?: string } = {}) =>
  parcelStateOfLead({ state: "CA", propertyAddress, ...rest });

describe("a state spelled out at the end of the property address", () => {
  it.each([
    ["Smithville, Texas", "TX"],
    ["Smithville, texas", "TX"],
    ["CR 210, Smithville, Texas", "TX"],
    ["12 Oak St, Santa Fe, New Mexico", "NM"],
    ["12 Oak St, Smithville, Texas 78957", "TX"],
    ["12 Oak St, Smithville, Texas, 78957-1234", "TX"],
    ["12 Oak St, Texas 78957", "TX"],
    ["12 Oak St, St Louis, Missouri", "MO"],
    ["St. Paul, Minnesota", "MN"],
  ])("%s is in %s, wherever the owner lives", (address, code) => {
    expect(landOf(address)).toBe(code);
  });

  // Many counties and towns are named after a state.
  it.each([
    "CR 210, Delaware", "12 Oak St, Washington", "Old Mill Road, Nevada", "Off Hwy 9, Wyoming",
    // Two parts in front, and neither is a town: an owner in Missouri with land in Texas County, Missouri.
    "Lot 7, CR 210, Texas", "Sec 4, T2N R3E, Washington", "Tract 2, Highway A, Texas", "Lot A, Block B, Ohio",
    "Pine Loop, Texas", "Lakeview Blvd, Nevada", "Oak Circle N, Iowa", "Old Mill Rd., Wyoming",
  ])(
    "%s could be a county or a town, so it is not read as the state",
    (address) => expect(landOf(address)).toBe("CA"),
  );

  it.each(["Texas", "Smithville", "Smithville, Texas County", "Smithville, Texan", "", null])(
    "%s names no state at its end",
    (address) => expect(landOf(address)).toBe("CA"),
  );
});

describe("what is asked first", () => {
  it("the list's own Property State beats a name in the address", () => {
    expect(landOf("Smith Farm, Delaware", { notes: "Property State: OH" })).toBe("OH");
  });

  it("a list that named no state still leaves the address to say it", () => {
    expect(landOf("Smithville, Texas", { notes: "Property State: not on the list" })).toBe("TX");
    expect(landOf("CR 210, Delaware", { notes: "Property State: not on the list" })).toBeNull();
  });

  it("two letters at the end of the address still come before everything", () => {
    expect(landOf("Off Hwy 9, NM", { notes: "Property State: TX" })).toBe("NM");
  });
});
