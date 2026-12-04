import type {
  VerificationRequest,
  VerificationResult,
} from "./types";
import type { EvidenceService } from "../evidence/service";

export class VerificationEngine {
  constructor(private readonly evidence: EvidenceService) {}

  verify(
    request: VerificationRequest,
    observedEvidenceIds: string[],
  ): VerificationResult {
    if (request.criteria.length === 0) {
      return {
        id: `verification-result-${request.id}`,
        requestId: request.id,
        status: "BLOCKED",
        confidence: "UNKNOWN",
        passedCriteria: [],
        failedCriteria: [],
        partialCriteria: [],
        evidenceIds: [],
        summary: "Verification requires at least one criterion.",
        failureReason: "NO_CRITERIA",
        verifiedAt: new Date().toISOString(),
      };
    }

    // Evidence IDs are untrusted observations. Bind every item to the exact
    // verification, mission, task and execution before it can influence a
    // result; existence alone is not proof that evidence belongs here.
    const uniqueObservedIds = [...new Set(
      Array.isArray(observedEvidenceIds)
        ? observedEvidenceIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [],
    )];
    const evidenceIds = uniqueObservedIds.filter((id) => {
      const item = this.evidence.get(id);
      return item !== undefined &&
        item.verificationRequestId === request.id &&
        item.missionId === request.missionId &&
        item.taskId === request.taskId &&
        item.executionRequestId === request.executionRequestId;
    });

    if (request.requiresEvidence && evidenceIds.length === 0) {
      return {
        id: `verification-result-${request.id}`,
        requestId: request.id,
        status: "FAILED",
        confidence: "HIGH",
        passedCriteria: [],
        failedCriteria: request.criteria
          .filter((criterion) => criterion.required)
          .map((criterion) => criterion.id),
        partialCriteria: [],
        evidenceIds: [],
        summary: "Verification failed because required evidence is missing or is not bound to this execution.",
        failureReason: "REQUIRED_EVIDENCE_MISSING",
        verifiedAt: new Date().toISOString(),
      };
    }

    /*
     * Evidence presence proves capture and exact request binding only.
     * It does NOT prove the real-world criterion itself. Semantic verification
     * remains PARTIAL until a trusted, criterion-specific evaluator is wired.
     */
    const requiredCriteria = request.criteria.filter(
      (criterion) => criterion.required,
    );

    if (requiredCriteria.length === 0) {
      return {
        id: `verification-result-${request.id}`,
        requestId: request.id,
        status: "PARTIAL",
        confidence: "LOW",
        passedCriteria: [],
        failedCriteria: [],
        partialCriteria: request.criteria.map((criterion) => criterion.id),
        evidenceIds,
        summary:
          "Evidence was captured and bound to this request, but no required semantic verification criteria were evaluated.",
        verifiedAt: new Date().toISOString(),
      };
    }

    return {
      id: `verification-result-${request.id}`,
      requestId: request.id,
      status: "PARTIAL",
      confidence: "LOW",
      passedCriteria: [],
      failedCriteria: [],
      partialCriteria: requiredCriteria.map((criterion) => criterion.id),
      evidenceIds,
      summary:
        "Evidence is bound to this execution, but real semantic outcome verification is not yet connected.",
      failureReason: "SEMANTIC_VERIFIER_NOT_CONNECTED",
      verifiedAt: new Date().toISOString(),
    };
  }
}
