import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  documentIntelligenceService,
  DocumentNotInOrgError,
  DocumentNotReadError,
  DocumentAnalysisFailedError,
  DOCUMENT_ANALYSIS_COPY,
  type SavedAnswer,
} from './services/documentIntelligence';
import { Errors } from './utils/errors';
import { getOrganizationId } from './types/request';
import { usageLimitGate, aiByokThresholdGate, refusePlanLimit } from './middleware/usageLimitGate';
import { countPaxMessage, type PaxMessage } from './services/paxMessageCount';
import { paxTurnScope } from './services/paxTurnContext';
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { linkedVisibleTo, mayOpenRecord } from "./services/recordsForViewer";

const router = Router();

// W4.1 — every endpoint below that triggers a gpt-4o call now runs the same
// meter stack as chat (ai_requests limit + BYOK threshold) and counts the
// turn. Doc-intel used to bypass ALL metering — no turn count, no pool, not
// even the platform cost ceiling (raw OpenAI client, no routeAITask).
const aiMeter = [usageLimitGate("ai_requests"), aiByokThresholdGate(), paxTurnScope()] as const;

/**
 * A document id that is not this org's answers 404, not 403 — a probe must not
 * be able to tell "exists, not yours" from "never existed". A document nothing
 * has read is a 422, and an analysis that failed is a 502: neither may answer
 * as an empty list, which the page reads as "none found". Everything else
 * keeps the handler's own 500.
 */
function refuse(res: Response, err: unknown): void {
  if (err instanceof DocumentNotInOrgError) {
    Errors.notFound(res, 'Document');
    return;
  }
  if (err instanceof DocumentNotReadError) {
    Errors.unprocessable(res, DOCUMENT_ANALYSIS_COPY.not_read, { code: "document_not_read" });
    return;
  }
  if (err instanceof DocumentAnalysisFailedError) {
    Errors.badGateway(res, DOCUMENT_ANALYSIS_COPY[err.reason]);
    return;
  }
  Errors.internal(res, err);
}

/**
 * For someone limited to their assigned leads, a document about someone else's
 * lead is one that does not exist. Before the meter, so a refusal costs no
 * message. Nothing is read for anyone else.
 */
async function visibleDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const viewer = await leadViewerForRequest(req);
    if (viewer.scope) {
      const { compareDocumentId } = req.body ?? {};
      for (const id of [routeParam(req.params.id), ...(compareDocumentId === undefined ? [] : [compareDocumentId])]) {
        const document = await documentIntelligenceService.requireDoc(parseInt(id), getOrganizationId(req));
        if (!(await mayOpenRecord(document.organizationId, viewer, document))) throw new DocumentNotInOrgError(document.id);
      }
    }
    next();
  } catch (err) {
    refuse(res, err);
  }
}

/**
 * An analysis saves what it found, so opening the document again reads it back.
 * Before the meter: no AI is asked and no message is used, and a team that has
 * used its messages can still read what it already paid for. Only an answer
 * nobody has saved goes on to the AI.
 */
function savedFirst(kind: SavedAnswer, field: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const saved = await documentIntelligenceService.savedAnswer(parseInt(routeParam(req.params.id)), getOrganizationId(req), kind);
      if (saved === undefined || saved === null) return next();
      res.json({ [field]: saved });
    } catch (err) {
      refuse(res, err);
    }
  };
}

/**
 * One AI document request: counted as a Pax message before it runs, taken
 * back if it produced nothing (paxMessageCount.ts). The service throws when the
 * model gave no usable answer, and notes the answers it really got.
 */
function countAiTurn(work: (req: Request) => Promise<Record<string, unknown>>) {
  return async (req: Request, res: Response): Promise<void> => {
    let message: PaxMessage | null = null;
    try {
      const counted = await countPaxMessage(getOrganizationId(req), { isFounder: req.isFounder });
      if (!counted.ok) return refusePlanLimit(res, counted.usage);
      message = counted.message;
      const body = await work(req);
      await message.settle("no document answer");
      res.json(body);
    } catch (err) {
      // Whatever a step produced on the way, the caller got an error.
      await message?.settle("document analysis failed", false);
      refuse(res, err);
    }
  };
}

// POST /upload — upload and process a document
router.post('/upload', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    if (!org) return Errors.unauthorized(res);
    const { name, documentName, fileUrl, fileType, documentType, propertyId, dealId } = req.body;
    if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId, dealId }))) return Errors.notFound(res, 'Record');
    // Service signature is (organizationId, { documentType, documentName, fileUrl, propertyId, dealId }).
    // Accept either the old shape ({ name, fileType }) or the service's native
    // shape ({ documentName, documentType }) for backward compatibility.
    const doc = await documentIntelligenceService.uploadDocument(org.id, {
      documentType: (documentType || fileType || "contract") as any,
      documentName: documentName || name || "Untitled Document",
      fileUrl: fileUrl || "",
      propertyId: propertyId ? parseInt(propertyId) : undefined,
      dealId: dealId ? parseInt(dealId) : undefined,
    });
    res.json({ document: doc });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// POST /documents/:id/process — run AI analysis pipeline on a document
router.post('/documents/:id/process', visibleDocument, ...aiMeter, countAiTurn(async (req) => {
  const analysis = await documentIntelligenceService.processDocument(
    parseInt(routeParam(req.params.id)),
    getOrganizationId(req),
  );
  return { analysis };
}));

// GET /documents/:id/text — extracted raw text
//
// `...aiMeter` and countAiTurn were missing here, and the W4.1 note above says
// "every endpoint below that triggers a gpt-4o call now runs the same meter
// stack". This one runs OpenAI Vision for OCR, so the note was false about it:
// an unmetered gpt-4o call on the platform account, no turn counted, no pool.
//
// `req.query.fileUrl` is gone. The service reads the URL off the stored row —
// see its header for why forwarding a caller's value was a write primitive, not
// just an odd parameter.
router.get('/documents/:id/text', visibleDocument, ...aiMeter, countAiTurn(async (req) => {
  const text = await documentIntelligenceService.extractText(
    parseInt(routeParam(req.params.id)),
    getOrganizationId(req),
  );
  return { text };
}));

// GET /documents/:id/key-terms — extracted contract key terms
router.get('/documents/:id/key-terms', visibleDocument, savedFirst('keyTerms', 'terms'), ...aiMeter, countAiTurn(async (req) => {
  const terms = await documentIntelligenceService.extractKeyTerms(
    parseInt(routeParam(req.params.id)),
    getOrganizationId(req),
  );
  return { terms };
}));

// GET /documents/:id/risks — risk flags and red flags
router.get('/documents/:id/risks', visibleDocument, savedFirst('riskFlags', 'risks'), ...aiMeter, countAiTurn(async (req) => {
  const risks = await documentIntelligenceService.analyzeRisks(
    parseInt(routeParam(req.params.id)),
    getOrganizationId(req),
  );
  return { risks };
}));

// GET /documents/:id/summary — AI-generated document summary
router.get('/documents/:id/summary', visibleDocument, savedFirst('summary', 'summary'), ...aiMeter, countAiTurn(async (req) => {
  const summary = await documentIntelligenceService.generateDocumentSummary(
    parseInt(routeParam(req.params.id)),
    getOrganizationId(req),
  );
  return { summary };
}));

// GET /properties/:id/documents — all documents for a property
router.get('/properties/:id/documents', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const docs = await documentIntelligenceService.getDocumentsByProperty(org.id, parseInt(routeParam(req.params.id)));
    res.json({ documents: await linkedVisibleTo(org.id, await leadViewerForRequest(req), docs) });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// GET /deals/:id/documents — all documents for a deal
router.get('/deals/:id/documents', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const docs = await documentIntelligenceService.getDocumentsByDeal(org.id, parseInt(routeParam(req.params.id)));
    res.json({ documents: await linkedVisibleTo(org.id, await leadViewerForRequest(req), docs) });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// POST /search — semantic document search
router.post('/search', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { query } = req.body;
    const results = await documentIntelligenceService.searchDocuments(org.id, query);
    res.json({ results: await linkedVisibleTo(org.id, await leadViewerForRequest(req), results) });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// POST /documents/:id/compare — compare two document versions
//
// Metered for the same reason as /text: compareDocumentVersions writes a gpt-4o
// summary of the differences whenever there are any.
router.post('/documents/:id/compare', visibleDocument, ...aiMeter, countAiTurn(async (req) => {
  const { compareDocumentId } = req.body;
  const diff = await documentIntelligenceService.compareDocumentVersions(
    parseInt(routeParam(req.params.id)),
    parseInt(compareDocumentId),
    getOrganizationId(req),
  );
  return { diff };
}));

export default router;
