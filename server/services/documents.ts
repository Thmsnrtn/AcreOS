import { jsPDF } from "jspdf";
import { noteGracePeriodDays } from "@shared/notes/delinquency";
import { storage } from "../storage";
import type { Note, Property, Lead, Organization } from "@shared/schema";
import { format } from "date-fns";
import { getStateConfig } from "./stateDocumentConfig";
import { findDisclosureRequirement, DisclosureRequiredError } from "./disclosureRegistry";
import {
  DISCLAIMER_DOCUMENT_TEMPLATE,
  DISCLAIMER_WORKSHEET,
} from "./legalDisclaimers";
import { clock } from "../utils/clock";

function formatCurrency(amount: number | string): string {
  const num = typeof amount === "string" ? parseFloat(amount) : amount;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(num || 0);
}

function formatDate(date: Date | string | null | undefined): string {
  if (!date) return "N/A";
  return format(new Date(date), "MMMM d, yyyy");
}

function addHeader(doc: jsPDF, orgName: string, y: number = 20): number {
  doc.setFontSize(24);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(34, 139, 87);
  doc.text(orgName || "RangeMeridian", 20, y);
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(100, 100, 100);
  doc.text(orgName, 20, y + 8);
  doc.text(`Generated: ${format(clock.now(), "MMMM d, yyyy")}`, 20, y + 14);
  
  doc.setDrawColor(200, 200, 200);
  doc.line(20, y + 20, 190, y + 20);
  
  return y + 30;
}

function addSection(doc: jsPDF, title: string, y: number): number {
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text(title, 20, y);
  return y + 8;
}

function addField(doc: jsPDF, label: string, value: string, y: number, x: number = 20): number {
  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(80, 80, 80);
  doc.text(label + ":", x, y);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(40, 40, 40);
  doc.text(value || "N/A", x + 50, y);
  return y + 6;
}

function checkPageBreak(doc: jsPDF, y: number, needed: number = 40): number {
  if (y + needed > 280) {
    doc.addPage();
    return 20;
  }
  return y;
}

/**
 * L1 liability shield — standing disclaimer legend appended at the end of
 * every document this module generates. ADDITIVE only: it never alters the
 * document body, it only appends the "template for attorney review, not
 * legal advice" framing from server/services/legalDisclaimers.ts.
 */
function addDisclaimerLegend(
  doc: jsPDF,
  y: number,
  text: string = DISCLAIMER_DOCUMENT_TEMPLATE
): number {
  y = checkPageBreak(doc, y, 26);
  y += 10;
  doc.setFontSize(7);
  doc.setFont("helvetica", "italic");
  doc.setTextColor(130, 130, 130);
  const lines = doc.splitTextToSize(text, 170);
  doc.text(lines, 20, y);
  return y + lines.length * 3.5;
}

export async function generatePromissoryNote(
  noteId: number,
  organizationId: number
): Promise<Buffer> {
  const note = await storage.getNote(organizationId, noteId);
  if (!note) {
    throw new Error("Note not found");
  }

  const org = await storage.getOrganization(organizationId);
  if (!org) {
    throw new Error("Organization not found");
  }

  let borrower: Lead | undefined;
  if (note.borrowerId) {
    borrower = await storage.getLead(organizationId, note.borrowerId);
  }

  let property: Property | undefined;
  if (note.propertyId) {
    property = await storage.getProperty(organizationId, note.propertyId);
  }

  const doc = new jsPDF();
  let y = addHeader(doc, org.name);

  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("PROMISSORY NOTE", 105, y, { align: "center" });
  y += 15;

  y = addSection(doc, "Borrower Information", y);
  if (borrower) {
    y = addField(doc, "Name", `${borrower.firstName} ${borrower.lastName}`, y);
    y = addField(doc, "Address", borrower.address || "N/A", y);
    y = addField(doc, "City/State", `${borrower.city || ""}, ${borrower.state || ""} ${borrower.zip || ""}`.trim(), y);
    y = addField(doc, "Email", borrower.email || "N/A", y);
    y = addField(doc, "Phone", borrower.phone || "N/A", y);
  } else {
    y = addField(doc, "Borrower ID", String(note.borrowerId || "N/A"), y);
  }
  y += 5;

  y = addSection(doc, "Property Information", y);
  if (property) {
    y = addField(doc, "APN", property.apn, y);
    y = addField(doc, "Address", property.address || "N/A", y);
    y = addField(doc, "County/State", `${property.county}, ${property.state}`, y);
    if (property.legalDescription) {
      y = addField(doc, "Legal Desc.", property.legalDescription.substring(0, 60) + (property.legalDescription.length > 60 ? "..." : ""), y);
    }
    y = addField(doc, "Size", `${property.sizeAcres} acres`, y);
  } else {
    y = addField(doc, "Property ID", String(note.propertyId || "N/A"), y);
  }
  y += 5;

  y = addSection(doc, "Loan Terms", y);
  y = addField(doc, "Principal", formatCurrency(note.originalPrincipal), y);
  y = addField(doc, "Balance", formatCurrency(note.currentBalance), y);
  y = addField(doc, "Interest Rate", `${note.interestRate}% per annum`, y);
  y = addField(doc, "Term", `${note.termMonths} months`, y);
  y = addField(doc, "Monthly Payment", formatCurrency(note.monthlyPayment), y);
  y = addField(doc, "Start Date", formatDate(note.startDate), y);
  y = addField(doc, "First Payment", formatDate(note.firstPaymentDate), y);
  y = addField(doc, "Maturity Date", formatDate(note.maturityDate), y);
  
  if (note.downPayment && Number(note.downPayment) > 0) {
    y = addField(doc, "Down Payment", formatCurrency(note.downPayment), y);
    y = addField(doc, "Down Received", note.downPaymentReceived ? "Yes" : "No", y);
  }
  
  if (note.lateFee && Number(note.lateFee) > 0) {
    y = addField(doc, "Late Fee", formatCurrency(note.lateFee), y);
    // `note.gracePeriodDays || 10` printed "Grace Period: 10 days" for a note
    // whose record says 0 (the `||` fires on zero) and for one that states no
    // term at all — while acquiredNoteAging measured the same note's
    // delinquency against ZERO days. One resolver now answers for both.
    const grace = noteGracePeriodDays(note.gracePeriodDays);
    y = addField(
      doc,
      "Grace Period",
      grace === null ? "Not stated on this note" : `${grace} day${grace === 1 ? "" : "s"}`,
      y,
    );
  }
  y += 10;

  y = checkPageBreak(doc, y, 60);
  y = addSection(doc, "Amortization Schedule", y);
  
  const schedule = note.amortizationSchedule || [];
  if (schedule.length > 0) {
    doc.setFontSize(8);
    doc.setFont("helvetica", "bold");
    doc.setTextColor(80, 80, 80);
    
    const tableHeaders = ["#", "Due Date", "Payment", "Principal", "Interest", "Balance", "Status"];
    const colWidths = [10, 30, 25, 25, 25, 30, 20];
    let x = 20;
    
    tableHeaders.forEach((header, i) => {
      doc.text(header, x, y);
      x += colWidths[i];
    });
    y += 5;
    
    doc.setDrawColor(200, 200, 200);
    doc.line(20, y, 190, y);
    y += 4;
    
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    
    const maxRows = Math.min(schedule.length, 24);
    for (let i = 0; i < maxRows; i++) {
      y = checkPageBreak(doc, y, 5);
      const row = schedule[i];
      x = 20;
      
      doc.text(String(row.paymentNumber), x, y);
      doc.text(row.dueDate ? format(new Date(row.dueDate), "MM/dd/yyyy") : "", x + colWidths[0], y);
      doc.text(formatCurrency(row.payment), x + colWidths[0] + colWidths[1], y);
      doc.text(formatCurrency(row.principal), x + colWidths[0] + colWidths[1] + colWidths[2], y);
      doc.text(formatCurrency(row.interest), x + colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3], y);
      doc.text(formatCurrency(row.balance), x + colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3] + colWidths[4], y);
      doc.text(row.status || "pending", x + colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3] + colWidths[4] + colWidths[5], y);
      
      y += 4;
    }
    
    if (schedule.length > maxRows) {
      doc.setFont("helvetica", "italic");
      doc.text(`... and ${schedule.length - maxRows} more payments`, 20, y + 4);
      y += 8;
    }
  } else {
    doc.setFontSize(10);
    doc.setFont("helvetica", "italic");
    doc.text("No amortization schedule available", 20, y);
    y += 6;
  }

  y = checkPageBreak(doc, y, 50);
  y += 20;
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(40, 40, 40);
  
  doc.text("_________________________________", 20, y);
  doc.text("_________________________________", 110, y);
  y += 6;
  doc.text("Borrower Signature", 20, y);
  doc.text("Lender Signature", 110, y);
  y += 10;
  doc.text("Date: _______________", 20, y);
  doc.text("Date: _______________", 110, y);

  addDisclaimerLegend(doc, y);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

export async function generateWarrantyDeed(
  propertyId: number,
  organizationId: number
): Promise<Buffer> {
  const property = await storage.getProperty(organizationId, propertyId);
  if (!property) {
    throw new Error("Property not found");
  }

  const org = await storage.getOrganization(organizationId);
  if (!org) {
    throw new Error("Organization not found");
  }

  let seller: Lead | undefined;
  if (property.sellerId) {
    seller = await storage.getLead(organizationId, property.sellerId);
  }

  let buyer: Lead | undefined;
  if (property.buyerId) {
    buyer = await storage.getLead(organizationId, property.buyerId);
  }

  // Carla Mendoza fix (2026-05-27): pull state-specific warranty + granting
  // clauses instead of the generic full-warranty boilerplate. A general
  // warranty deed warrants title against ALL claims (including pre-
  // grantor claims). On a wholesale / double-close where the wholesaler
  // owned title for 9 minutes via a transactional funder, the wholesaler
  // cannot meaningfully defend the warranty against pre-acquisition
  // defects. Pulling the state config also gets us the correct
  // California "grant deed" language (CA does NOT use warranty deeds —
  // grant deed is the equivalent with two implied statutory covenants).
  const stateConfig = property.state ? getStateConfig(property.state) : null;
  const isCaliforniaGrantDeed =
    stateConfig?.primaryDeedType === "grant_deed";

  const doc = new jsPDF();
  let y = addHeader(doc, org.name);

  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text(
    isCaliforniaGrantDeed ? "GRANT DEED" : "WARRANTY DEED",
    105,
    y,
    { align: "center" },
  );
  y += 12;

  // Carla Mendoza fix: prominent pre-execution notice about warranty
  // implications. This is a real-world UPL-adjacent risk: a wholesaler
  // signs a full warranty deed on raw land they held for 24 hours, the
  // back-chain has a forgotten 1957 easement, and the grantee comes
  // back two years later with a title-defect claim against the
  // wholesaler personally. Special-warranty or quitclaim is often the
  // right tool for a flip; the operator should make that decision
  // consciously.
  doc.setFontSize(9);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(180, 70, 30);
  doc.text("PRE-EXECUTION NOTICE — READ BEFORE SIGNING", 105, y, { align: "center" });
  y += 5;
  doc.setFont("helvetica", "normal");
  doc.setTextColor(80, 60, 30);
  const noticeText =
    `${isCaliforniaGrantDeed
      ? "A California grant deed carries two implied statutory covenants under Cal. Civ. Code § 1113: (1) Grantor has not previously conveyed the estate, and (2) the estate is free from encumbrances made by Grantor. "
      : "A general warranty deed warrants title against ALL claims, including pre-grantor claims you did not create. "}` +
    "If you have held this property only briefly (raw-land flip, double-close, or wholesale assignment), consult counsel about whether a special-warranty deed or quitclaim deed is the appropriate instrument. RangeMeridian generates the template you request; it does not warrant that this is the correct deed type for your transaction. Not legal advice.";
  const splitNotice = doc.splitTextToSize(noticeText, 170);
  doc.text(splitNotice, 20, y);
  y += splitNotice.length * 4 + 6;

  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(40, 40, 40);

  const introText = `This ${
    isCaliforniaGrantDeed ? "GRANT DEED" : "WARRANTY DEED"
  } is made on ${format(clock.now(), "MMMM d, yyyy")}, by and between the Grantor(s) and Grantee(s) named below, for the property described herein.`;
  const splitIntro = doc.splitTextToSize(introText, 170);
  doc.text(splitIntro, 20, y);
  y += splitIntro.length * 5 + 10;

  y = addSection(doc, "Grantor (Seller) Information", y);
  if (seller) {
    y = addField(doc, "Name", `${seller.firstName} ${seller.lastName}`, y);
    y = addField(doc, "Address", seller.address || "N/A", y);
    y = addField(doc, "City/State", `${seller.city || ""}, ${seller.state || ""} ${seller.zip || ""}`.trim(), y);
  } else {
    y = addField(doc, "Name", "_________________________________", y);
    y = addField(doc, "Address", "_________________________________", y);
    y = addField(doc, "City/State", "_________________________________", y);
  }
  y += 5;

  y = addSection(doc, "Grantee (Buyer) Information", y);
  if (buyer) {
    y = addField(doc, "Name", `${buyer.firstName} ${buyer.lastName}`, y);
    y = addField(doc, "Address", buyer.address || "N/A", y);
    y = addField(doc, "City/State", `${buyer.city || ""}, ${buyer.state || ""} ${buyer.zip || ""}`.trim(), y);
  } else {
    y = addField(doc, "Name", org.name, y);
    const settings = org.settings as any;
    y = addField(doc, "Address", settings?.companyAddress || "_________________________________", y);
  }
  y += 5;

  y = addSection(doc, "Property Description", y);
  y = addField(doc, "APN", property.apn, y);
  y = addField(doc, "Address", property.address || "N/A", y);
  y = addField(doc, "County", property.county, y);
  y = addField(doc, "State", property.state, y);
  y = addField(doc, "Size", `${property.sizeAcres} acres`, y);
  
  if (property.subdivision) {
    y = addField(doc, "Subdivision", property.subdivision, y);
  }
  if (property.lotNumber) {
    y = addField(doc, "Lot Number", property.lotNumber, y);
  }
  y += 5;

  if (property.legalDescription) {
    y = addSection(doc, "Legal Description", y);
    doc.setFontSize(9);
    doc.setFont("helvetica", "normal");
    const splitDesc = doc.splitTextToSize(property.legalDescription, 170);
    doc.text(splitDesc, 20, y);
    y += splitDesc.length * 4 + 10;
  }

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "Consideration", y);
  if (property.purchasePrice) {
    y = addField(doc, "Purchase Price", formatCurrency(property.purchasePrice), y);
  } else {
    y = addField(doc, "Purchase Price", "$_________________", y);
  }
  if (property.purchaseDate) {
    y = addField(doc, "Date of Sale", formatDate(property.purchaseDate), y);
  }
  y += 10;

  y = checkPageBreak(doc, y, 60);
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");

  // Carla Mendoza fix: use the state-specific granting/habendum/warranty
  // clauses when we have them, with the generic full-warranty text as
  // fallback. This keeps CA emitting a grant-deed-style clause + the
  // statutory § 1113 covenants instead of a full warranty deed
  // (which is malpractice-adjacent in CA).
  const grantingClause = stateConfig?.grantingClause
    ? `The Grantor(s) ${stateConfig.grantingClause} the Grantee(s)`
    : "The Grantor(s) hereby convey(s) and warrant(s) to the Grantee(s)";
  const habendumClause = stateConfig?.haberendumClause
    ? `${stateConfig.haberendumClause} to the Grantee(s), their heirs and assigns forever.`
    : "their heirs and assigns forever, together with all and singular the rights, members and appurtenances thereto belonging.";
  const warrantyClauseText = stateConfig?.warrantyClause
    ? `Grantor ${stateConfig.warrantyClause}`
    : "Grantor warrants the title against the lawful claims of all persons whomsoever.";

  const warrantyText = `${grantingClause} the above-described property. ${habendumClause}\n\n${warrantyClauseText}`;
  const splitWarranty = doc.splitTextToSize(warrantyText, 170);
  doc.text(splitWarranty, 20, y);
  y += splitWarranty.length * 5 + 20;

  y = checkPageBreak(doc, y, 50);
  
  doc.text("_________________________________", 20, y);
  doc.text("_________________________________", 110, y);
  y += 6;
  doc.text("Grantor Signature", 20, y);
  doc.text("Grantee Signature", 110, y);
  y += 10;
  doc.text("Date: _______________", 20, y);
  doc.text("Date: _______________", 110, y);
  y += 20;

  y = checkPageBreak(doc, y, 40);
  doc.setFont("helvetica", "bold");
  doc.text("NOTARY ACKNOWLEDGMENT", 20, y);
  y += 8;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  const notaryText = `State of _________________, County of _________________

On this _____ day of _________________, 20____, before me personally appeared _________________________________, known to me (or proved to me on the basis of satisfactory evidence) to be the person(s) whose name(s) is/are subscribed to the within instrument and acknowledged to me that he/she/they executed the same in his/her/their authorized capacity(ies), and that by his/her/their signature(s) on the instrument the person(s), or the entity upon behalf of which the person(s) acted, executed the instrument.

WITNESS my hand and official seal.

_________________________________
Notary Public`;
  
  const splitNotary = doc.splitTextToSize(notaryText, 170);
  doc.text(splitNotary, 20, y);
  y += splitNotary.length * 4;

  addDisclaimerLegend(doc, y);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

export async function generateOfferLetter(
  leadId: number,
  propertyId: number,
  organizationId: number,
  offerDetails?: {
    offerAmount?: number;
    earnestMoney?: number;
    closingDate?: string;
    contingencies?: string[];
    additionalTerms?: string;
  }
): Promise<Buffer> {
  const lead = await storage.getLead(organizationId, leadId);
  if (!lead) {
    throw new Error("Lead not found");
  }

  const property = await storage.getProperty(organizationId, propertyId);
  if (!property) {
    throw new Error("Property not found");
  }

  const org = await storage.getOrganization(organizationId);
  if (!org) {
    throw new Error("Organization not found");
  }

  const doc = new jsPDF();
  let y = addHeader(doc, org.name);

  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("LETTER OF INTENT TO PURCHASE", 105, y, { align: "center" });
  y += 15;

  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(40, 40, 40);
  
  doc.text(`Date: ${format(clock.now(), "MMMM d, yyyy")}`, 20, y);
  y += 10;
  
  doc.text("Dear " + lead.firstName + " " + lead.lastName + ",", 20, y);
  y += 10;
  
  const introText = `We are pleased to present this offer to purchase your property located in ${property.county} County, ${property.state}. This letter outlines the key terms of our proposed purchase.`;
  const splitIntro = doc.splitTextToSize(introText, 170);
  doc.text(splitIntro, 20, y);
  y += splitIntro.length * 5 + 10;

  y = addSection(doc, "Property Details", y);
  y = addField(doc, "APN", property.apn, y);
  if (property.address) {
    y = addField(doc, "Address", property.address, y);
  }
  y = addField(doc, "County/State", `${property.county}, ${property.state}`, y);
  y = addField(doc, "Size", `${property.sizeAcres} acres`, y);
  if (property.legalDescription) {
    const shortDesc = property.legalDescription.substring(0, 80) + (property.legalDescription.length > 80 ? "..." : "");
    y = addField(doc, "Legal Desc.", shortDesc, y);
  }
  y += 5;

  y = addSection(doc, "Offer Terms", y);
  
  // THE GENERATOR DOES NOT INVENT THE PRICE.
  //
  // This read `offerDetails?.offerAmount || Number(property.assessedValue || 0) * 0.3`,
  // so a caller that supplied no amount got one of two fabrications printed on
  // a document meant to reach a seller: 30% of assessed value — an invented
  // pricing rule with no provenance and no operator override — or, when the
  // county had published no assessed value, `formatCurrency(0)`, putting
  // "$0.00" in the Offer Price field of a signed-looking instrument.
  //
  // The offer price is the single most important number on the page and the
  // document generator has no standing to decide it. Refusing is the only
  // honest option: there is no version of this page that is correct without it.
  const offerAmount = offerDetails?.offerAmount;
  if (typeof offerAmount !== "number" || !Number.isFinite(offerAmount) || offerAmount <= 0) {
    throw new Error(
      "Refusing to generate an offer letter without an offer amount: the price " +
        "is the document's whole point, and deriving one from assessed value " +
        "would put a number on it that nobody chose.",
    );
  }
  y = addField(doc, "Offer Price", formatCurrency(offerAmount), y);
  
  if (offerDetails?.earnestMoney) {
    y = addField(doc, "Earnest Money", formatCurrency(offerDetails.earnestMoney), y);
  }
  
  const closingDate = offerDetails?.closingDate || format(new Date(clock.nowMs() + 30 * 24 * 60 * 60 * 1000), "MMMM d, yyyy");
  y = addField(doc, "Closing Date", closingDate, y);
  y = addField(doc, "Closing Costs", "Buyer to pay all closing costs", y);
  y += 5;

  y = addSection(doc, "Contingencies", y);
  const contingencies = offerDetails?.contingencies || [
    "Clear and marketable title",
    "Satisfactory title commitment",
    "No outstanding liens or encumbrances"
  ];
  
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  contingencies.forEach((contingency, i) => {
    doc.text(`${i + 1}. ${contingency}`, 25, y);
    y += 5;
  });
  y += 5;

  y = checkPageBreak(doc, y, 60);
  
  y = addSection(doc, "Buyer Information", y);
  y = addField(doc, "Company", org.name, y);
  const settings = org.settings as any;
  if (settings?.companyAddress) {
    y = addField(doc, "Address", settings.companyAddress, y);
  }
  if (settings?.companyPhone) {
    y = addField(doc, "Phone", settings.companyPhone, y);
  }
  if (settings?.companyEmail) {
    y = addField(doc, "Email", settings.companyEmail, y);
  }
  y += 10;

  if (offerDetails?.additionalTerms) {
    y = addSection(doc, "Additional Terms", y);
    const splitTerms = doc.splitTextToSize(offerDetails.additionalTerms, 170);
    doc.text(splitTerms, 20, y);
    y += splitTerms.length * 5 + 10;
  }

  y = checkPageBreak(doc, y, 50);
  
  const closingText = `This offer is valid for 14 days from the date above. We look forward to working with you on this transaction. Please feel free to contact us with any questions.`;
  const splitClosing = doc.splitTextToSize(closingText, 170);
  doc.text(splitClosing, 20, y);
  y += splitClosing.length * 5 + 10;
  
  doc.text("Sincerely,", 20, y);
  y += 15;
  
  doc.text("_________________________________", 20, y);
  y += 6;
  doc.text(org.name, 20, y);
  y += 20;

  doc.setFont("helvetica", "bold");
  doc.text("SELLER ACCEPTANCE", 20, y);
  y += 10;
  doc.setFont("helvetica", "normal");
  
  doc.text("I/We accept this offer and agree to the terms stated above.", 20, y);
  y += 15;
  
  doc.text("_________________________________", 20, y);
  doc.text("Date: _______________", 110, y);
  y += 6;
  doc.text("Seller Signature", 20, y);

  addDisclaimerLegend(doc, y);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

export async function generateSettlementStatement(
  propertyId: number,
  organizationId: number,
  settlementDetails?: {
    purchasePrice?: number;
    closingDate?: string;
    buyerName?: string;
    sellerName?: string;
    earnestMoney?: number;
    titleInsurance?: number;
    recordingFees?: number;
    escrowFees?: number;
    transferTax?: number;
    prorations?: Array<{ description: string; buyerCredit?: number; sellerDebit?: number }>;
    additionalCosts?: Array<{ description: string; amount: number; paidBy: "buyer" | "seller" }>;
  }
): Promise<Buffer> {
  const property = await storage.getProperty(organizationId, propertyId);
  if (!property) {
    throw new Error("Property not found");
  }

  const org = await storage.getOrganization(organizationId);
  if (!org) {
    throw new Error("Organization not found");
  }

  let seller: Lead | undefined;
  if (property.sellerId) {
    seller = await storage.getLead(organizationId, property.sellerId);
  }

  let buyer: Lead | undefined;
  if (property.buyerId) {
    buyer = await storage.getLead(organizationId, property.buyerId);
  }

  const doc = new jsPDF();
  let y = addHeader(doc, org.name);

  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("SETTLEMENT STATEMENT", 105, y, { align: "center" });
  y += 6;
  doc.setFontSize(10);
  doc.setFont("helvetica", "italic");
  doc.text("(HUD-1 Style)", 105, y, { align: "center" });
  y += 15;

  const purchasePrice = settlementDetails?.purchasePrice || Number(property.purchasePrice) || 0;
  const closingDate = settlementDetails?.closingDate || format(clock.now(), "MMMM d, yyyy");
  const buyerName = settlementDetails?.buyerName || (buyer ? `${buyer.firstName} ${buyer.lastName}` : org.name);
  const sellerName = settlementDetails?.sellerName || (seller ? `${seller.firstName} ${seller.lastName}` : "_________________");

  y = addSection(doc, "Transaction Details", y);
  y = addField(doc, "Property", `${property.county} County, ${property.state}`, y);
  y = addField(doc, "APN", property.apn, y);
  if (property.address) {
    y = addField(doc, "Address", property.address, y);
  }
  y = addField(doc, "Closing Date", closingDate, y);
  y += 5;

  y = addSection(doc, "Parties", y);
  y = addField(doc, "Buyer", buyerName, y);
  y = addField(doc, "Seller", sellerName, y);
  y += 10;

  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text("SUMMARY OF BORROWER'S TRANSACTION", 20, y);
  y += 10;

  let buyerTotal = purchasePrice;
  const earnestMoney = settlementDetails?.earnestMoney || 0;
  const titleInsurance = settlementDetails?.titleInsurance || 0;
  const recordingFees = settlementDetails?.recordingFees || 75;
  const escrowFees = settlementDetails?.escrowFees || 250;
  const transferTax = settlementDetails?.transferTax || 0;

  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.text("GROSS AMOUNT DUE FROM BUYER", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  y = addField(doc, "Purchase Price", formatCurrency(purchasePrice), y);
  y += 3;

  doc.setFont("helvetica", "bold");
  doc.text("AMOUNTS PAID BY/FOR BUYER", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  
  let buyerCredits = earnestMoney;
  if (earnestMoney > 0) {
    y = addField(doc, "Earnest Money", formatCurrency(earnestMoney), y);
  }
  
  const prorations = settlementDetails?.prorations || [];
  prorations.forEach(p => {
    if (p.buyerCredit) {
      y = addField(doc, p.description, formatCurrency(p.buyerCredit), y);
      buyerCredits += p.buyerCredit;
    }
  });
  y += 5;

  doc.setFont("helvetica", "bold");
  doc.text("BUYER'S CLOSING COSTS", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  
  let buyerCosts = 0;
  if (titleInsurance > 0) {
    y = addField(doc, "Title Insurance", formatCurrency(titleInsurance), y);
    buyerCosts += titleInsurance;
  }
  if (recordingFees > 0) {
    y = addField(doc, "Recording Fees", formatCurrency(recordingFees), y);
    buyerCosts += recordingFees;
  }
  if (escrowFees > 0) {
    y = addField(doc, "Escrow/Settlement Fee", formatCurrency(escrowFees), y);
    buyerCosts += escrowFees;
  }

  const additionalCosts = settlementDetails?.additionalCosts || [];
  additionalCosts.filter(c => c.paidBy === "buyer").forEach(c => {
    y = addField(doc, c.description, formatCurrency(c.amount), y);
    buyerCosts += c.amount;
  });

  buyerTotal = purchasePrice + buyerCosts - buyerCredits;
  y += 5;
  
  doc.setDrawColor(100, 100, 100);
  doc.line(20, y, 190, y);
  y += 6;
  doc.setFont("helvetica", "bold");
  y = addField(doc, "TOTAL DUE FROM BUYER", formatCurrency(buyerTotal), y);
  y += 10;

  y = checkPageBreak(doc, y, 80);

  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text("SUMMARY OF SELLER'S TRANSACTION", 20, y);
  y += 10;

  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.text("GROSS AMOUNT DUE TO SELLER", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  y = addField(doc, "Purchase Price", formatCurrency(purchasePrice), y);
  y += 3;

  let sellerCosts = 0;
  doc.setFont("helvetica", "bold");
  doc.text("SELLER'S CLOSING COSTS", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");

  if (transferTax > 0) {
    y = addField(doc, "Transfer Tax", formatCurrency(transferTax), y);
    sellerCosts += transferTax;
  }

  additionalCosts.filter(c => c.paidBy === "seller").forEach(c => {
    y = addField(doc, c.description, formatCurrency(c.amount), y);
    sellerCosts += c.amount;
  });

  prorations.forEach(p => {
    if (p.sellerDebit) {
      y = addField(doc, p.description, formatCurrency(p.sellerDebit), y);
      sellerCosts += p.sellerDebit;
    }
  });

  const sellerNet = purchasePrice - sellerCosts;
  y += 5;
  doc.setDrawColor(100, 100, 100);
  doc.line(20, y, 190, y);
  y += 6;
  doc.setFont("helvetica", "bold");
  y = addField(doc, "NET TO SELLER", formatCurrency(sellerNet), y);
  y += 20;

  y = checkPageBreak(doc, y, 50);

  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text("I/We have carefully reviewed this Settlement Statement and acknowledge its accuracy.", 20, y);
  y += 15;

  doc.text("_________________________________", 20, y);
  doc.text("_________________________________", 110, y);
  y += 6;
  doc.text("Buyer Signature", 20, y);
  doc.text("Seller Signature", 110, y);
  y += 10;
  doc.text("Date: _______________", 20, y);
  doc.text("Date: _______________", 110, y);

  // Settlement figures are a computed worksheet, not counsel work-product.
  addDisclaimerLegend(doc, y, DISCLAIMER_WORKSHEET);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

export async function generatePropertyFlyer(
  propertyId: number,
  organizationId: number,
  flyerDetails?: {
    headline?: string;
    price?: number;
    priceLabel?: string;
    highlights?: string[];
    contactName?: string;
    contactPhone?: string;
    contactEmail?: string;
    qrCodePlaceholder?: boolean;
  }
): Promise<Buffer> {
  const property = await storage.getProperty(organizationId, propertyId);
  if (!property) {
    throw new Error("Property not found");
  }

  const org = await storage.getOrganization(organizationId);
  if (!org) {
    throw new Error("Organization not found");
  }

  const doc = new jsPDF();
  
  doc.setFillColor(34, 139, 87);
  doc.rect(0, 0, 210, 50, "F");
  
  doc.setFontSize(28);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(255, 255, 255);
  const headline = flyerDetails?.headline || "LAND FOR SALE";
  doc.text(headline, 105, 25, { align: "center" });
  
  doc.setFontSize(14);
  doc.setFont("helvetica", "normal");
  doc.text(`${property.sizeAcres} Acres in ${property.county} County, ${property.state}`, 105, 38, { align: "center" });
  
  let y = 60;
  
  doc.setFillColor(240, 240, 240);
  doc.rect(15, y, 180, 70, "F");
  
  doc.setFontSize(12);
  doc.setTextColor(100, 100, 100);
  doc.text("PROPERTY PHOTO", 105, y + 35, { align: "center" });
  doc.setFontSize(10);
  doc.text("[ Insert property photo here ]", 105, y + 45, { align: "center" });
  
  y += 80;
  
  doc.setFontSize(36);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(34, 139, 87);
  const price = flyerDetails?.price || Number(property.listPrice) || Number(property.marketValue) || 0;
  const priceLabel = flyerDetails?.priceLabel || "Asking Price";
  doc.text(formatCurrency(price), 105, y, { align: "center" });
  
  doc.setFontSize(12);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(100, 100, 100);
  doc.text(priceLabel, 105, y + 8, { align: "center" });
  
  y += 25;
  
  doc.setDrawColor(200, 200, 200);
  doc.line(20, y, 190, y);
  y += 10;
  
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("PROPERTY DETAILS", 20, y);
  y += 10;
  
  doc.setFontSize(11);
  doc.setFont("helvetica", "normal");
  
  const details: [string, string][] = [
    ["Location", `${property.county} County, ${property.state}`],
    ["APN", property.apn],
    ["Size", `${property.sizeAcres} acres`],
  ];
  
  if (property.address) {
    details.push(["Address", property.address]);
  }
  if (property.zoning) {
    details.push(["Zoning", property.zoning]);
  }
  if (property.roadAccess) {
    details.push(["Road Access", property.roadAccess]);
  }
  if (property.terrain) {
    details.push(["Terrain", property.terrain]);
  }
  
  details.forEach(([label, value]) => {
    doc.setFont("helvetica", "bold");
    doc.text(`${label}:`, 25, y);
    doc.setFont("helvetica", "normal");
    doc.text(String(value), 70, y);
    y += 7;
  });
  
  y += 5;
  
  const highlights = flyerDetails?.highlights || property.highlights || [
    "Great investment opportunity",
    "Clear title",
    "No HOA restrictions",
  ];
  
  if (highlights.length > 0) {
    doc.setFontSize(14);
    doc.setFont("helvetica", "bold");
    doc.text("HIGHLIGHTS", 20, y);
    y += 8;
    
    doc.setFontSize(10);
    doc.setFont("helvetica", "normal");
    highlights.forEach((highlight) => {
      doc.setFillColor(34, 139, 87);
      doc.circle(25, y - 2, 2, "F");
      doc.text(String(highlight), 30, y);
      y += 6;
    });
  }
  
  y = Math.max(y + 10, 230);
  
  doc.setDrawColor(200, 200, 200);
  doc.line(20, y, 190, y);
  y += 10;
  
  doc.setFontSize(14);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("CONTACT INFORMATION", 20, y);
  y += 10;
  
  const settings = org.settings as any;
  const contactName = flyerDetails?.contactName || org.name;
  const contactPhone = flyerDetails?.contactPhone || settings?.companyPhone || "";
  const contactEmail = flyerDetails?.contactEmail || settings?.companyEmail || "";
  
  doc.setFontSize(12);
  doc.setFont("helvetica", "normal");
  doc.text(contactName, 20, y);
  y += 6;
  
  if (contactPhone) {
    doc.text(`Phone: ${contactPhone}`, 20, y);
    y += 6;
  }
  if (contactEmail) {
    doc.text(`Email: ${contactEmail}`, 20, y);
    y += 6;
  }
  
  if (flyerDetails?.qrCodePlaceholder !== false) {
    doc.setFillColor(240, 240, 240);
    doc.rect(145, 240, 45, 45, "F");
    doc.setFontSize(8);
    doc.setTextColor(100, 100, 100);
    doc.text("QR CODE", 167.5, 265, { align: "center" });
    doc.text("[ Scan for more info ]", 167.5, 272, { align: "center" });
  }
  
  doc.setFillColor(34, 139, 87);
  doc.rect(0, 287, 210, 10, "F");
  doc.setFontSize(8);
  doc.setTextColor(255, 255, 255);
  doc.text(`Generated by RangeMeridian | ${format(clock.now(), "MMMM yyyy")}`, 105, 293, { align: "center" });

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

// ─── Deed of Trust ───────────────────────────────────────────────────────────

export interface DeedOfTrustData {
  trustorName: string;
  trustorAddress: string;
  beneficiaryName: string;
  beneficiaryAddress: string;
  trusteeName: string;
  trusteeAddress: string;
  propertyAddress: string;
  propertyDescription: string; // APN / legal description
  loanAmount: number;
  interestRate: number;
  maturityDate: string;
  county: string;
  state: string;
  executionDate: string;
  orgName: string;
}

export async function generateDeedOfTrust(data: DeedOfTrustData): Promise<Buffer> {
  const doc = new jsPDF({ unit: "mm", format: "letter" });
  let y = addHeader(doc, data.orgName);

  // Title
  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("DEED OF TRUST", 105, y, { align: "center" });
  y += 10;

  // Intro paragraph
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.setTextColor(40, 40, 40);
  const introText = `THIS DEED OF TRUST ("Deed") is made as of ${data.executionDate}, by and among ${data.trustorName} ("Trustor"), whose address is ${data.trustorAddress}; ${data.trusteeName} ("Trustee"), whose address is ${data.trusteeAddress}; and ${data.beneficiaryName} ("Beneficiary"), whose address is ${data.beneficiaryAddress}.`;
  const introLines = doc.splitTextToSize(introText, 170);
  doc.text(introLines, 20, y);
  y += introLines.length * 5 + 6;

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "RECITALS", y);
  y += 2;

  y = addField(doc, "Property Address", data.propertyAddress, y);
  y = addField(doc, "Legal Description", data.propertyDescription, y);
  y = addField(doc, "County", data.county, y);
  y = addField(doc, "State", data.state, y);
  y += 4;

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "LOAN TERMS", y);
  y += 2;
  y = addField(doc, "Principal Amount", formatCurrency(data.loanAmount), y);
  y = addField(doc, "Interest Rate", `${data.interestRate}% per annum`, y);
  y = addField(doc, "Maturity Date", data.maturityDate, y);
  y += 6;

  y = checkPageBreak(doc, y, 60);
  y = addSection(doc, "GRANT IN TRUST", y);
  y += 2;
  const grantText = `Trustor hereby irrevocably grants, transfers, conveys and assigns to Trustee, in trust, with power of sale, the Property described above, together with all appurtenances thereto, for the benefit of Beneficiary, as security for the payment and performance of the Note and all other obligations secured hereby.`;
  const grantLines = doc.splitTextToSize(grantText, 170);
  doc.text(grantLines, 20, y);
  y += grantLines.length * 5 + 6;

  y = checkPageBreak(doc, y, 60);
  y = addSection(doc, "SIGNATURES", y);
  y += 6;

  // Trustor signature block
  doc.text("TRUSTOR:", 20, y);
  y += 8;
  doc.line(20, y, 100, y);
  y += 4;
  doc.setFontSize(9);
  doc.text(data.trustorName, 20, y);
  doc.text("Date: _______________", 110, y);
  y += 12;

  // Notary block
  y = checkPageBreak(doc, y, 40);
  doc.setFontSize(10);
  doc.setFont("helvetica", "bold");
  doc.text("ACKNOWLEDGMENT", 20, y);
  y += 6;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  const notaryText = `State of ${data.state}\nCounty of ${data.county}\n\nOn _____________, before me, _________________________, a Notary Public, personally appeared ${data.trustorName}, known to me (or proved on the basis of satisfactory evidence) to be the person(s) whose name(s) is/are subscribed to the within instrument and acknowledged to me that he/she/they executed the same in his/her/their authorized capacity(ies).`;
  const notaryLines = doc.splitTextToSize(notaryText, 170);
  doc.text(notaryLines, 20, y);
  y += notaryLines.length * 4 + 6;
  doc.text("Notary Signature: _______________________   My Commission Expires: ___________", 20, y);

  addDisclaimerLegend(doc, y);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}

// ─── Land Contract (Contract for Deed) ──────────────────────────────────────

export interface LandContractData {
  vendorName: string;       // Seller
  vendorAddress: string;
  vendeeName: string;       // Buyer
  vendeeAddress: string;
  propertyAddress: string;
  propertyDescription: string;
  purchasePrice: number;
  downPayment: number;
  monthlyPayment: number;
  interestRate: number;
  firstPaymentDate: string;
  balloonDate?: string;
  county: string;
  state: string;
  executionDate: string;
  orgName: string;
}

export async function generateLandContract(data: LandContractData): Promise<Buffer> {
  // This template carries no statutory disclosure text. Where the registry
  // names one for a contract for deed in the state being rendered (Texas
  // § 5.069 today), refuse: RangeMeridian does not author statutory language, and
  // a contract for deed without it is the operator's liability, not a draft.
  const requirement = findDisclosureRequirement(data.state ?? "", "contract_for_deed");
  if (requirement) throw new DisclosureRequiredError(requirement);

  const doc = new jsPDF({ unit: "mm", format: "letter" });
  let y = addHeader(doc, data.orgName);

  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.setTextColor(40, 40, 40);
  doc.text("CONTRACT FOR DEED (LAND CONTRACT)", 105, y, { align: "center" });
  y += 12;

  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  const introText = `THIS CONTRACT FOR DEED ("Agreement") is entered into as of ${data.executionDate}, between ${data.vendorName} ("Vendor/Seller") of ${data.vendorAddress}, and ${data.vendeeName} ("Vendee/Buyer") of ${data.vendeeAddress}.`;
  const introLines = doc.splitTextToSize(introText, 170);
  doc.text(introLines, 20, y);
  y += introLines.length * 5 + 6;

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "PROPERTY", y);
  y += 2;
  y = addField(doc, "Property Address", data.propertyAddress, y);
  y = addField(doc, "Description/APN", data.propertyDescription, y);
  y = addField(doc, "County", data.county, y);
  y = addField(doc, "State", data.state, y);
  y += 4;

  y = checkPageBreak(doc, y, 60);
  y = addSection(doc, "PURCHASE TERMS", y);
  y += 2;
  y = addField(doc, "Purchase Price", formatCurrency(data.purchasePrice), y);
  y = addField(doc, "Down Payment", formatCurrency(data.downPayment), y);
  y = addField(doc, "Balance Financed", formatCurrency(data.purchasePrice - data.downPayment), y);
  y = addField(doc, "Monthly Payment", formatCurrency(data.monthlyPayment), y);
  y = addField(doc, "Interest Rate", `${data.interestRate}% per annum`, y);
  y = addField(doc, "First Payment Date", data.firstPaymentDate, y);
  if (data.balloonDate) y = addField(doc, "Balloon Payment Date", data.balloonDate, y);
  y += 6;

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "VENDOR OBLIGATIONS", y);
  y += 2;
  // Carla Mendoza fix (2026-05-27): the prior boilerplate locked Vendor
  // into delivering a WARRANTY DEED at payoff, which is the wrong default
  // for a flipper holding the note. Now defers to the state's primary
  // deed type from STATE_DOCUMENT_CONFIGS — CA gets grant deed, CO/PA
  // get special-warranty, etc. Vendors who explicitly want full warranty
  // can edit the template. Also added the "marketable title" qualifier
  // explicitly limited to encumbrances created by Vendor, which matches
  // the realistic obligation of a contract-for-deed holder who acquired
  // recently.
  const landConfig = data.state ? getStateConfig(data.state) : null;
  const payoffDeedType = landConfig
    ? (landConfig.primaryDeedType === "grant_deed" ? "grant deed"
       : landConfig.primaryDeedType === "special_warranty_deed" ? "special warranty deed"
       : landConfig.primaryDeedType === "limited_warranty_deed" ? "limited warranty deed"
       : landConfig.primaryDeedType === "warranty_deed_with_vendor_lien" ? "warranty deed with vendor's lien"
       : "warranty deed")
    : "warranty deed";
  const vendorText = `Vendor agrees to convey marketable title to Vendee upon full payment of the purchase price. Vendor shall maintain title free of encumbrances created by Vendor during the term of this contract. Upon payoff, Vendor shall deliver a ${payoffDeedType}, which is the standard instrument in ${data.state || "this state"}. Vendor makes no warranty as to defects in title arising prior to Vendor's acquisition that are of public record.`;
  const vendorLines = doc.splitTextToSize(vendorText, 170);
  doc.text(vendorLines, 20, y);
  y += vendorLines.length * 5 + 6;

  y = checkPageBreak(doc, y, 40);
  y = addSection(doc, "VENDEE OBLIGATIONS", y);
  y += 2;
  const vendeeText = `Vendee agrees to make timely payments as specified, maintain the property, pay all taxes and assessments, and maintain adequate insurance. Failure to make payments within 30 days of due date shall constitute default.`;
  const vendeeLines = doc.splitTextToSize(vendeeText, 170);
  doc.text(vendeeLines, 20, y);
  y += vendeeLines.length * 5 + 6;

  y = checkPageBreak(doc, y, 60);
  y = addSection(doc, "SIGNATURES", y);
  y += 8;

  doc.text("VENDOR (Seller):", 20, y);
  doc.text("VENDEE (Buyer):", 110, y);
  y += 10;
  doc.line(20, y, 100, y);
  doc.line(110, y, 190, y);
  y += 4;
  doc.setFontSize(9);
  doc.text(data.vendorName, 20, y);
  doc.text(data.vendeeName, 110, y);
  y += 5;
  doc.text("Date: _______________", 20, y);
  doc.text("Date: _______________", 110, y);

  addDisclaimerLegend(doc, y);

  const arrayBuffer = doc.output("arraybuffer");
  return Buffer.from(arrayBuffer);
}
