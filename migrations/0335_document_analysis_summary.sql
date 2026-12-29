-- 0335 — document_analysis.summary: the AI's summary of a document.
--
-- Risks and key terms were saved by an analysis, the summary never was, so each
-- time a document was opened the summary was written again and counted as a
-- message.
--
-- What it adds: one nullable column. Existing documents have no summary saved
-- and get one the next time somebody opens them.
ALTER TABLE "document_analysis" ADD COLUMN IF NOT EXISTS "summary" text;
