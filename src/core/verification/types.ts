import type { Evidence } from "../evidence/types";

export type VerificationStatus =
  | "PENDING"
  | "VERIFYING"
  | "PASSED"
  | "FAILED"
  | "PARTIAL"
  | "BLOCKED"
  | "NOT_YET_CONNECTED";

export type VerificationMethod =
  | "ASSERTION"
  | "FILE"
  | "API"
  | "BROWSER"
  | "DATABASE"
  | "COMMAND"
  | "SCREENSHOT"
  | "LOG"
  | "TEST"
  | "HUMAN_APPROVAL"
  | "MULTI_SOURCE";

export type VerificationConfidence =
  | "HIGH"
  | "MEDIUM"
  | "LOW"
  | "UNKNOWN";

export interface VerificationCriterion {
  id: string;
  description: string;
  expected: string;
  required: boolean;
}

export interface VerificationRequest {
  id: string;
  missionId: string;
  taskId: string;
  executionRequestId?: string;
  description: string;
  criteria: VerificationCriterion[];
  preferredMethods: VerificationMethod[];
  requiresEvidence: boolean;
  createdAt: string;
}

export interface VerificationResult {
  id: string;
  requestId: string;
  status: VerificationStatus;
  confidence: VerificationConfidence;
  passedCriteria: string[];
  failedCriteria: string[];
  partialCriteria: string[];
  evidenceIds: string[];
  summary: string;
  failureReason?: string;
  verifiedAt: string;
}

/**
 * A trusted, criterion-specific verifier supplied by the runtime composition.
 * Implementations must validate outcomes from authoritative observations; evidence
 * IDs alone are references and must never be treated as proof of success.
 */
export type CriterionEvaluationStatus = "PASSED" | "FAILED" | "PARTIAL";

export interface CriterionEvaluation {
  criterionId: string;
  status: CriterionEvaluationStatus;
  summary: string;
}

export interface TrustedCriterionEvaluator {
  evaluate(input: {
    request: VerificationRequest;
    boundEvidenceIds: string[];
    evidence: Evidence[];
  }): CriterionEvaluation[];
}
