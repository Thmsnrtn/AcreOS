import { AbTestManager } from "@/components/ab-test-manager";

export function AbTestsContent() {
  return (
    <div className="space-y-4" data-testid="ab-tests-content">
      <h2 className="text-2xl font-bold">A/B tests</h2>
      <AbTestManager />
    </div>
  );
}
