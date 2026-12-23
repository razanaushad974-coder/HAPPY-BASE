import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const route = readFileSync(
  resolve(process.cwd(), "src/app/api/founder/dashboard/route.ts"),
  "utf8",
);

if (!route.includes('tenantEvidenceRecords: "CONNECTED"')) {
  throw new Error("Founder dashboard must identify the connected tenant evidence-record read model.");
}
if (!route.includes('providerReconciliationEvidence: "NOT_YET_CONNECTED"')) {
  throw new Error("Provider reconciliation evidence must remain explicitly disconnected until its authenticated reader is wired.");
}
if (route.includes('evidenceReadModel: "CONNECTED"')) {
  throw new Error("Ambiguous evidenceReadModel status must not imply provider reconciliation evidence is connected.");
}

console.log("Founder dashboard evidence-source status contract: PASS");
