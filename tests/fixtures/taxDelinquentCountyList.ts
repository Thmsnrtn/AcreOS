/**
 * One county delinquent list, as a customer uploads it (COUNTY_CSV) and as the
 * importer posts it (POSTED_ROWS). taxDelinquentImporterUi.test.tsx proves the
 * real screen turns the first into the second; taxDelinquentImportReachesTheList
 * .realdb.test.ts posts the second through the real handler. Sharing it is what
 * makes the two halves one chain.
 */
export const COUNTY_CSV = [
  "Parcel ID,Owner Name,Mailing Address,Mailing City,Mailing State,Mailing Zip,Property Address,County,State,Acres,Assessed Value,Taxes Owed,Years Delinquent",
  '001-0001,SMITH JOHN & MARY,44 Oak St,Dallas,TX,75201,Lot 7 CR 210,Shelby,TN,2.5,"$80,000","$5,000",4',
  "001-0002,ACME LAND LLC,,,,,Lot 9 CR 210,Shelby,TN,,,$310.20,1",
  '001-0003,"DOE, JANE",9 Elm Ave,Newark,NJ,7102,,Shelby,TN,,"$10,000","$1,000",2',
  "001-0004,PARK LEE,1 Pine Rd,Memphis,TN,38101,Lot 4 CR 9,Shelby,TN,,,,",
  '001-0001,SMITH JOHN & MARY,44 Oak St,Dallas,TX,75201,Lot 7 CR 210,Shelby,TN,2.5,"$80,000","$5,000",4',
  "001-0006,QUIET OWNER,12 Quiet Ln,Memphis,TN,38104,Lot 6 CR 9,Shelby,TN,,,$900,3",
].join("\n");

const row = (cells: string[]): Record<string, string> => {
  const [parcel_id, owner_name, mailing_address, mailing_city, mailing_state, mailing_zip, property_address, county, state, acreage, assessed_value, taxes_owed, years_delinquent] = cells;
  return { parcel_id, owner_name, mailing_address, mailing_city, mailing_state, mailing_zip, property_address, county, state, acreage, assessed_value, taxes_owed, years_delinquent };
};

const SMITH = row(["001-0001", "SMITH JOHN & MARY", "44 Oak St", "Dallas", "TX", "75201", "Lot 7 CR 210", "Shelby", "TN", "2.5", "$80,000", "$5,000", "4"]);

export const POSTED_ROWS: Record<string, string>[] = [
  SMITH,
  row(["001-0002", "ACME LAND LLC", "", "", "", "", "Lot 9 CR 210", "Shelby", "TN", "", "", "$310.20", "1"]),
  row(["001-0003", "DOE, JANE", "9 Elm Ave", "Newark", "NJ", "7102", "", "Shelby", "TN", "", "$10,000", "$1,000", "2"]),
  row(["001-0004", "PARK LEE", "1 Pine Rd", "Memphis", "TN", "38101", "Lot 4 CR 9", "Shelby", "TN", "", "", "", ""]),
  { ...SMITH },
  row(["001-0006", "QUIET OWNER", "12 Quiet Ln", "Memphis", "TN", "38104", "Lot 6 CR 9", "Shelby", "TN", "", "", "$900", "3"]),
];
