import type { AsyncHappyStateStore } from "../state/async-happy-state-store";
import type { Mission, MissionTask } from "../mission/types";
import type { ExecutionRequest } from "../execution/types";
import type { VerificationRequest } from "../verification/types";
import type { Evidence, EvidenceInput } from "./types";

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
    if (!input.title?.trim()) {
      throw new Error("Evidence title is required.");
    }
    if (
      (input.content === undefined || input.content.trim().length === 0) &&
      (input.uri === undefined || input.uri.trim().length === 0)
    ) {
      throw new Error("Evidence content or URI is required.");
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
    const record = await this.state.evidence<Evidence>().get(id);
    return record?.data;
  }

  async forVerification(verificationRequestId: string): Promise<Evidence[]> {
    const normalizedId = verificationRequestId.trim();
    if (!normalizedId) return [];
    const records = await this.state.evidence<Evidence>().list();
    return records
      .map((record) => record.data)
      .filter((evidence) => evidence.verificationRequestId === normalizedId);
  }

  async forTask(taskId: string): Promise<Evidence[]> {
    const normalizedId = taskId.trim();
    if (!normalizedId) return [];
    const records = await this.state.evidence<Evidence>().list();
    return records
      .map((record) => record.data)
      .filter((evidence) => evidence.taskId === normalizedId);
  }

  async count(): Promise<number> {
    return (await this.state.evidence<Evidence>().list()).length;
  }
}
