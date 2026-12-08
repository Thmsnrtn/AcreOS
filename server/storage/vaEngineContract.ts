// IStorage contract — VA replacement engine (marketing lists, offer batches,
// offers, seller communications, ad postings, buyer prequalifications,
// collections, county research). Moved VERBATIM out of the IStorage interface
// in server/storage.ts (monolith wave, 2026-12-06); IStorage extends this
// interface, so the declared storage surface is unchanged
// (tests/unit/monolithSplitPreservesPopulation.test.ts). The implementation
// lives in server/storage/vaEngineRepo.ts, mixed into
// DatabaseStorage.prototype.

import type {
  MarketingList,
  InsertMarketingList,
  OfferBatch,
  InsertOfferBatch,
  Offer,
  InsertOffer,
  SellerCommunication,
  InsertSellerCommunication,
  AdPosting,
  InsertAdPosting,
  BuyerPrequalification,
  InsertBuyerPrequalification,
  CollectionSequence,
  InsertCollectionSequence,
  CollectionEnrollment,
  InsertCollectionEnrollment,
  CountyResearch,
  InsertCountyResearch,
} from "@shared/schema";

export interface VaEngineStorageContract {
  // VA Replacement Engine Tables
  // Marketing Lists
  getMarketingLists(orgId: number): Promise<MarketingList[]>;
  getMarketingListById(orgId: number, id: number): Promise<MarketingList | undefined>;
  createMarketingList(data: InsertMarketingList): Promise<MarketingList>;
  updateMarketingList(orgId: number, id: number, updates: Partial<InsertMarketingList>): Promise<MarketingList>;
  deleteMarketingList(orgId: number, id: number): Promise<void>;

  // Offer Batches
  getOfferBatches(orgId: number): Promise<OfferBatch[]>;
  getOfferBatchById(orgId: number, id: number): Promise<OfferBatch | undefined>;
  createOfferBatch(data: InsertOfferBatch): Promise<OfferBatch>;
  updateOfferBatch(orgId: number, id: number, updates: Partial<InsertOfferBatch>): Promise<OfferBatch>;
  deleteOfferBatch(orgId: number, id: number): Promise<void>;

  // Offers
  getOffers(orgId: number): Promise<Offer[]>;
  getOfferById(orgId: number, id: number): Promise<Offer | undefined>;
  getOffersByBatch(orgId: number, batchId: number): Promise<Offer[]>;
  createOffer(data: InsertOffer): Promise<Offer>;
  updateOffer(orgId: number, id: number, updates: Partial<InsertOffer>): Promise<Offer>;
  deleteOffer(orgId: number, id: number): Promise<void>;

  // Seller Communications
  getSellerCommunications(orgId: number): Promise<SellerCommunication[]>;
  getSellerCommunicationById(orgId: number, id: number): Promise<SellerCommunication | undefined>;
  getSellerCommunicationsByLead(orgId: number, leadId: number): Promise<SellerCommunication[]>;
  createSellerCommunication(data: InsertSellerCommunication): Promise<SellerCommunication>;
  updateSellerCommunication(orgId: number, id: number, updates: Partial<InsertSellerCommunication>): Promise<SellerCommunication>;

  // Ad Postings
  getAdPostings(orgId: number): Promise<AdPosting[]>;
  getAdPostingById(orgId: number, id: number): Promise<AdPosting | undefined>;
  getAdPostingsByProperty(orgId: number, propertyId: number): Promise<AdPosting[]>;
  createAdPosting(data: InsertAdPosting): Promise<AdPosting>;
  updateAdPosting(orgId: number, id: number, updates: Partial<InsertAdPosting>): Promise<AdPosting>;
  deleteAdPosting(orgId: number, id: number): Promise<void>;

  // Buyer Prequalifications
  getBuyerPrequalifications(orgId: number): Promise<BuyerPrequalification[]>;
  getBuyerPrequalificationById(orgId: number, id: number): Promise<BuyerPrequalification | undefined>;
  getBuyerPrequalificationByLead(orgId: number, leadId: number): Promise<BuyerPrequalification | undefined>;
  createBuyerPrequalification(data: InsertBuyerPrequalification): Promise<BuyerPrequalification>;
  updateBuyerPrequalification(orgId: number, id: number, updates: Partial<InsertBuyerPrequalification>): Promise<BuyerPrequalification>;
  deleteBuyerPrequalification(orgId: number, id: number): Promise<void>;

  // Collection Sequences
  getCollectionSequences(orgId: number): Promise<CollectionSequence[]>;
  getCollectionSequenceById(orgId: number, id: number): Promise<CollectionSequence | undefined>;
  getActiveCollectionSequence(orgId: number): Promise<CollectionSequence | undefined>;
  createCollectionSequence(data: InsertCollectionSequence): Promise<CollectionSequence>;
  updateCollectionSequence(orgId: number, id: number, updates: Partial<InsertCollectionSequence>): Promise<CollectionSequence>;
  deleteCollectionSequence(orgId: number, id: number): Promise<void>;

  // Collection Enrollments
  getCollectionEnrollments(orgId: number): Promise<CollectionEnrollment[]>;
  getCollectionEnrollmentById(orgId: number, id: number): Promise<CollectionEnrollment | undefined>;
  getCollectionEnrollmentsByNote(orgId: number, noteId: number): Promise<CollectionEnrollment[]>;
  getCollectionEnrollmentsBySequence(orgId: number, sequenceId: number): Promise<CollectionEnrollment[]>;
  createCollectionEnrollment(data: InsertCollectionEnrollment): Promise<CollectionEnrollment>;
  updateCollectionEnrollment(orgId: number, id: number, updates: Partial<InsertCollectionEnrollment>): Promise<CollectionEnrollment>;

  // County Research
  getCountyResearchList(): Promise<CountyResearch[]>;
  getCountyResearchById(id: number): Promise<CountyResearch | undefined>;
  getCountyResearch(state: string, county: string): Promise<CountyResearch | undefined>;
  createCountyResearch(data: InsertCountyResearch): Promise<CountyResearch>;
  updateCountyResearch(id: number, updates: Partial<InsertCountyResearch>): Promise<CountyResearch>;
}
