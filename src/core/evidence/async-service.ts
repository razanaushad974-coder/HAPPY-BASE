import type { AsyncHappyStateStore } from "../state/async-happy-state-store";
import type { Mission, MissionTask } from "../mission/types";
import type { ExecutionRequest } from "../execution/types";
import type { VerificationRequest } from "../verification/types";
import type { Evidence, EvidenceInput } from "./types";

const EVIDENCE_TYPES = new Set([
  "TEXT", "JSON", "FILE", "SCREENSHOT", "VIDEO", "AUDIO",
  "API_RESPONSE", "DATABASE_RESULT", "COMMAND_OUTPUT", "TEST_RESULT",
  "LOG", "HUMAN_CONFIRMATION",
]);
const EVIDENCE_SOURCES = new Set([
  "EXECUTION", "FILE", "API", "BROWSER", "DATABASE",
  "COMMAND", "TEST", "HUMAN", "SYSTEM",
]);

/** Validate persisted state at every read boundary, not only on capture. */
function isPersistedEvidence(value: unknown, storageId?: string): value is Evidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  const metadata = evidence.metadata;
  return typeof evidence.id === "string" && !!evidence.id.trim() &&
    (storageId === undefined || evidence.id === storageId) &&
    typeof evidence.verificationRequestId === "string" && !!evidence.verificationRequestId.trim() &&
    typeof evidence.missionId === "string" && !!evidence.missionId.trim() &&
    typeof evidence.taskId === "string" && !!evidence.taskId.trim() &&
    (evidence.executionRequestId === undefined ||
      (typeof evidence.executionRequestId === "string" && !!evidence.executionRequestId.trim())) &&
    typeof evidence.type === "string" && EVIDENCE_TYPES.has(evidence.type) &&
    typeof evidence.source === "string" && EVIDENCE_SOURCES.has(evidence.source) &&
    typeof evidence.title === "string" && !!evidence.title.trim() &&
    (evidence.content === undefined || typeof evidence.content === "string") &&
    (evidence.uri === undefined || (typeof evidence.uri === "string" && !!evidence.uri.trim())) &&
    !!((typeof evidence.content === "string" && evidence.content.trim()) ||
      (typeof evidence.uri === "string" && evidence.uri.trim())) &&
    (evidence.checksum === undefined ||
      (typeof evidence.checksum === "string" && !!evidence.checksum.trim())) &&
    (metadata === undefined ||
      (!!metadata && typeof metadata === "object" && !Array.isArray(metadata) &&
        Object.getPrototypeOf(metadata) === Object.prototype)) &&
    typeof evidence.capturedAt === "string" &&
    Number.isFinite(Date.parse(evidence.capturedAt)) &&
    typeof evidence.isPrimary === "boolean";
}

const EVIDENCE_TYPES = new Set([
  "TEXT", "JSON", "FILE", "SCREENSHOT", "VIDEO", "AUDIO",
  "API_RESPONSE", "DATABASE_RESULT", "COMMAND_OUTPUT", "TEST_RESULT",
  "LOG", "HUMAN_CONFIRMATION",
]);
const EVIDENCE_SOURCES = new Set([
  "EXECUTION", "FILE", "API", "BROWSER", "DATABASE",
  "COMMAND", "TEST", "HUMAN", "SYSTEM",
]);

/** Rejects corrupt or identity-spoofed persisted evidence before it is exposed. */
function isValidPersistedEvidence(value: unknown, storageId: string): value is Evidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (
    item.id !== storageId ||
    typeof item.verificationRequestId !== "string" || !item.verificationRequestId.trim() ||
    typeof item.missionId !== "string" || !item.missionId.trim() ||
    typeof item.taskId !== "string" || !item.taskId.trim() ||
    typeof item.title !== "string" || !item.title.trim() ||
    typeof item.type !== "string" || !EVIDENCE_TYPES.has(item.type) ||
    typeof item.source !== "string" || !EVIDENCE_SOURCES.has(item.source) ||
    typeof item.capturedAt !== "string" || !Number.isFinite(Date.parse(item.capturedAt)) ||
    typeof item.isPrimary !== "boolean"
  ) return false;
  if (item.executionRequestId !== undefined &&
      (typeof item.executionRequestId !== "string" || !item.executionRequestId.trim())) return false;
  if (item.content !== undefined && typeof item.content !== "string") return false;
  if (item.uri !== undefined && (typeof item.uri !== "string" || !item.uri.trim())) return false;
  if (item.checksum !== undefined &&
      (typeof item.checksum !== "string" || !item.checksum.trim())) return false;
  if (item.metadata !== undefined) {
    if (!item.metadata || typeof item.metadata !== "object" || Array.isArray(item.metadata)) return false;
    const prototype = Object.getPrototypeOf(item.metadata);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  return typeof item.content === "string" && item.content.trim().length > 0 ||
    typeof item.uri === "string" && item.uri.trim().length > 0;
}

/**
 * Tenant-scoped asynchronous evidence service.
 *
 * Evidence is append-only and can only be captured against an already
 * registered verification request whose mission, task and optional execution
 * request all match. Ownership checks and insertion share one tenant
 * transaction so evidence cannot be attached to stale or foreign work.
 */
export class AsyncEvidenceService {
  constructor(private readonly state: AsyncHappyStateStore) {}

  async capture(input: EvidenceInput): Promise<Evidence> {
    if (!input.verificationRequestId?.trim()) {
      throw new Error("Verification request ID is required.");
    }
    if (!input.missionId?.trim() || !input.taskId?.trim()) {
      throw new Error("Mission ID and task ID are required.");
    }
    if (typeof input.title !== "string" || !input.title.trim()) {
      throw new Error("Evidence title is required.");
    }
    if (!EVIDENCE_TYPES.has(input.type) || !EVIDENCE_SOURCES.has(input.source)) {
      throw new Error("Evidence type or source is unsupported.");
    }
    if (input.content !== undefined && typeof input.content !== "string") {
      throw new Error("Evidence content must be a string.");
    }
    if (input.uri !== undefined &&
        (typeof input.uri !== "string" || !input.uri.trim())) {
      throw new Error("Evidence URI must be a non-empty string when supplied.");
    }
    if (
      (input.content === undefined || input.content.trim().length === 0) &&
      (input.uri === undefined || input.uri.trim().length === 0)
    ) {
      throw new Error("Evidence content or URI is required.");
    }
    if (input.checksum !== undefined &&
        (typeof input.checksum !== "string" || !input.checksum.trim())) {
      throw new Error("Evidence checksum must be a non-empty string when supplied.");
    }
    if (input.isPrimary !== undefined && typeof input.isPrimary !== "boolean") {
      throw new Error("Evidence primary flag must be boolean.");
    }
    if (input.metadata !== undefined) {
      const metadataPrototype = input.metadata && typeof input.metadata === "object"
        ? Object.getPrototypeOf(input.metadata)
        : undefined;
      if (
        !input.metadata ||
        typeof input.metadata !== "object" ||
        Array.isArray(input.metadata) ||
        (metadataPrototype !== Object.prototype && metadataPrototype !== null)
      ) {
        throw new Error("Evidence metadata must be a plain object when supplied.");
      }
    }

    const verificationRequestId = input.verificationRequestId.trim();
    const missionId = input.missionId.trim();
    const taskId = input.taskId.trim();
    const executionRequestId = input.executionRequestId?.trim() || undefined;

    const evidence: Evidence = {
      id: `evidence-${crypto.randomUUID()}`,
      verificationRequestId,
      executionRequestId,
      missionId,
      taskId,
      type: input.type,
      source: input.source,
      title: input.title.trim(),
      content: input.content?.trim() || undefined,
      uri: input.uri?.trim() || undefined,
      checksum: input.checksum,
      metadata: input.metadata ? structuredClone(input.metadata) : undefined,
      capturedAt: new Date().toISOString(),
      isPrimary: input.isPrimary ?? false,
    };

    return this.state.transaction(async (transactionState) => {
      const requestRecord = await transactionState
        .verificationRequest<VerificationRequest>()
        .get(verificationRequestId);
      if (
        !requestRecord ||
        requestRecord.id !== verificationRequestId ||
        requestRecord.data.id !== verificationRequestId ||
        requestRecord.data.missionId !== missionId ||
        requestRecord.data.taskId !== taskId ||
        (requestRecord.data.executionRequestId || undefined) !== executionRequestId
      ) {
        throw new Error("Evidence verification request does not match the mission, task, or execution request.");
      }

      const [missionRecord, taskRecord] = await Promise.all([
        transactionState.mission<Mission>().get(missionId),
        transactionState.task<MissionTask>().get(taskId),
      ]);
      if (
        !missionRecord ||
        !taskRecord ||
        missionRecord.id !== missionId ||
        missionRecord.data.id !== missionId ||
        !missionRecord.data.taskIds.includes(taskId) ||
        taskRecord.id !== taskId ||
        taskRecord.data.id !== taskId ||
        taskRecord.data.missionId !== missionId
      ) {
        throw new Error("Evidence mission and task do not match the registered verification request.");
      }

      if (executionRequestId) {
        const executionRecord = await transactionState
          .execution<ExecutionRequest>()
          .get(executionRequestId);
        if (
          !executionRecord ||
          executionRecord.id !== executionRequestId ||
          executionRecord.data.id !== executionRequestId ||
          executionRecord.data.missionId !== missionId ||
          executionRecord.data.taskId !== taskId
        ) {
          throw new Error("Evidence execution request does not match the mission and task.");
        }
      }

      await transactionState.evidence<Evidence>().create(evidence.id, evidence);
      return evidence;
    });
  }

  async get(id: string): Promise<Evidence | undefined> {
    const normalizedId = id.trim();
    if (!normalizedId) return undefined;
    const record = await this.state.evidence<Evidence>().get(normalizedId);
    return record && isValidPersistedEvidence(record.data, normalizedId)
      ? record.data
      : undefined;
  }

  async forVerification(verificationRequestId: string): Promise<Evidence[]> {
    const normalizedId = verificationRequestId.trim();
    if (!normalizedId) return [];
    const records = await this.state.evidence<Evidence>().list();
    return records
      .filter((record) =>
        isValidPersistedEvidence(record.data, record.id) &&
        record.data.verificationRequestId === normalizedId,
      )
      .map((record) => record.data);
  }

  async forTask(taskId: string): Promise<Evidence[]> {
    const normalizedId = taskId.trim();
    if (!normalizedId) return [];
    const records = await this.state.evidence<Evidence>().list();
    return records
      .filter((record) =>
        isValidPersistedEvidence(record.data, record.id) &&
        record.data.taskId === normalizedId,
      )
      .map((record) => record.data);
  }

  async count(): Promise<number> {
    const records = await this.state.evidence<Evidence>().list();
    return records.filter((record) => isValidPersistedEvidence(record.data, record.id)).length;
  }
}
