// IStorage contract — property evaluation (DD assignments, SWOT reports,
// go/no-go memos). Moved VERBATIM out of the IStorage interface in
// server/storage.ts (monolith wave, 2026-12-06); IStorage extends this
// interface, so the declared storage surface is unchanged
// (tests/unit/monolithSplitPreservesPopulation.test.ts). The implementation
// lives in server/storage/evaluationRepo.ts, mixed into
// DatabaseStorage.prototype.

import type {
  DdAssignment,
  InsertDdAssignment,
  SwotReport,
  InsertSwotReport,
  GoNogoMemo,
  InsertGoNogoMemo,
} from "@shared/schema";

export interface EvaluationStorageContract {
  // DD Assignments
  getDDAssignments(organizationId: number): Promise<DdAssignment[]>;
  getDDAssignmentById(organizationId: number, id: number): Promise<DdAssignment | undefined>;
  getDDAssignmentsByProperty(organizationId: number, propertyId: number): Promise<DdAssignment[]>;
  getPendingDDAssignments(organizationId: number): Promise<DdAssignment[]>;
  createDDAssignment(data: InsertDdAssignment): Promise<DdAssignment>;
  updateDDAssignment(organizationId: number, id: number, data: Partial<InsertDdAssignment>): Promise<DdAssignment | undefined>;
  deleteDDAssignment(organizationId: number, id: number): Promise<boolean>;

  // SWOT Reports
  getSwotReports(organizationId: number): Promise<SwotReport[]>;
  getSwotReportById(organizationId: number, id: number): Promise<SwotReport | undefined>;
  getSwotReportByProperty(organizationId: number, propertyId: number): Promise<SwotReport | undefined>;
  createSwotReport(data: InsertSwotReport): Promise<SwotReport>;
  updateSwotReport(organizationId: number, id: number, data: Partial<InsertSwotReport>): Promise<SwotReport | undefined>;

  // Go/No-Go Memos
  getGoNogoMemos(organizationId: number): Promise<GoNogoMemo[]>;
  getGoNogoMemoById(organizationId: number, id: number): Promise<GoNogoMemo | undefined>;
  getGoNogoMemoByProperty(organizationId: number, propertyId: number): Promise<GoNogoMemo | undefined>;
  createGoNogoMemo(data: InsertGoNogoMemo): Promise<GoNogoMemo>;
  updateGoNogoMemo(organizationId: number, id: number, data: Partial<InsertGoNogoMemo>): Promise<GoNogoMemo | undefined>;
}
