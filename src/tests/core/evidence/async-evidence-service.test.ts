import { AsyncEvidenceService } from "../../../core/evidence/async-service";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import { createAsyncHappyStateStore } from "../../../core/state/async-factory";
import type { Mission, MissionTask } from "../../../core/mission/types";
import type { ExecutionRequest } from "../../../core/execution/types";
import type { VerificationRequest } from "../../../core/verification/types";

async function main(): Promise<void> {
  const adapter = new InMemoryTenantPersistenceAdapter();
  const ownerStore = createAsyncHappyStateStore(adapter, "org-1", "workspace-1", "user-1");
  const otherUserStore = createAsyncHappyStateStore(adapter, "org-1", "workspace-1", "user-2");
  const service = new AsyncEvidenceService(ownerStore);
  const otherUser = new AsyncEvidenceService(otherUserStore);

  const mission: Mission = {
    id: "mission-1", goal: "Test evidence binding", planId: "plan-1",
    status: "RUNNING", taskIds: ["task-1"], rootTaskIds: ["task-1"],
    completedTaskIds: [], failedTaskIds: [], blockedTaskIds: [],
    progressPercent: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const task: MissionTask = {
    id: "task-1", missionId: mission.id, action: "TEST", title: "Test evidence",
    description: "Test", status: "RUNNING", dependencyIds: [], dependentTaskIds: [],
    order: 0, retryCount: 0, maxRetries: 3, requiresApproval: false,
    verificationRequired: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const execution: ExecutionRequest = {
    id: "execution-1", taskId: task.id, missionId: mission.id, capability: "AI",
    action: "TEST", input: {}, requiresApproval: false, approved: true,
    risk: "LOW", createdAt: new Date().toISOString(),
  };
  const verification: VerificationRequest = {
    id: "verification-1", missionId: mission.id, taskId: task.id,
    executionRequestId: execution.id, description: "Verify test execution",
    criteria: [{ id: "criterion-1", description: "Result exists", expected: "Evidence captured", required: true }],
    preferredMethods: ["TEST"], requiresEvidence: true, createdAt: new Date().toISOString(),
  };
  await ownerStore.transaction(async (tx) => {
    await tx.mission<Mission>().create(mission.id, mission);
    await tx.task<MissionTask>().create(task.id, task);
    await tx.execution<ExecutionRequest>().create(execution.id, execution);
    await tx.verificationRequest<VerificationRequest>().create(verification.id, verification);
  });

  const input = {
    verificationRequestId: "verification-1",
    executionRequestId: "execution-1",
    missionId: "mission-1",
    taskId: "task-1",
    type: "TEST_RESULT" as const,
    source: "TEST" as const,
    title: "Async evidence contract",
    content: "Synthetic evidence; not a real-world claim.",
    metadata: { synthetic: true, realWorldClaim: false },
    isPrimary: true,
  };

  let missingVerificationRejected = false;
  try {
    await service.capture({ ...input, verificationRequestId: " " });
  } catch (error) {
    missingVerificationRejected = error instanceof Error &&
      error.message === "Verification request ID is required.";
  }
  if (!missingVerificationRejected) throw new Error("Missing verification ID was not rejected.");

  let missingPayloadRejected = false;
  try {
    await service.capture({ ...input, content: "   ", uri: undefined });
  } catch (error) {
    missingPayloadRejected = error instanceof Error &&
      error.message === "Evidence content or URI is required.";
  }
  if (!missingPayloadRejected) throw new Error("Evidence without non-empty content or URI was accepted.");

  const unsupportedTypeRejected = await service.capture({
    ...input, type: "UNTRUSTED" as never,
  }).then(() => false, () => true);
  const unsupportedSourceRejected = await service.capture({
    ...input, source: "UNTRUSTED" as never,
  }).then(() => false, () => true);
  const malformedMetadataRejected = await service.capture({
    ...input, metadata: ["not", "an", "object"] as never,
  }).then(() => false, () => true);
  const nonPlainMetadataRejected = await service.capture({
    ...input, metadata: new Date() as never,
  }).then(() => false, () => true);
  const malformedPrimaryFlagRejected = await service.capture({
    ...input, isPrimary: "yes" as never,
  }).then(() => false, () => true);
  const blankUriRejected = await service.capture({
    ...input, content: undefined, uri: "   ",
  }).then(() => false, () => true);
  const malformedChecksumRejected = await service.capture({
    ...input, checksum: 42 as never,
  }).then(() => false, () => true);
  const malformedContentRejected = await service.capture({
    ...input, content: { unsafe: true } as never,
  }).then(() => false, () => true);
  if (!unsupportedTypeRejected || !unsupportedSourceRejected ||
      !malformedMetadataRejected || !nonPlainMetadataRejected || !malformedPrimaryFlagRejected ||
      !blankUriRejected || !malformedChecksumRejected || !malformedContentRejected) {
    throw new Error("Evidence accepted malformed runtime type, source, metadata, payload, checksum, or primary flag.");
  }

  let mismatchedTaskRejected = false;
  try {
    await service.capture({ ...input, taskId: "foreign-task" });
  } catch (error) {
    mismatchedTaskRejected = error instanceof Error &&
      error.message.includes("does not match");
  }
  if (!mismatchedTaskRejected) throw new Error("Evidence bound to a mismatched task was accepted.");

  let mismatchedExecutionRejected = false;
  try {
    await service.capture({ ...input, executionRequestId: undefined });
  } catch (error) {
    mismatchedExecutionRejected = error instanceof Error &&
      error.message.includes("does not match");
  }
  if (!mismatchedExecutionRejected) throw new Error("Evidence with a mismatched execution binding was accepted.");

  const captured = await service.capture({ ...input, title: "  Async evidence contract  ", verificationRequestId: " verification-1 " });
  const loaded = await service.get(captured.id);
  if (!loaded || loaded.id !== captured.id || loaded.title !== input.title) {
    throw new Error("Captured evidence could not be read back.");
  }
  if ((await service.forVerification(" verification-1 ")).length !== 1) {
    throw new Error("Verification evidence query returned the wrong records.");
  }
  if ((await service.forTask("task-1")).length !== 1 || (await service.count()) !== 1) {
    throw new Error("Task query or evidence count is incorrect.");
  }
  if (await otherUser.get(captured.id)) throw new Error("Evidence leaked across user tenant scopes.");
  if ((await otherUser.count()) !== 0) throw new Error("Evidence count leaked across user tenant scopes.");
  await ownerStore.evidence().create("evidence-storage-key", {
    ...captured, id: "spoofed-evidence-id",
  });
  if (await service.get("evidence-storage-key")) {
    throw new Error("Evidence lookup exposed a record with mismatched storage identity.");
  }
  if ((await service.forVerification(verification.id)).some((item) => item.id === "spoofed-evidence-id")) {
    throw new Error("Verification evidence lookup exposed a record with mismatched storage identity.");
  }
  await ownerStore.evidence().create("evidence-malformed-record", {
    ...captured, id: "evidence-malformed-record", content: { invalid: true } as never,
  });
  if (await service.get("evidence-malformed-record")) {
    throw new Error("Evidence lookup exposed a malformed persisted record.");
  }
  if ((await service.forTask(task.id)).some((item) => item.id === "evidence-malformed-record")) {
    throw new Error("Task evidence lookup exposed a malformed persisted record.");
  }
  if ((await service.forVerification(verification.id)).some(
    (item) => item.id === "evidence-malformed-record",
  )) {
    throw new Error("Verification evidence lookup exposed a malformed persisted record.");
  }
  if ((await service.count()) !== 1) {
    throw new Error("Evidence count included malformed persisted records.");
  }

  console.log("Async tenant-scoped evidence service: PASS");
  console.log({
    evidenceCaptured: true,
    validationFailClosed: missingVerificationRejected && missingPayloadRejected &&
      mismatchedTaskRejected && mismatchedExecutionRejected,
    tenantIsolation: true,
    appendOnlyServiceSurface: true,
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
