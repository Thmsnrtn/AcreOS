import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useBrandName } from "@/hooks/use-white-label";
import { ReadAloudButton } from "@/components/ReadAloudButton";
import { borrowerLegend } from "@shared/notes/borrowerLegend";

type RequiredDisclaimerType =
  | "financial"
  | "legal"
  | "ai"
  | "valuation"
  | "score"
  | "document"
  | "worksheet"
  | "borrower";

interface RequiredDisclaimerProps {
  type: RequiredDisclaimerType;
  className?: string;
  /** For `type="borrower"`: the lender the borrower pays. Blank reads "your lender". */
  lenderName?: string | null;
}

function disclaimerFor(type: RequiredDisclaimerType, brand: string, lenderName?: string | null): string {
  switch (type) {
    case "financial":
      return `${brand} provides financial tools for informational purposes only. This is not financial, tax, or investment advice. Consult a licensed financial advisor before making investment decisions.`;
    case "legal":
      return `${brand} compliance tools provide automated screening only. This is not legal advice. Always consult a licensed attorney before finalizing transactions.`;
    case "ai":
      return "AI-generated content is for informational purposes only and may contain errors. Always verify AI suggestions independently before acting on them.";
    case "valuation":
      return "AVM estimates are algorithmic approximations, not certified appraisals. Do not use as the sole basis for financial decisions. Obtain a licensed appraisal for material transactions.";
    // The copy for the three variants below mirrors the server-side legends
    // in server/services/legalDisclaimers.ts (L1 liability shield) — keep
    // the two in step when either changes.
    case "score":
      return "The Land Credit Score is an informational property analysis. It scores the parcel, not a person: it is not a consumer credit score, is not FCRA-regulated, and is not lending or investment advice.";
    case "document":
      return `Generated documents are templates for review by you and your attorney before any use. ${brand} does not practice law and this is not legal advice — recordability and enforceability vary by state.`;
    case "worksheet":
      return `Figures shown are an informational worksheet computed from data you provided. Verify independently and with your attorney or CPA. ${brand} is not your servicer, lender, broker, or adviser.`;
    // Addressed to a BORROWER, who provided none of the data and answers to
    // their lender, not to AcreOS (N-G7). The same text the borrower's PDFs
    // carry: shared/notes/borrowerLegend.ts.
    case "borrower":
      return borrowerLegend(lenderName, brand);
  }
}

export function RequiredDisclaimer({ type, className, lenderName }: RequiredDisclaimerProps) {
  const brandName = useBrandName();
  const text = disclaimerFor(type, brandName, lenderName);
  return (
    <div
      data-testid={`required-disclaimer-${type}`}
      className={cn(
        "flex items-center gap-2 rounded-md border border-acr-warn bg-acr-warn-soft px-4 py-2 dark:border-acr-warn dark:bg-acr-warn-soft/30",
        className
      )}
    >
      <AlertTriangle className="w-4 h-4 text-acr-warn dark:text-acr-warn flex-shrink-0" />
      <p className="text-xs text-acr-warn dark:text-acr-warn flex-1">{text}</p>
      <ReadAloudButton
        text={text}
        data-testid={`required-disclaimer-${type}-read-aloud`}
        className="flex-shrink-0"
      />
    </div>
  );
}
