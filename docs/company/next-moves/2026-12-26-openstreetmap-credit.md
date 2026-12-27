## 2026-12-26 — OpenStreetMap is credited in reports and geocoding (first-sale re-check)

### What was wrong

The maps carry OpenStreetMap's credit. The due-diligence PDF named it as a
source without the credit its licence asks for, and the two geocoding tools for
connected assistants returned its addresses with no credit.

### What changed

server/services/dueDiligenceReportGenerator.ts prints the credit on the source
line. server/mcp/index.ts returns it with each geocoding result. Both read the
wording from the licence register (server/services/providers/data-licenses.ts).

### Proof

tests/unit/openStreetMapCredit.test.ts (3 tests) reads the printed PDF text and
the tool results.

### Left open

Pax's own geocoding answers (server/ai/supportAgent.ts) carry no credit yet.
That file is being changed in other open pull requests, so it is left for after
they land.

The reachability count of unused exports drops from 381 to 380, because the
license register's credit helper now has callers.
