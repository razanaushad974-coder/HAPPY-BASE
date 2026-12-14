import { buildFounderWorkspaceMetrics } from "../../../core/founder-os/workspace-read-model";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const rows = [
    { entity_type: "MISSION", record_id: "m-1", updated_at: "2026-12-04T10:00:00.000Z", data: { id: "m-1", goal: "Ship secure workspace", status: "RUNNING", progressPercent: 40 } },
    { entity_type: "MISSION", record_id: "m-2", updated_at: "2026-12-04T11:00:00.000Z", data: { id: "m-2", goal: "Verify tenant isolation", status: "COMPLETED", progressPercent: 100 } },
    { entity_type: "TASK", record_id: "t-1", updated_at: "2026-12-04T10:00:00.000Z", data: { id: "t-1", status: "COMPLETED" } },
    { entity_type: "TASK", record_id: "t-2", updated_at: "2026-12-04T10:01:00.000Z", data: { id: "t-2", status: "BLOCKED" } },
    { entity_type: "EXECUTION", record_id: "e-1", updated_at: "2026-12-04T10:02:00.000Z", data: { id: "e-1", status: "COMPLETED" } },
    { entity_type: "VERIFICATION", record_id: "v-1", updated_at: "2026-12-04T10:03:00.000Z", data: { id: "v-1", status: "PARTIAL" } },
    { entity_type: "EVIDENCE", record_id: "ev-1", updated_at: "2026-12-04T10:04:00.000Z", data: { id: "ev-1" } },
    { entity_type: "APPROVAL", record_id: "a-1", updated_at: "2026-12-04T10:05:00.000Z", data: { id: "a-1" } },
    { entity_type: "MEMORY", record_id: "mem-1", updated_at: "2026-12-04T10:06:00.000Z", data: { id: "mem-1", content: "A valid non-dashboard record" } },
  ] as const;

  const metrics = buildFounderWorkspaceMetrics(rows);
  assert(metrics.missionCount === 2, "Mission count must reflect persisted rows.");
  assert(metrics.missionsByStatus.RUNNING === 1 && metrics.missionsByStatus.COMPLETED === 1, "Mission status counts are incorrect.");
  assert(metrics.taskCount === 2 && metrics.tasksByStatus.BLOCKED === 1, "Task counts are incorrect.");
  assert(metrics.executionCount === 1 && metrics.verificationCount === 1 && metrics.evidenceCount === 1 && metrics.approvalRecordCount === 1, "Operational record counts are incorrect.");
  assert(metrics.recentMissions[0]?.id === "m-2", "Recent missions must be sorted by persisted updated_at.");
  assert(metrics.source === "HAPPY_TENANT_RECORDS_RLS", "Read model must identify its authoritative source.");
  assert(metrics.missionCount === 2 && metrics.taskCount === 2, "Valid memory and other non-metric entity rows must not break dashboard aggregation.");

  for (const invalid of [
    [{ entity_type: "MISSION", record_id: "m", updated_at: "now", data: { id: "other", goal: "x", status: "RUNNING", progressPercent: 1 } }],
    [{ entity_type: "MISSION", record_id: "m", updated_at: "now", data: { id: "m", goal: "x", status: "UNKNOWN", progressPercent: 1 } }],
    [{ entity_type: "TASK", record_id: "t", updated_at: "now", data: { id: "t", status: "UNKNOWN" } }],
    [{ entity_type: "UNKNOWN", record_id: "x", updated_at: "now", data: { id: "x" } }],
    [{ entity_type: "MISSION", record_id: "m", updated_at: "now", data: { id: "m", goal: "x", status: "RUNNING", progressPercent: 101 } }],
  ] as const) {
    let rejected = false;
    try { buildFounderWorkspaceMetrics(invalid); } catch { rejected = true; }
    assert(rejected, "Malformed or unsupported rows must fail the complete projection.");
  }

  console.log("Founder workspace read model: PASS");
  console.log({ persistedRowAggregation: true, statusValidation: true, identityBinding: true, deterministicRecentMissions: true, malformedRowsFailClosed: true });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
