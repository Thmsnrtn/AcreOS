/**
 * Document intelligence — OCR, key-term extraction, risk flags, summaries.
 *
 * TENANT-SCOPED (2026-08-13). Every method that resolves a document now takes
 * an `organizationId` and filters on it. Before that, the per-document methods
 * resolved by primary key while `getDocumentsByProperty`, `getDocumentsByDeal`,
 * `searchDocuments` and `uploadDocument` in this same class all took the org —
 * so the split was visible in one file, and the list endpoints prove the
 * scoping was understood.
 *
 * `documentAnalysis` holds the extracted TEXT of contracts, deeds, title
 * reports and closing statements, plus the AI-derived key terms (parties,
 * amounts, dates) and risk flags. Reachable by any authenticated user with a
 * document id, that is one org reading another's paperwork.
 *
 * `extractText` no longer takes a `fileUrl` from its caller. The route was
 * passing `req.query.fileUrl` straight through, and the `data:text/plain`
 * branch DECODES IT AND WRITES IT to `rawText` — so a caller could overwrite
 * another org's document text with content of their choosing, and every
 * downstream analysis (key terms, risks, summary) reads that field. The URL now
 * comes from the stored row. Both existing callers already passed exactly the
 * stored value, so this is behaviour-preserving for them and closes the
 * injection.
 */

import { db } from "../db";
import {
  documentAnalysis,
  properties,
  deals,
  agentEvents,
  type DocumentAnalysis,
  type InsertDocumentAnalysis,
} from "@shared/schema";
import { eq, and, desc, ilike, or } from "drizzle-orm";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { wrapUntrusted } from '../ai/untrustedEnvelope';
import { USER_DATA_SYSTEM_CLAUSE } from '../utils/sanitizePrompt';

import { sanitizePromptInline } from "../utils/sanitizePrompt";
import { clock } from "../utils/clock";
import { notePaxDelivery } from "./paxTurnContext";
import { meteredChatCompletion } from "./aiSpendGuard";
/**
 * Unit 112: uploaded document text is the textbook indirect-injection vector —
 * an attacker authors the PDF, the customer uploads it, and the model reads it
 * as prose. These three surfaces fed `rawText` into the prompt raw. The cap
 * matches what the upload path already truncates to, so the envelope does not
 * silently shorten a document that used to fit.
 */
const MAX_DOC_CHARS = 8000;

/**
 * Thrown when a document id does not belong to the calling organization. The
 * routes render it as 404, not 403: a cross-tenant probe must not be able to
 * tell "exists, not yours" from "never existed".
 */
export class DocumentNotInOrgError extends Error {
  constructor(documentId: number) {
    super(`Document ${documentId} not found in this organization`);
    this.name = "DocumentNotInOrgError";
  }
}

/** What a person is told when a document has not been read or analyzed. */
export const DOCUMENT_ANALYSIS_COPY = {
  not_read: "This document hasn't been read yet. Run the analysis first.",
  no_answer: "The analysis didn't finish, so nothing is known about this document yet. Try again.",
  no_file: "This document has no file to read. Add it again with its file.",
  no_text: "We couldn't find any text in this document. Check that the file opens and is readable, then try again.",
} as const;

/**
 * The document has no extracted text, so nothing has read it. An empty list
 * here used to be shown as "no risks".
 */
export class DocumentNotReadError extends Error {
  constructor() {
    super(DOCUMENT_ANALYSIS_COPY.not_read);
    this.name = "DocumentNotReadError";
  }
}

/** The AI could not read or analyze the document. Never an empty answer. */
export class DocumentAnalysisFailedError extends Error {
  constructor(readonly reason: "no_answer" | "no_file" | "no_text" = "no_answer") {
    super(DOCUMENT_ANALYSIS_COPY[reason]);
    this.name = "DocumentAnalysisFailedError";
  }
}

/**
 * No AI provider is configured. `Errors.internal` detects the code and answers
 * 503 "temporarily unavailable".
 */
function requireAi() {
  const openai = getOpenAIClient();
  if (!openai) throw Object.assign(new Error("No AI provider is configured"), { code: "NO_AI_PROVIDER" });
  return openai;
}

/** The parts of an analysis a page reads back. */
export type SavedAnswer = "keyTerms" | "riskFlags" | "summary";

/** The day after a failed AI call stopped being saved as an empty list. */
const EMPTY_LISTS_ARE_REAL_SINCE = new Date("2026-12-22T00:00:00Z");

/** Written into `rawText` before 2026-12-21 when the text could not be read. It is not the document's text. */
const UNREAD_PLACEHOLDER = "[Placeholder: Text extraction from ";

/** The document's own text, or null when nothing has read it. */
function readText(doc: Pick<DocumentAnalysis, "rawText">): string | null {
  const text = doc.rawText?.trim();
  return !text || text.startsWith(UNREAD_PLACEHOLDER) ? null : text;
}

/** The list a model was asked for. A reply without it is a failed reply, not "none found". */
function listFromReply<T>(content: string | null | undefined, key: string): T[] {
  let list: unknown;
  try {
    list = (JSON.parse(content ?? "") as Record<string, unknown> | null)?.[key];
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list)) throw new DocumentAnalysisFailedError();
  noteAnswer(content);
  return list as T[];
}

/** The model really wrote something: the request is not a failed answer (paxMessageCount.ts). */
function noteAnswer(content: string | null | undefined): void {
  if (content?.trim()) notePaxDelivery();
}

type DocumentType = "deed" | "contract" | "title_report" | "survey" | "note" | "mortgage" | "tax_bill" | "closing_statement";

interface UploadDocumentParams {
  documentType: DocumentType;
  documentName: string;
  fileUrl: string;
  propertyId?: number;
  dealId?: number;
}

interface ExtractedData {
  grantorName?: string;
  granteeName?: string;
  legalDescription?: string;
  recordingInfo?: { book?: string; page?: string; date?: string };
  considerationAmount?: number;
  buyerName?: string;
  sellerName?: string;
  purchasePrice?: number;
  closingDate?: string;
  contingencies?: string[];
  deadlines?: Array<{ name: string; date: string }>;
  principalAmount?: number;
  interestRate?: number;
  term?: number;
  paymentAmount?: number;
  maturityDate?: string;
  collateralDescription?: string;
  taxYear?: number;
  assessedValue?: number;
  taxAmount?: number;
  dueDate?: string;
  exemptions?: string[];
  parties?: Array<{ name: string; role: string }>;
  dates?: Array<{ label: string; date: string }>;
  amounts?: Array<{ label: string; amount: number }>;
  signatures?: string[];
}

interface KeyTerm {
  term: string;
  value: string;
  importance: string;
  pageNumber?: number;
}

interface RiskFlag {
  issue: string;
  severity: string;
  recommendation: string;
}

interface DocumentComparison {
  doc1Id: number;
  doc2Id: number;
  differences: Array<{
    field: string;
    doc1Value: any;
    doc2Value: any;
    significance: string;
  }>;
  summary: string;
}

export class DocumentIntelligenceService {

  async uploadDocument(
    organizationId: number,
    params: UploadDocumentParams
  ): Promise<DocumentAnalysis> {
    const { documentType, documentName, fileUrl, propertyId, dealId } = params;

    const docData: InsertDocumentAnalysis = {
      organizationId,
      documentType,
      documentName,
      fileUrl,
      propertyId: propertyId ?? null,
      dealId: dealId ?? null,
      status: "pending",
    };

    const [document] = await db.insert(documentAnalysis).values(docData).returning();

    await this.logEvent(organizationId, "document_uploaded", {
      documentId: document.id,
      documentType,
      documentName,
      propertyId,
      dealId,
    });

    return document;
  }

  /**
   * Resolve a document WITHIN an organization. Every per-document method goes
   * through here, so a new method cannot accidentally reintroduce the bare-id
   * lookup this file was built on.
   */
  async requireDoc(documentId: number, organizationId: number): Promise<DocumentAnalysis> {
    const [doc] = await db
      .select()
      .from(documentAnalysis)
      .where(
        and(
          eq(documentAnalysis.id, documentId),
          eq(documentAnalysis.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!doc) throw new DocumentNotInOrgError(documentId);
    return doc;
  }

  /**
   * What an analysis has already written about this document, or undefined when
   * the AI still has to be asked. Reading it back costs nothing.
   *
   * A document nobody has read has no answer, whatever its row says: runs before
   * 2026-12-21 saved an empty list when the AI had failed. For the same reason
   * an empty list a run before then finished with is not taken.
   */
  async savedAnswer<K extends SavedAnswer>(documentId: number, organizationId: number, kind: K): Promise<DocumentAnalysis[K] | undefined> {
    const doc = await this.requireDoc(documentId, organizationId);
    const saved = doc[kind];
    if (!saved || !readText(doc)) return undefined;
    if (Array.isArray(saved) && saved.length === 0) {
      if (doc.processedAt && doc.processedAt < EMPTY_LISTS_ARE_REAL_SINCE) return undefined;
    }
    return saved;
  }

  /** The WHERE for any write. Scoping the reads alone would leave the writes open. */
  private ownedBy(documentId: number, organizationId: number) {
    return and(
      eq(documentAnalysis.id, documentId),
      eq(documentAnalysis.organizationId, organizationId),
    );
  }

  async processDocument(documentId: number, organizationId: number): Promise<DocumentAnalysis> {
    const doc = await this.requireDoc(documentId, organizationId);

    await db
      .update(documentAnalysis)
      .set({ status: "processing", updatedAt: clock.now() })
      .where(this.ownedBy(documentId, organizationId));

    await this.logEvent(doc.organizationId, "document_processing_started", {
      documentId,
      documentType: doc.documentType,
    });

    try {
      const rawText = await this.extractText(documentId, organizationId);

      await db
        .update(documentAnalysis)
        .set({ rawText, updatedAt: clock.now() })
        .where(this.ownedBy(documentId, organizationId));

      const extractedData = await this.parseDocument(documentId, organizationId);

      const keyTerms = await this.extractKeyTerms(documentId, organizationId);

      const riskFlags = await this.analyzeRisks(documentId, organizationId);

      // Written with the results it sums up, so opening the document reads it
      // back. A summary that fails does not lose the analysis: it is asked for
      // again when somebody opens the document.
      const summary = await this.askForSummary({ ...doc, rawText, extractedData, keyTerms, riskFlags }, organizationId)
        .catch((err: unknown) => {
          logger.warn("[document-intelligence] summary not written with the analysis", { documentId, err });
          return null;
        });

      const [updatedDoc] = await db
        .update(documentAnalysis)
        .set({
          summary,
          extractedData,
          keyTerms,
          riskFlags,
          status: "completed",
          processedAt: clock.now(),
          updatedAt: clock.now(),
        })
        .where(this.ownedBy(documentId, organizationId))
        .returning();

      await this.logEvent(doc.organizationId, "document_processing_completed", {
        documentId,
        documentType: doc.documentType,
        keyTermsCount: keyTerms.length,
        riskFlagsCount: riskFlags.length,
      });

      return updatedDoc;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      await db
        .update(documentAnalysis)
        .set({ status: "failed", updatedAt: clock.now() })
        .where(this.ownedBy(documentId, organizationId));

      await this.logEvent(doc.organizationId, "document_processing_failed", {
        documentId,
        error: errorMessage,
      });

      throw error;
    }
  }

  async extractText(documentId: number, organizationId: number): Promise<string> {
    const doc = await this.requireDoc(documentId, organizationId);
    // From the STORED row, never from the caller. See the file header: the
    // route forwarded req.query.fileUrl, and the data:text/plain branch below
    // decodes it into rawText — a caller-chosen value written over a document's
    // extracted text, which every later analysis then reads as the document.
    const fileUrl = doc.fileUrl || "";

    // Short-circuit for data: URLs containing pre-extracted text. Used by
    // the persona-test OCR fixture pack (Raj C01) and by any caller that
    // already has clean text and doesn't need the Vision pass.
    if (fileUrl && fileUrl.startsWith("data:text/plain;base64,")) {
      try {
        const b64 = fileUrl.slice("data:text/plain;base64,".length);
        const text = Buffer.from(b64, "base64").toString("utf-8");
        if (!text.trim()) throw new DocumentAnalysisFailedError("no_text");
        await db
          .update(documentAnalysis)
          .set({ rawText: text, ocrConfidence: "1.00", updatedAt: clock.now() })
          .where(this.ownedBy(documentId, organizationId));
        notePaxDelivery();
        return text;
      } catch (err) {
        if (err instanceof DocumentAnalysisFailedError) throw err;
        logger.warn("[document-intelligence] data-URL decode failed", { err });
      }
    }

    if (!fileUrl) throw new DocumentAnalysisFailedError("no_file");
    // A failed read throws. It used to store a placeholder sentence as the
    // document's text, which the risk and key-term passes then read and found
    // nothing in.
    const openai = requireAi();
    const response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Extract all text content from this document image. Return the raw text exactly as it appears.",
            },
            {
              type: "image_url",
              image_url: { url: fileUrl },
            },
          ],
        },
      ],
      max_tokens: 4000,
    }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

    const extractedText = response.choices[0]?.message?.content?.trim() ?? "";
    if (!extractedText) throw new DocumentAnalysisFailedError("no_text");

    await db
      .update(documentAnalysis)
      .set({
        rawText: extractedText,
        ocrConfidence: "0.85",
        updatedAt: clock.now(),
      })
      .where(this.ownedBy(documentId, organizationId));

    noteAnswer(extractedText);
    return extractedText;
  }

  async parseDocument(documentId: number, organizationId: number): Promise<ExtractedData> {
    const doc = await this.requireDoc(documentId, organizationId);

    const rawText = readText(doc);
    const documentType = doc.documentType as DocumentType;
    if (!rawText) throw new DocumentNotReadError();
    const openai = requireAi();

    const prompt = this.getParsingPrompt(documentType);

    const response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: [
        {
          role: "system",
          content: `${USER_DATA_SYSTEM_CLAUSE}\n\nYou are a legal document parser specializing in real estate documents. ${prompt}
          
Return a JSON object with the extracted data. Be precise with amounts, dates, and names.`,
        },
        {
          role: "user",
          content: `Parse the following ${documentType} document and extract the relevant information:\n\n${wrapUntrusted(rawText, `document:${documentType}`, { maxLength: MAX_DOC_CHARS })}`,
        },
      ],
      response_format: { type: "json_object" },
      max_tokens: 2000,
    }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

    try {
      const parsed: unknown = JSON.parse(response.choices[0]?.message?.content ?? "");
      if (typeof parsed === "object" && parsed !== null) {
        noteAnswer(response.choices[0]?.message?.content);
        return parsed as ExtractedData;
      }
    } catch {
      // Not JSON: the same failure as an empty reply.
    }
    throw new DocumentAnalysisFailedError();
  }

  private getParsingPrompt(documentType: DocumentType): string {
    const prompts: Record<DocumentType, string> = {
      deed: `Extract: grantorName (seller), granteeName (buyer), legalDescription, recordingInfo (book, page, date), considerationAmount (purchase price).`,
      contract: `Extract: buyerName, sellerName, purchasePrice, closingDate, contingencies (array of conditions), deadlines (array of {name, date}).`,
      title_report: `Extract: parties involved, any liens or encumbrances, exceptions, legal description.`,
      survey: `Extract: legal description, acreage, boundary descriptions, easements, encroachments.`,
      note: `Extract: principalAmount, interestRate (as decimal), term (in months), paymentAmount, maturityDate.`,
      mortgage: `Extract: principalAmount, interestRate, term, paymentAmount, maturityDate, collateralDescription.`,
      tax_bill: `Extract: taxYear, assessedValue, taxAmount (amount due), dueDate, exemptions (array).`,
      closing_statement: `Extract: buyerName, sellerName, purchasePrice, all fees and adjustments with amounts, closing date.`,
    };

    return prompts[documentType] || "Extract all relevant parties, dates, and amounts from this document.";
  }

  async extractKeyTerms(documentId: number, organizationId: number): Promise<KeyTerm[]> {
    const doc = await this.requireDoc(documentId, organizationId);

    // An empty list means the AI read the document and found none. No text yet,
    // no AI, and a failed call each throw instead.
    const rawText = readText(doc);
    if (!rawText) throw new DocumentNotReadError();
    const openai = requireAi();

    const response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: [
        {
          role: "system",
          content: `${USER_DATA_SYSTEM_CLAUSE}\n\nYou are a legal document analyzer. Extract key terms and clauses from real estate documents.
          
Return a JSON object with a "keyTerms" array containing objects with:
- term: the name/type of the term (e.g., "Purchase Price", "Closing Date", "Earnest Money")
- value: the actual value or text
- importance: "high", "medium", or "low"
- pageNumber: if identifiable, otherwise null`,
        },
        {
          role: "user",
          content: `Extract key terms from this ${doc.documentType} document:\n\n${wrapUntrusted(rawText, `document:${doc.documentType}`, { maxLength: MAX_DOC_CHARS })}`,
        },
      ],
      response_format: { type: "json_object" },
      max_tokens: 1500,
    }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

    const keyTerms = listFromReply<KeyTerm>(response.choices[0]?.message?.content, "keyTerms");
    await this.save(documentId, organizationId, { keyTerms });
    return keyTerms;
  }

  async analyzeRisks(documentId: number, organizationId: number): Promise<RiskFlag[]> {
    const doc = await this.requireDoc(documentId, organizationId);

    // An empty list means the AI read the document and found none. No text yet,
    // no AI, and a failed call each throw instead.
    const rawText = readText(doc);
    if (!rawText) throw new DocumentNotReadError();
    const openai = requireAi();

    const response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: [
        {
          role: "system",
          content: `${USER_DATA_SYSTEM_CLAUSE}\n\nYou are a legal risk analyst specializing in real estate documents. Identify potential issues, red flags, and concerns.
          
Return a JSON object with a "riskFlags" array containing objects with:
- issue: description of the potential problem
- severity: "low", "medium", "high", or "critical"
- recommendation: suggested action to address the issue

Look for: missing signatures, unclear terms, unusual clauses, title issues, lien concerns, deadline conflicts, ambiguous language, missing disclosures.`,
        },
        {
          role: "user",
          content: `Analyze this ${doc.documentType} for potential risks and red flags:\n\n${wrapUntrusted(rawText, `document:${doc.documentType}`, { maxLength: MAX_DOC_CHARS })}`,
        },
      ],
      response_format: { type: "json_object" },
      max_tokens: 1500,
    }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

    const riskFlags = listFromReply<RiskFlag>(response.choices[0]?.message?.content, "riskFlags");
    await this.save(documentId, organizationId, { riskFlags });
    return riskFlags;
  }

  async getDocumentsByProperty(
    organizationId: number,
    propertyId: number
  ): Promise<DocumentAnalysis[]> {
    return await db
      .select()
      .from(documentAnalysis)
      .where(
        and(
          eq(documentAnalysis.organizationId, organizationId),
          eq(documentAnalysis.propertyId, propertyId)
        )
      )
      .orderBy(desc(documentAnalysis.createdAt));
  }

  async getDocumentsByDeal(
    organizationId: number,
    dealId: number
  ): Promise<DocumentAnalysis[]> {
    return await db
      .select()
      .from(documentAnalysis)
      .where(
        and(
          eq(documentAnalysis.organizationId, organizationId),
          eq(documentAnalysis.dealId, dealId)
        )
      )
      .orderBy(desc(documentAnalysis.createdAt));
  }

  async compareDocumentVersions(
    docId1: number,
    docId2: number,
    organizationId: number
  ): Promise<DocumentComparison> {
    // BOTH sides, deliberately. Comparing your own document against another
    // org's would have leaked the foreign one's extracted fields through the
    // diff — and through the gpt-4o summary written from it.
    const [doc1, doc2] = await Promise.all([
      this.requireDoc(docId1, organizationId),
      this.requireDoc(docId2, organizationId),
    ]);

    // Two documents nothing has read have no fields to differ in.
    if (!doc1.extractedData || !doc2.extractedData) throw new DocumentNotReadError();

    const differences: DocumentComparison["differences"] = [];

    const extracted1 = doc1.extractedData;
    const extracted2 = doc2.extractedData;

    const allKeys = Array.from(new Set([...Object.keys(extracted1), ...Object.keys(extracted2)]));

    for (const key of allKeys) {
      const val1 = (extracted1 as Record<string, any>)[key];
      const val2 = (extracted2 as Record<string, any>)[key];

      if (JSON.stringify(val1) !== JSON.stringify(val2)) {
        differences.push({
          field: key,
          doc1Value: val1,
          doc2Value: val2,
          significance: this.assessDifferenceSignificance(key, val1, val2),
        });
      }
    }

    const openai = getOpenAIClient();
    let summary = `Found ${differences.length} difference(s) between documents.`;

    if (openai && differences.length > 0) {
      try {
        const response = await meteredChatCompletion(openai, {
          model: "openai/gpt-4o",
          messages: [
            {
              role: "system",
              content: "Summarize the key differences between two versions of a real estate document in 2-3 sentences.",
            },
            {
              role: "user",
              content: `Document 1: ${sanitizePromptInline(doc1.documentName ?? "")}\nDocument 2: ${sanitizePromptInline(doc2.documentName ?? "")}\n\nDifferences:\n${JSON.stringify(differences, null, 2)}`,
            },
          ],
          max_tokens: 300,
        }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

        summary = response.choices[0]?.message?.content || summary;
      } catch (error) {
        logger.error(`[document-intelligence] Comparison summary error`, error);
      }
    }

    // The differences are the answer, with or without the AI's summary.
    notePaxDelivery();
    return {
      doc1Id: docId1,
      doc2Id: docId2,
      differences,
      summary,
    };
  }

  private assessDifferenceSignificance(field: string, val1: any, val2: any): string {
    const highSignificanceFields = [
      "purchasePrice",
      "principalAmount",
      "closingDate",
      "maturityDate",
      "interestRate",
      "considerationAmount",
    ];

    const mediumSignificanceFields = [
      "contingencies",
      "deadlines",
      "parties",
      "legalDescription",
    ];

    if (highSignificanceFields.includes(field)) {
      return "high";
    }

    if (mediumSignificanceFields.includes(field)) {
      return "medium";
    }

    return "low";
  }

  /** Writes the document's summary and saves it. */
  async generateDocumentSummary(documentId: number, organizationId: number): Promise<string> {
    const summary = await this.askForSummary(await this.requireDoc(documentId, organizationId), organizationId);
    await this.save(documentId, organizationId, { summary });
    return summary;
  }

  /** Keeps an answer the AI gave, so the next visit does not ask again. */
  private async save(documentId: number, organizationId: number, answer: Partial<Pick<DocumentAnalysis, SavedAnswer>>): Promise<void> {
    await db
      .update(documentAnalysis)
      .set({ ...answer, updatedAt: clock.now() })
      .where(this.ownedBy(documentId, organizationId));
  }

  private async askForSummary(doc: DocumentAnalysis, organizationId: number): Promise<string> {
    const rawText = readText(doc);
    if (!rawText) throw new DocumentNotReadError();
    const openai = requireAi();

    const context = {
      type: doc.documentType,
      name: doc.documentName,
      extractedData: doc.extractedData,
      keyTerms: doc.keyTerms,
      riskFlags: doc.riskFlags,
      rawText: rawText.substring(0, 3000),
    };

    const response = await meteredChatCompletion(openai, {
      model: "openai/gpt-4o",
      messages: [
        {
          role: "system",
          content: `You are a real estate document analyst. Provide a clear, concise executive summary of the document in 3-5 sentences. Highlight key terms, parties involved, important dates, and any notable concerns.`,
        },
        {
          role: "user",
          content: `Summarize this ${doc.documentType}:\n\n${JSON.stringify(context, null, 2)}`,
        },
      ],
      max_tokens: 500,
    }, { taskType: "document_intelligence", orgId: organizationId, origin: "customer" });

    const summary = response.choices[0]?.message?.content?.trim();
    if (!summary) throw new DocumentAnalysisFailedError();
    noteAnswer(summary);
    return summary;
  }

  async searchDocuments(
    organizationId: number,
    query: string
  ): Promise<DocumentAnalysis[]> {
    const searchPattern = `%${query}%`;

    const results = await db
      .select()
      .from(documentAnalysis)
      .where(
        and(
          eq(documentAnalysis.organizationId, organizationId),
          or(
            ilike(documentAnalysis.documentName, searchPattern),
            ilike(documentAnalysis.rawText, searchPattern)
          )
        )
      )
      .orderBy(desc(documentAnalysis.createdAt))
      .limit(50);

    return results;
  }

  private async logEvent(
    organizationId: number,
    eventType: string,
    payload: Record<string, any>
  ): Promise<void> {
    try {
      await db.insert(agentEvents).values({
        organizationId,
        eventType,
        eventSource: "document_intelligence",
        payload,
      });
    } catch (error) {
      logger.error(`[document-intelligence] Failed to log event`, error);
    }
  }
}

export const documentIntelligenceService = new DocumentIntelligenceService();
