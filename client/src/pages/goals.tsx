import { PageShell } from "@/components/page-shell";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { GoalsSettings } from "@/pages/settings/organization-sections";

export default function GoalsPage() {
  useDocumentTitle("Goals");
  return (
    <PageShell>
      <h1 className="text-2xl font-bold mb-6">Goals</h1>
      <GoalsSettings />
    </PageShell>
  );
}
