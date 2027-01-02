import type { AsyncHappyStateStore } from "../state/async-happy-state-store";
import type { Evidence } from "../evidence/types";
import { isValidPersistedEvidence } from "../evidence/async-service";
import type { Mission, MissionTask } from "../mission/types";
import type { ExecutionRequest } from "../execution/types";
import type { CriterionEvaluation, TrustedCriterionEvaluator, VerificationRequest, VerificationResult } from "./types";

function isVerificationResult(value: unknown): value is VerificationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  const stringArray = (candidate: unknown): candidate is string[] =>
    Array.isArray(candidate) &&
    candidate.every((item) => typeof item === "string" && item.trim().length > 0) &&
    new Set(candidate).size === candidate.length;
  return typeof result.id === "string" && result.id.trim().length > 0 &&
    typeof result.requestId === "string" && result.requestId.trim().length > 0 &&
    ["PENDING", "VERIFYING", "PASSED", "FAILED", "PARTIAL", "BLOCKED", "NOT_YET_CONNECTED"]
      .includes(String(result.status)) &&
    ["HIGH", "MEDIUM", "LOW", "UNKNOWN"].includes(String(result.confidence)) &&
    stringArray(result.passedCriteria) &&
    stringArray(result.failedCriteria) &&
    stringArray(result.partialCriteria) &&
    stringArray(result.evidenceIds) &&
    typeof result.summary === "string" && result.summary.trim().length > 0 &&
    (result.failureReason === undefined ||
      (typeof result.failureReason === "string" && result.failureReason.trim().length > 0)) &&
    typeof result.verifiedAt === "string" &&
    Number.isFinite(Date.parse(result.verifiedAt));
}

/**
 * Tenant-scoped verification lifecycle.
 *
 * Requests are registered only after their mission/task/execution ownership
 * is checked against the same tenant repository. Results are append-only.
 * This is a persistence contract; production durability still depends on a
 * real adapter enforcing tenant scope and atomic uniqueness at storage level.
 */
export class AsyncVerificationService {
  constructor(
    private readonly state: AsyncHappyStateStore,
    private readonly evaluator?: TrustedCriterionEvaluator,
  ) {}

  async registerRequest(request: VerificationRequest): Promise<VerificationRequest> {
    const normalized = this.normalizeRequest(request);

    // Keep ownership validation and request creation in one storage transaction.
    // Otherwise a mission/task/execution could be changed or removed between
    // the reads and the insert, leaving a verification request bound to stale
    // or unrelated work. Production adapters must provide real transaction
    // isolation; the in-memory adapter is only a test contract.
    return this.state.transaction(async (transactionState) => {
      const [missionRecord, taskRecord] = await Promise.all([
        transactionState.mission<Mission>().get(normalized.missionId),
        transactionState.task<MissionTask>().get(normalized.taskId),
      ]);
      if (!missionRecord || !taskRecord) {
        throw new Error("Verification mission and task must exist in the active tenant.");
      }
      if (missionRecord.id !== normalized.missionId ||
          missionRecord.data.id !== normalized.missionId ||
          taskRecord.id !== normalized.taskId ||
          taskRecord.data.id !== normalized.taskId ||
          taskRecord.data.missionId !== normalized.missionId ||
          !missionRecord.data.taskIds.includes(normalized.taskId)) {
        throw new Error("Verification task does not belong to the requested mission.");
      }

      if (normalized.executionRequestId) {
        const execution = await transactionState.execution<ExecutionRequest>().get(normalized.executionRequestId);
        if (!execution ||
            execution.id !== normalized.executionRequestId ||
            execution.data.id !== normalized.executionRequestId ||
            execution.data.missionId !== normalized.missionId ||
            execution.data.taskId !== normalized.taskId) {
          throw new Error("Verification execution request does not match the mission and task.");
        }
      }

      await transactionState.verificationRequest<VerificationRequest>().create(
        normalized.id,
        normalized,
      );
      return normalized;
    });
  }

  async verify(
    requestId: string,
    observedEvidenceIds: string[],
  ): Promise<VerificationResult> {
    const normalizedId = requestId.trim();
    if (!normalizedId) throw new Error("Verification request ID is required.");
    if (!Array.isArray(observedEvidenceIds) ||
        observedEvidenceIds.some((id) => typeof id !== "string" || !id.trim())) {
      throw new Error("Observed evidence IDs must be an array of non-empty strings.");
    }

    // Read the registered request, provenance records, and append the result
    // within one tenant transaction. This guarantees atomic rollback and
    // same-connection execution; snapshot consistency and concurrent-writer
    // behavior remain explicit responsibilities of the concrete adapter.
    return this.state.transaction(async (transactionState) => {
      const storedRequest = await transactionState
        .verificationRequest<VerificationRequest>()
        .get(normalizedId);
      if (!storedRequest) {
        throw new Error("Verification request is not registered in the active tenant.");
      }
      const request = storedRequest.data;
      if (storedRequest.id !== normalizedId || request.id !== normalizedId) {
        throw new Error("Verification request storage identity does not match its registered ID.");
      }

      const uniqueEvidenceIds = [...new Set(
        observedEvidenceIds
          .filter((id) => typeof id === "string" && id.trim())
          .map((id) => id.trim()),
      )];
      const evidenceRows = await Promise.all(
        uniqueEvidenceIds.map((id) => transactionState.evidence<Evidence>().get(id)),
      );
      const matchedEvidence = evidenceRows.flatMap((item) =>
        item && isValidPersistedEvidence(item.data, item.id) &&
        this.matchesRequest(item.data, request) ? [item] : [],
      );
      const evidenceIds = matchedEvidence.map((item) => item.id);
      const requiredCriteria = request.criteria.filter((criterion) => criterion.required);

      let result: VerificationResult;
      if (request.criteria.length === 0) {
        result = this.result(request, {
          status: "BLOCKED",
          confidence: "UNKNOWN",
          passedCriteria: [],
          failedCriteria: [],
          partialCriteria: [],
          evidenceIds: [],
          summary: "Verification requires at least one criterion.",
          failureReason: "NO_CRITERIA",
        });
      } else if (request.requiresEvidence && evidenceIds.length === 0) {
        result = this.result(request, {
          status: "FAILED",
          confidence: "HIGH",
          passedCriteria: [],
          failedCriteria: requiredCriteria.map((criterion) => criterion.id),
          partialCriteria: [],
          evidenceIds: [],
          summary: "Required evidence is missing or does not match this verification request.",
          failureReason: "REQUIRED_EVIDENCE_MISSING_OR_MISMATCHED",
        });
      } else if (requiredCriteria.length === 0) {
        result = this.result(request, {
          status: "PARTIAL",
          confidence: "LOW",
          passedCriteria: [],
          failedCriteria: [],
          partialCriteria: request.criteria.map((criterion) => criterion.id),
          evidenceIds,
          summary: "No required semantic verification criteria were supplied.",
          failureReason: "NO_REQUIRED_CRITERIA",
        });
      } else if (!this.evaluator) {
        result = this.partialResult(request, evidenceIds, "SEMANTIC_VERIFIER_NOT_CONNECTED",
          "Evidence provenance was checked, but no trusted semantic evaluator is connected.");
      } else {
        let evaluations: CriterionEvaluation[];
        try {
          evaluations = this.evaluator.evaluate({ request, boundEvidenceIds: evidenceIds, evidence: matchedEvidence.map((item) => item.data) });
        } catch {
          result = this.partialResult(request, evidenceIds, "TRUSTED_EVALUATOR_ERROR",
            "The trusted criterion evaluator failed; no criteria were marked as passed.");
          await transactionState.verification<VerificationResult>().create(result.id, result);
          return result;
        }

        const expectedIds = new Set(request.criteria.map((criterion) => criterion.id));
        const seen = new Set<string>();
        const validOutput = Array.isArray(evaluations) &&
          evaluations.length === request.criteria.length &&
          evaluations.every((item) => {
            if (!item || typeof item.criterionId !== "string" ||
                !expectedIds.has(item.criterionId) || seen.has(item.criterionId) ||
                !["PASSED", "FAILED", "PARTIAL"].includes(item.status) ||
                typeof item.summary !== "string" || !item.summary.trim()) return false;
            seen.add(item.criterionId);
            return true;
          });

        if (!validOutput) {
          result = this.partialResult(request, evidenceIds, "INVALID_EVALUATOR_OUTPUT",
            "The trusted evaluator returned incomplete, duplicate, foreign or malformed criterion decisions.");
        } else {
          const byId = new Map(evaluations.map((item) => [item.criterionId, item]));
          const passedCriteria = evaluations.filter((item) => item.status === "PASSED").map((item) => item.criterionId);
          const failedCriteria = evaluations.filter((item) => item.status === "FAILED").map((item) => item.criterionId);
          const partialCriteria = evaluations.filter((item) => item.status === "PARTIAL").map((item) => item.criterionId);
          const requiredFailed = requiredCriteria.some((criterion) => byId.get(criterion.id)?.status === "FAILED");
          const allRequiredPassed = requiredCriteria.every((criterion) => byId.get(criterion.id)?.status === "PASSED");
          result = this.result(request, {
            status: requiredFailed ? "FAILED" : allRequiredPassed ? "PASSED" : "PARTIAL",
            confidence: requiredFailed && requiredCriteria.every((criterion) =>
              byId.get(criterion.id)?.status === "PASSED" || byId.get(criterion.id)?.status === "FAILED")
              ? "HIGH" : allRequiredPassed ? "HIGH" : "LOW",
            passedCriteria,
            failedCriteria,
            partialCriteria,
            evidenceIds,
            summary: requiredFailed
              ? "One or more required criteria failed trusted semantic verification."
              : allRequiredPassed
                ? "All required criteria passed trusted semantic verification."
                : "Trusted semantic verification completed, but one or more required criteria remain partial.",
          });
        }
      }

      await transactionState.verification<VerificationResult>().create(result.id, result);
      return result;
    });
  }

  async get(id: string): Promise<VerificationResult | undefined> {
    const normalizedId = id.trim();
    if (!normalizedId) return undefined;
    const record = await this.state.verification<VerificationResult>().get(normalizedId);
    return record &&
      record.id === normalizedId &&
      isVerificationResult(record.data) &&
      record.data.id === normalizedId
      ? record.data
      : undefined;
  }

  async forRequest(requestId: string): Promise<VerificationResult[]> {
    const normalizedId = requestId.trim();
    if (!normalizedId) return [];
    const records = await this.state.verification<VerificationResult>().list();
    return records
      .filter((record) =>
        isVerificationResult(record.data) &&
        record.id === record.data.id &&
        record.data.requestId === normalizedId,
      )
      .map((record) => record.data);
  }

  private partialResult(
    request: VerificationRequest,
    evidenceIds: string[],
    failureReason: string,
    summary: string,
  ): VerificationResult {
    return this.result(request, {
      status: "PARTIAL",
      confidence: "LOW",
      passedCriteria: [],
      failedCriteria: [],
      partialCriteria: request.criteria.filter((criterion) => criterion.required).map((criterion) => criterion.id),
      evidenceIds,
      summary,
      failureReason,
    });
  }

  private normalizeRequest(request: VerificationRequest): VerificationRequest {
    if (!request.id?.trim() || !request.missionId?.trim() || !request.taskId?.trim()) {
      throw new Error("Verification, mission, and task IDs are required.");
    }
    if (typeof request.description !== "string" || !request.description.trim() ||
        !Array.isArray(request.criteria) || !Array.isArray(request.preferredMethods) ||
        typeof request.requiresEvidence !== "boolean" ||
        typeof request.createdAt !== "string" || !Number.isFinite(Date.parse(request.createdAt))) {
      throw new Error("Verification description, criteria, methods, evidence policy, and creation timestamp are required.");
    }
    const allowedMethods = new Set([
      "ASSERTION", "FILE", "API", "BROWSER", "DATABASE", "COMMAND",
      "SCREENSHOT", "LOG", "TEST", "HUMAN_APPROVAL", "MULTI_SOURCE",
    ]);
    if (request.preferredMethods.some((method) =>
      typeof method !== "string" || !allowedMethods.has(method))) {
      throw new Error("Verification methods contain an unsupported value.");
    }
    const criteria = request.criteria.map((criterion) => {
      if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) {
        throw new Error("Every verification criterion must be an object.");
      }
      return {
        ...criterion,
        id: typeof criterion.id === "string" ? criterion.id.trim() : "",
        description: typeof criterion.description === "string" ? criterion.description.trim() : "",
        expected: typeof criterion.expected === "string" ? criterion.expected.trim() : "",
      };
    });
    if (criteria.some((criterion) =>
      !criterion.id || !criterion.description || !criterion.expected ||
      typeof criterion.required !== "boolean")) {
      throw new Error("Every verification criterion must have an ID, description, expected value, and required flag.");
    }
    if (new Set(criteria.map((criterion) => criterion.id)).size !== criteria.length) {
      throw new Error("Verification criterion IDs must be unique.");
    }
    return {
      ...structuredClone(request),
      id: request.id.trim(),
      missionId: request.missionId.trim(),
      taskId: request.taskId.trim(),
      executionRequestId: typeof request.executionRequestId === "string"
        ? request.executionRequestId.trim() || undefined
        : undefined,
      description: request.description.trim(),
      criteria,
      preferredMethods: [...new Set(request.preferredMethods)],
    };
  }

  private matchesRequest(evidence: Evidence, request: VerificationRequest): boolean {
    return evidence.verificationRequestId === request.id &&
      evidence.missionId === request.missionId &&
      evidence.taskId === request.taskId &&
      (evidence.executionRequestId || undefined) === (request.executionRequestId || undefined);
  }

  private result(
    request: VerificationRequest,
    fields: Omit<VerificationResult, "id" | "requestId" | "verifiedAt">,
  ): VerificationResult {
    return {
      id: `verification-result-${crypto.randomUUID()}`,
      requestId: request.id,
      ...fields,
      verifiedAt: new Date().toISOString(),
    };
  }
}
