// IStorage contract — closing & servicing automation (buyer reservations,
// escrow checklists, closing packets, autopay enrollments, delinquency
// escalations). Moved VERBATIM out of the IStorage interface in
// server/storage.ts (monolith wave, 2026-12-06); IStorage extends this
// interface, so the declared storage surface is unchanged
// (tests/unit/monolithSplitPreservesPopulation.test.ts). The implementation
// lives in server/storage/closingServicingRepo.ts, mixed into
// DatabaseStorage.prototype.

import type {
  BuyerReservation,
  InsertBuyerReservation,
  EscrowChecklist,
  InsertEscrowChecklist,
  ClosingPacket,
  InsertClosingPacket,
  AutopayEnrollment,
  InsertAutopayEnrollment,
  DelinquencyEscalation,
  InsertDelinquencyEscalation,
} from "@shared/schema";

export interface ClosingServicingStorageContract {
  // ============================================
  // PHASE 4: CLOSING & SERVICING AUTOMATION
  // ============================================

  // Buyer Reservations
  getBuyerReservations(organizationId: number): Promise<BuyerReservation[]>;
  getBuyerReservationById(organizationId: number, id: number): Promise<BuyerReservation | undefined>;
  getBuyerReservationsByProperty(organizationId: number, propertyId: number): Promise<BuyerReservation[]>;
  createBuyerReservation(data: InsertBuyerReservation): Promise<BuyerReservation>;
  updateBuyerReservation(organizationId: number, id: number, data: Partial<InsertBuyerReservation>): Promise<BuyerReservation | undefined>;
  deleteBuyerReservation(organizationId: number, id: number): Promise<boolean>;

  // Escrow Checklists
  getEscrowChecklists(organizationId: number): Promise<EscrowChecklist[]>;
  getEscrowChecklistById(organizationId: number, id: number): Promise<EscrowChecklist | undefined>;
  getEscrowChecklistByDeal(organizationId: number, dealId: number): Promise<EscrowChecklist | undefined>;
  createEscrowChecklist(data: InsertEscrowChecklist): Promise<EscrowChecklist>;
  updateEscrowChecklist(organizationId: number, id: number, data: Partial<InsertEscrowChecklist>): Promise<EscrowChecklist | undefined>;
  deleteEscrowChecklist(organizationId: number, id: number): Promise<boolean>;

  // Closing Packets
  getClosingPackets(organizationId: number): Promise<ClosingPacket[]>;
  getClosingPacketById(organizationId: number, id: number): Promise<ClosingPacket | undefined>;
  getClosingPacketsByDeal(organizationId: number, dealId: number): Promise<ClosingPacket[]>;
  createClosingPacket(data: InsertClosingPacket): Promise<ClosingPacket>;
  updateClosingPacket(organizationId: number, id: number, data: Partial<InsertClosingPacket>): Promise<ClosingPacket | undefined>;
  deleteClosingPacket(organizationId: number, id: number): Promise<boolean>;

  // Autopay Enrollments
  getAutopayEnrollments(organizationId: number): Promise<AutopayEnrollment[]>;
  getAutopayEnrollmentById(organizationId: number, id: number): Promise<AutopayEnrollment | undefined>;
  getAutopayEnrollmentByNote(organizationId: number, noteId: number): Promise<AutopayEnrollment | undefined>;
  getActiveAutopayEnrollments(organizationId: number): Promise<AutopayEnrollment[]>;
  createAutopayEnrollment(data: InsertAutopayEnrollment): Promise<AutopayEnrollment>;
  updateAutopayEnrollment(organizationId: number, id: number, data: Partial<InsertAutopayEnrollment>): Promise<AutopayEnrollment | undefined>;
  deleteAutopayEnrollment(organizationId: number, id: number): Promise<boolean>;

  // Trust Ledger

  // Delinquency Escalations
  getDelinquencyEscalations(organizationId: number): Promise<DelinquencyEscalation[]>;
  getDelinquencyEscalationById(organizationId: number, id: number): Promise<DelinquencyEscalation | undefined>;
  getDelinquencyEscalationByNote(organizationId: number, noteId: number): Promise<DelinquencyEscalation | undefined>;
  getActiveDelinquencyEscalations(organizationId: number): Promise<DelinquencyEscalation[]>;
  createDelinquencyEscalation(data: InsertDelinquencyEscalation): Promise<DelinquencyEscalation>;
  updateDelinquencyEscalation(organizationId: number, id: number, data: Partial<InsertDelinquencyEscalation>): Promise<DelinquencyEscalation | undefined>;
}
