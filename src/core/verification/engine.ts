import type {
  CriterionEvaluation,
  TrustedCriterionEvaluator,
  VerificationRequest,
  VerificationResult,
} from "./types";
import type { EvidenceService } from "../evidence/service";

export class VerificationEngine {
  constructor(
    private readonly evidence: EvidenceService,
    private readonly evaluator?: TrustedCriterionEvaluator,
  ) {}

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
    // verification, mission, task and execution before it can influence a result.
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

    const requiredCriteria = request.criteria.filter((criterion) => criterion.required);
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
        summary: "No required semantic verification criteria were supplied.",
        failureReason: "NO_REQUIRED_CRITERIA",
        verifiedAt: new Date().toISOString(),
      };
    }

    if (!this.evaluator) {
      return this.partialResult(request, evidenceIds, "SEMANTIC_VERIFIER_NOT_CONNECTED",
        "Evidence is bound to this execution, but real semantic outcome verification is not yet connected.");
    }

    let evaluations: CriterionEvaluation[];
    try {
      const boundEvidence = evidenceIds.flatMap((id) => { const item = this.evidence.get(id); return item ? [item] : []; });
      evaluations = this.evaluator.evaluate({ request, boundEvidenceIds: evidenceIds, evidence: boundEvidence });
    } catch {
      return this.partialResult(request, evidenceIds, "TRUSTED_EVALUATOR_ERROR",
        "The trusted criterion evaluator failed; no criteria were marked as passed.");
    }

    // Require exactly one well-formed decision per criterion. Missing, duplicate,
    // foreign or malformed decisions fail closed to PARTIAL; never infer a pass.
    if (!Array.isArray(evaluations) || evaluations.length !== request.criteria.length) {
      return this.partialResult(request, evidenceIds, "INVALID_EVALUATOR_OUTPUT",
        "The trusted evaluator did not return exactly one decision for every criterion.");
    }
    const expectedIds = new Set(request.criteria.map((criterion) => criterion.id));
    const seen = new Set<string>();
    for (const evaluation of evaluations) {
      if (!evaluation || typeof evaluation.criterionId !== "string" ||
          !expectedIds.has(evaluation.criterionId) || seen.has(evaluation.criterionId) ||
          !["PASSED", "FAILED", "PARTIAL"].includes(evaluation.status) ||
          typeof evaluation.summary !== "string" || evaluation.summary.trim().length === 0) {
        return this.partialResult(request, evidenceIds, "INVALID_EVALUATOR_OUTPUT",
          "The trusted evaluator returned duplicate, unknown or malformed criterion decisions.");
      }
      seen.add(evaluation.criterionId);
    }

    const byId = new Map(evaluations.map((evaluation) => [evaluation.criterionId, evaluation]));
    const passedCriteria = evaluations.filter((item) => item.status === "PASSED").map((item) => item.criterionId);
    const failedCriteria = evaluations.filter((item) => item.status === "FAILED").map((item) => item.criterionId);
    const partialCriteria = evaluations.filter((item) => item.status === "PARTIAL").map((item) => item.criterionId);
    const requiredFailed = requiredCriteria.some((criterion) => byId.get(criterion.id)?.status === "FAILED");
    const requiredComplete = requiredCriteria.every((criterion) =>
      byId.get(criterion.id)?.status === "PASSED" || byId.get(criterion.id)?.status === "FAILED");

    if (requiredFailed) {
      return {
        id: `verification-result-${request.id}`, requestId: request.id,
        status: "FAILED", confidence: requiredComplete ? "HIGH" : "LOW",
        passedCriteria, failedCriteria, partialCriteria, evidenceIds,
        summary: "One or more required criteria failed trusted semantic verification.",
        verifiedAt: new Date().toISOString(),
      };
    }

    const allRequiredPassed = requiredCriteria.every((criterion) => byId.get(criterion.id)?.status === "PASSED");
    if (allRequiredPassed) {
      return {
        id: `verification-result-${request.id}`, requestId: request.id,
        status: "PASSED", confidence: "HIGH",
        passedCriteria, failedCriteria, partialCriteria, evidenceIds,
        summary: "All required criteria passed trusted semantic verification.",
        verifiedAt: new Date().toISOString(),
      };
    }

    return {
      id: `verification-result-${request.id}`, requestId: request.id,
      status: "PARTIAL", confidence: "LOW",
      passedCriteria, failedCriteria, partialCriteria, evidenceIds,
      summary: "Trusted semantic verification completed, but one or more required criteria remain partial.",
      verifiedAt: new Date().toISOString(),
    };
  }

  private partialResult(
    request: VerificationRequest,
    evidenceIds: string[],
    failureReason: string,
    summary: string,
  ): VerificationResult {
    return {
      id: `verification-result-${request.id}`,
      requestId: request.id,
      status: "PARTIAL",
      confidence: "LOW",
      passedCriteria: [],
      failedCriteria: [],
      partialCriteria: request.criteria.filter((criterion) => criterion.required).map((criterion) => criterion.id),
      evidenceIds,
      summary,
      failureReason,
      verifiedAt: new Date().toISOString(),
    };
  }
}
