import { AsyncEvidenceService } from "../../../core/evidence/async-service";
import type { Evidence } from "../../../core/evidence/types";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import { createAsyncHappyStateStore } from "../../../core/state/async-factory";
import { AsyncVerificationService } from "../../../core/verification/async-service";
import type { TrustedCriterionEvaluator, VerificationRequest, VerificationResult } from "../../../core/verification/types";

async function main(): Promise<void> {
  const adapter = new InMemoryTenantPersistenceAdapter();
  const ownerStore = createAsyncHappyStateStore(adapter, "org-1", "workspace-1", "user-1");
  const otherStore = createAsyncHappyStateStore(adapter, "org-1", "workspace-1", "user-2");
  const evidence = new AsyncEvidenceService(ownerStore);
  const verifier = new AsyncVerificationService(ownerStore);
  const otherVerifier = new AsyncVerificationService(otherStore);

  await ownerStore.mission().create("mission-1", {
    id: "mission-1", taskIds: ["task-1"], status: "READY",
  });
  await ownerStore.task().create("task-1", {
    id: "task-1", missionId: "mission-1", status: "READY",
  });
  await ownerStore.execution().create("execution-1", {
    id: "execution-1", missionId: "mission-1", taskId: "task-1",
  });

  const request: VerificationRequest = {
    id: "verify-1",
    missionId: "mission-1",
    taskId: "task-1",
    executionRequestId: "execution-1",
    description: "Confirm task outcome",
    criteria: [{ id: "criterion-1", description: "Expected outcome", expected: "complete", required: true }],
    preferredMethods: ["TEST"],
    requiresEvidence: true,
    createdAt: new Date().toISOString(),
  };
  await verifier.registerRequest(request);
  const storedRequest = await ownerStore.verificationRequest<VerificationRequest>().get(request.id);
  if (!storedRequest || storedRequest.entityType !== "VERIFICATION_REQUEST") {
    throw new Error("Verification request was not stored in its dedicated entity type.");
  }

  let unregisteredDenied = false;
  try {
    await verifier.verify("not-registered", []);
  } catch {
    unregisteredDenied = true;
  }
  if (!unregisteredDenied) throw new Error("Unregistered verification request was accepted.");

  const malformedEvidenceIdsRejected = await verifier.verify(request.id, ["valid-id", "   "] as string[])
    .then(() => false, () => true);
  const nonStringEvidenceIdsRejected = await verifier.verify(request.id, ["valid-id", 42] as unknown as string[])
    .then(() => false, () => true);
  if (!malformedEvidenceIdsRejected || !nonStringEvidenceIdsRejected) {
    throw new Error("Verification silently accepted malformed evidence identifiers.");
  }

  let crossMissionDenied = false;
  try {
    await verifier.registerRequest({ ...request, id: "cross-mission", missionId: "other-mission" });
  } catch {
    crossMissionDenied = true;
  }
  if (!crossMissionDenied) throw new Error("Verification request with mismatched mission/task was accepted.");
  const unsupportedMethodRejected = await verifier.registerRequest({
    ...request, id: "unsupported-method", preferredMethods: ["UNTRUSTED" as never],
  }).then(() => false, () => true);
  const malformedCriterionRejected = await verifier.registerRequest({
    ...request, id: "malformed-criterion", criteria: [null as never],
  }).then(() => false, () => true);
  const invalidEvidencePolicyRejected = await verifier.registerRequest({
    ...request, id: "invalid-evidence-policy", requiresEvidence: "yes" as never,
  }).then(() => false, () => true);
  if (!unsupportedMethodRejected || !malformedCriterionRejected || !invalidEvidencePolicyRejected) {
    throw new Error("Verification request accepted malformed runtime policy or criterion fields.");
  }

  const valid = await evidence.capture({
    verificationRequestId: request.id, missionId: request.missionId, taskId: request.taskId,
    executionRequestId: request.executionRequestId, type: "TEST_RESULT", source: "TEST",
    title: "Matching evidence", content: "Synthetic test evidence only.",
  });
  async function rejectedCapture(input: Parameters<AsyncEvidenceService["capture"]>[0]): Promise<boolean> {
    try {
      await evidence.capture(input);
      return false;
    } catch {
      return true;
    }
  }
  const wrongTaskRejected = await rejectedCapture({
    verificationRequestId: request.id, missionId: request.missionId, taskId: "another-task",
    executionRequestId: request.executionRequestId, type: "TEST_RESULT", source: "TEST",
    title: "Wrong task evidence", content: "Must not be attached.",
  });
  const wrongExecutionRejected = await rejectedCapture({
    verificationRequestId: request.id, missionId: request.missionId, taskId: request.taskId,
    executionRequestId: "another-execution", type: "TEST_RESULT", source: "TEST",
    title: "Wrong execution evidence", content: "Must not be attached.",
  });
  const wrongRequestRejected = await rejectedCapture({
    verificationRequestId: "another-verification", missionId: request.missionId, taskId: request.taskId,
    executionRequestId: request.executionRequestId, type: "TEST_RESULT", source: "TEST",
    title: "Wrong verification evidence", content: "Must not be attached.",
  });
  if (!wrongTaskRejected || !wrongExecutionRejected || !wrongRequestRejected) {
    throw new Error("Evidence with mismatched request, task or execution binding was accepted.");
  }

  const validRecord = await ownerStore.evidence<Evidence>().get(valid.id);
  if (!validRecord) throw new Error("Valid evidence fixture was not persisted.");
  const mismatchedStorageId = await ownerStore.evidence<Evidence>().create(
    "evidence-storage-key",
    { ...validRecord.data, id: "spoofed-evidence-id" },
  );
  const malformedPersistedEvidence = await ownerStore.evidence<Evidence>().create(
    "malformed-persisted-evidence",
    { ...validRecord.data, id: "malformed-persisted-evidence", content: 42 } as never,
  );

  const result = await verifier.verify(request.id, [
    valid.id, mismatchedStorageId.id, malformedPersistedEvidence.id, valid.id,
  ]);
  if (result.status !== "PARTIAL" || result.failureReason !== "SEMANTIC_VERIFIER_NOT_CONNECTED") {
    throw new Error("Evidence presence was incorrectly treated as semantic success.");
  }
  if (result.evidenceIds.length !== 1 || result.evidenceIds[0] !== valid.id) {
    throw new Error("Verification accepted mismatched provenance or duplicate evidence IDs.");
  }
  const persisted = await verifier.get(result.id);
  const persistedResultRecord = await ownerStore.verification().get(result.id);
  if (!persisted || persisted.requestId !== request.id || persistedResultRecord?.entityType !== "VERIFICATION") {
    throw new Error("Verification result was not persisted in the result entity type.");
  }
  if ((await verifier.forRequest(" verify-1 ")).length !== 1) throw new Error("Request result lookup failed.");
  if (await otherVerifier.get(result.id)) throw new Error("Verification result leaked across tenant users.");

  await ownerStore.verification().create("malformed-verification-result", {
    id: "malformed-verification-result",
    requestId: request.id,
    status: "PASSED",
    confidence: "HIGH",
    passedCriteria: "not-an-array",
    failedCriteria: [],
    partialCriteria: [],
    evidenceIds: [valid.id],
    summary: "Corrupt persisted result must not be exposed.",
    verifiedAt: "2026-12-30T10:00:00.000Z",
  } as unknown as VerificationResult);
  if (await verifier.get("malformed-verification-result")) {
    throw new Error("Malformed persisted verification result was exposed by direct lookup.");
  }
  if ((await verifier.forRequest(request.id)).some((item) => item.id === "malformed-verification-result")) {
    throw new Error("Malformed persisted verification result was exposed by request lookup.");
  }
  await ownerStore.verification().create("verification-storage-key", {
    id: "spoofed-verification-id",
    requestId: request.id,
    status: "PASSED",
    confidence: "HIGH",
    passedCriteria: ["criterion-1"],
    failedCriteria: [],
    partialCriteria: [],
    evidenceIds: [valid.id],
    summary: "Storage identity mismatch must not be exposed.",
    verifiedAt: "2026-12-30T10:00:00.000Z",
  } as VerificationResult);
  if (await verifier.get("verification-storage-key")) {
    throw new Error("Verification lookup exposed a record with mismatched storage identity.");
  }
  if ((await verifier.forRequest(request.id)).some((item) => item.id === "spoofed-verification-id")) {
    throw new Error("Verification request lookup exposed a record with mismatched storage identity.");
  }

  const trustedEvaluator: TrustedCriterionEvaluator = {
    evaluate: ({ request: candidate, boundEvidenceIds, evidence: boundEvidence }) => {
      if (candidate.id !== request.id || boundEvidenceIds.length !== 1 || boundEvidenceIds[0] !== valid.id ||
          boundEvidence.length !== 1 || boundEvidence[0].id !== valid.id || boundEvidence[0].content !== "Synthetic test evidence only.") {
        throw new Error("Trusted evaluator received unexpected tenant-bound evidence.");
      }
      return candidate.criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: "PASSED" as const,
        summary: "Trusted test evaluator confirmed the expected outcome.",
      }));
    },
  };
  const trustedVerifier = new AsyncVerificationService(ownerStore, trustedEvaluator);
  const trustedResult = await trustedVerifier.verify(request.id, [valid.id]);
  if (trustedResult.status !== "PASSED" || trustedResult.confidence !== "HIGH" ||
      trustedResult.passedCriteria.length !== 1) {
    throw new Error("Durable verification did not accept complete trusted criterion decisions.");
  }

  const failingEvaluator: TrustedCriterionEvaluator = {
    evaluate: ({ request: candidate }) => candidate.criteria.map((criterion) => ({
      criterionId: criterion.id,
      status: "FAILED" as const,
      summary: "Trusted evaluator confirmed the required outcome failed.",
    })),
  };
  const failedResult = await new AsyncVerificationService(ownerStore, failingEvaluator)
    .verify(request.id, [valid.id]);
  if (failedResult.status !== "FAILED" || failedResult.failedCriteria[0] !== "criterion-1") {
    throw new Error("Durable verification did not propagate a trusted required-criterion failure.");
  }

  const malformedEvaluator: TrustedCriterionEvaluator = {
    evaluate: ({ request: candidate }) => candidate.criteria.map((criterion) => ({
      criterionId: "foreign-criterion",
      status: "PASSED" as const,
      summary: "Invalid foreign criterion decision.",
    })),
  };
  const malformedResult = await new AsyncVerificationService(ownerStore, malformedEvaluator)
    .verify(request.id, [valid.id]);
  if (malformedResult.status !== "PARTIAL" || malformedResult.failureReason !== "INVALID_EVALUATOR_OUTPUT" ||
      malformedResult.passedCriteria.length !== 0) {
    throw new Error("Durable verification did not fail closed on malformed evaluator output.");
  }

  const throwingEvaluator: TrustedCriterionEvaluator = {
    evaluate: () => { throw new Error("simulated trusted evaluator outage"); },
  };
  const evaluatorError = await new AsyncVerificationService(ownerStore, throwingEvaluator)
    .verify(request.id, [valid.id]);
  if (evaluatorError.status !== "PARTIAL" || evaluatorError.failureReason !== "TRUSTED_EVALUATOR_ERROR") {
    throw new Error("Durable verification did not fail closed on evaluator error.");
  }

  const missingRequest: VerificationRequest = { ...request, id: "verify-missing" };
  await verifier.registerRequest(missingRequest);
  const missing = await verifier.verify(missingRequest.id, []);
  if (missing.status !== "FAILED" || missing.failureReason !== "REQUIRED_EVIDENCE_MISSING_OR_MISMATCHED") {
    throw new Error("Missing or mismatched required evidence did not fail closed.");
  }

  const noCriteria: VerificationRequest = { ...request, id: "verify-no-criteria", criteria: [] };
  await verifier.registerRequest(noCriteria);
  const blocked = await verifier.verify(noCriteria.id, []);
  if (blocked.status !== "BLOCKED" || blocked.failureReason !== "NO_CRITERIA") {
    throw new Error("Empty verification criteria did not block verification.");
  }

  console.log("Async tenant-scoped verification lifecycle: PASS");
  console.log({
    persistedRequestAndResult: true, missionTaskExecutionBinding: true,
    tenantIsolation: true, evidenceProvenance: true, semanticSuccessFailClosed: true,
    trustedSemanticPass: trustedResult.status === "PASSED",
    trustedRequiredFailure: failedResult.status === "FAILED",
    malformedEvaluatorFailClosed: malformedResult.status === "PARTIAL",
    evaluatorOutageFailClosed: evaluatorError.status === "PARTIAL",
  });
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
