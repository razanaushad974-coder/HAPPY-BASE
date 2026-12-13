      missionRecord.data.taskIds.map((id) => input.persistence.get<MissionTask>(scope, "TASK", id)),
    );
    if (taskRecords.some((record) => !record)) {
      throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task graph is incomplete in durable storage.");
    }
    const records = taskRecords.filter((record): record is NonNullable<typeof record> => Boolean(record));
    const tasks = records.map((record) => record.data);
    const targetTask = tasks.find((task) => task.id === input.taskId);
    if (!targetTask) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
    if (targetTask.status === input.status) {
      return {
        mission: missionRecord.data,
        graph: this.graphEngine.buildGraph(tasks),
      };
    }

    if (input.status === "COMPLETED" && targetTask.verificationRequired) {
      const verificationRequestId = input.verificationRequestId;
      if (!verificationRequestId?.trim()) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "A persisted PASSED verification is required before completing this task.");
      }
      const [verificationRequest, verification] = await Promise.all([
        input.persistence.get<VerificationRequest>(scope, "VERIFICATION_REQUEST", verificationRequestId),
        input.persistence.get<VerificationResult>(scope, "VERIFICATION", verificationRequestId),
      ]);
      if (!verificationRequest || !verification ||
          verificationRequest.data.id !== verificationRequestId ||
          verificationRequest.data.missionId !== input.missionId ||
          verificationRequest.data.taskId !== input.taskId ||
          verification.data.requestId !== verificationRequestId ||
          verification.data.status !== "PASSED" ||
          !Array.isArray(verification.data.evidenceIds) ||
          verification.data.evidenceIds.length === 0) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted verification is not PASSED or is not bound to this mission task.");
      }
      const evidence = await Promise.all(
        verification.data.evidenceIds.map((evidenceId) => input.persistence.get<Evidence>(scope, "EVIDENCE", evidenceId)),
      );
      if (evidence.some((record) =>
        !record ||
        record.data.verificationRequestId !== verificationRequestId ||
        record.data.missionId !== input.missionId ||
        record.data.taskId !== input.taskId
      )) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Verification evidence is missing or belongs to a different mission task.");
      }
    }

    const transition = this.missionEngine.updateTaskStatus(
      missionRecord.data, tasks, input.taskId, input.status,
    );
    const previousTask = records.find((record) => record.id === input.taskId);
    const nextTask = transition.tasks.find((task) => task.id === input.taskId);
    if (!previousTask || !nextTask) {
      throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
    }

    await input.persistence.transitionMissionTask(scope, {
      missionId: input.missionId,
      taskId: input.taskId,
      expectedMissionVersion: missionRecord.version,
      expectedTaskVersion: previousTask.version,
      nextMission: transition.mission,
      nextTask,
      ...(input.verificationRequestId ? { verificationRequestId: input.verificationRequestId } : {}),
    });

    return {
      mission: transition.mission,
      graph: this.graphEngine.buildGraph(transition.tasks),
    };
  }

  /**
   * Applies a mission-engine task transition and persists both task and
   * aggregate mission state with version-checked writes in one transaction.
   * A rejected graph/transition or stale version rolls back the whole change.
   */
  async transitionTaskDurable(
    input: {
      scope: TenantScope;
      persistence: AsyncTenantPersistenceAdapter;
      missionId: string;
      taskId: string;
      status: MissionTask["status"];
      /** Required when a verification-gated task is being completed. */
      verificationRequestId?: string;
    },
  ): Promise<MissionSnapshot> {
    const scope = input.scope;
    requireCompleteScope(scope);
    if (supportsAtomicMissionGraphPersistence(input.persistence)) {
      return this.transitionTaskWithAtomicPersistence(input);
    }
    return input.persistence.transaction(scope, async (transaction) => {
      const missionRecord = await transaction.get<Mission>(
        scope, "MISSION", input.missionId,
      );
      if (!missionRecord) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission record was not found.");

      const taskRecords = await Promise.all(
        missionRecord.data.taskIds.map((id) =>
          transaction.get<MissionTask>(scope, "TASK", id),
        ),
      );
      if (taskRecords.some((record) => !record)) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task graph is incomplete in durable storage.");
      }

      const records = taskRecords.filter((record): record is NonNullable<typeof record> => Boolean(record));
      const tasks = records.map((record) => record.data);
      const targetTask = tasks.find((task) => task.id === input.taskId);
      if (!targetTask) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
      }

      if (input.status === "COMPLETED" && targetTask.verificationRequired) {