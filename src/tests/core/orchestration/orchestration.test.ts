import {
    existsSync,
    rmSync,
} from "node:fs";

import {
    join,
} from "node:path";

import {
    HappyOrchestrator,
} from "../../../core/orchestration/orchestrator";

import {
    JsonFileStateAdapter,
} from "../../../core/persistence/adapters/json-file-adapter";

import {
    PersistenceService,
} from "../../../core/persistence/service";

import {
    createHappyStateStore,
} from "../../../core/state/factory";

import {
    InMemoryTenantPersistenceAdapter,
} from "../../../core/persistence/adapters/in-memory-tenant-adapter";

function assert(
    condition: boolean,
    message: string,
): void {
    if (!condition) {
        throw new Error(message);
    }
}

async function main(): Promise<void> {
    const testDirectory =
        join(
            process.cwd(),
            ".happy-step23-persistence-test",
        );

    const stateFile =
        join(
            testDirectory,
            "orchestration-state.json",
        );

    if (existsSync(testDirectory)) {
        rmSync(
            testDirectory,
            {
                recursive: true,
                force: true,
            },
        );
    }

    // ==============================================
    // FIRST ORCHESTRATOR INSTANCE
    // ==============================================

    const happy =
        new HappyOrchestrator(
            stateFile,
        );

    const disconnectedWorker = await happy.runMissionTaskDispatch({
        tenantScope: {
            workerPrincipalId: "worker-principal-test",
            organizationId: "org-a",
            workspaceId: "workspace-a",
            userId: "user-a",
        },
        missionId: "mission-not-connected",
        taskId: "task-not-connected",
        ownerId: "worker-instance-test",
        leaseMilliseconds: 30_000,
        provider: {
            providerId: "must-not-run",
            supportsIdempotencyKeys: true,
            async dispatch() {
                throw new Error("disconnected worker must not call a provider");
            },
        },
    });
    assert(
        disconnectedWorker.status === "NOT_CONNECTED",
        "default orchestration facade must fail closed until trusted worker dependencies are composed.",
    );

    const disconnectedScheduler = await happy.runNextReadyMissionTaskDispatch({
        scope: { organizationId: "org-a", workspaceId: "workspace-a", userId: "user-a" },
        tenantScope: {
            workerPrincipalId: "worker-principal-test",
            organizationId: "org-a",
            workspaceId: "workspace-a",
            userId: "user-a",
        },
        ownerId: "worker-instance-test",
        leaseMilliseconds: 30_000,
        provider: {
            providerId: "must-not-run",
            supportsIdempotencyKeys: true,
            async dispatch() {
                throw new Error("scheduler without durable persistence must not call a provider");
            },
        },
    });
    assert(
        disconnectedScheduler.status === "NOT_CONNECTED" &&
            disconnectedScheduler.missing === "TENANT_PERSISTENCE",
        "scheduler must distinguish missing durable persistence from an empty task queue.",
    );

    const lowRisk =
        await happy.run({
            id:
                "pipeline-low-risk",
            command:
                "research the current HAPPY architecture",
            organizationId:
                "org-a",
            workspaceId:
                "workspace-a",
            activeProjectId:
                "project-happy",
            activeMissionId:
                "mission-001",
            activeTaskId:
                "task-001",
            userId:
                "user-a",
            source:
                "TEXT",
            approved:
                false,
            createdAt:
                new Date().toISOString(),
        });

    assert(
        lowRisk.trace.stages.some(
            (stage) =>
                stage.stage === "COMMAND",
        ),
        "COMMAND stage missing.",
    );

    assert(
        lowRisk.trace.stages.some(
            (stage) =>
                stage.stage === "CONTEXT",
        ),
        "CONTEXT stage missing.",
    );

    assert(
        lowRisk.trace.stages.some(
            (stage) =>
                stage.stage === "MEMORY",
        ),
        "MEMORY stage missing.",
    );

    assert(
        lowRisk.trace.stages.some(
            (stage) =>
                stage.stage === "REASON",
        ),
        "REASON stage missing.",
    );

    assert(
        lowRisk.trace.stages.some(
            (stage) =>
                stage.stage === "PLAN",
        ),
        "PLAN stage missing.",
    );

    // ==============================================
    // HIGH-RISK APPROVAL
    // ==============================================

    const approvalCase =
        await happy.run({
            id:
                "pipeline-approval",
            command:
                "deploy the HAPPY application to production",
            organizationId:
                "org-a",
            workspaceId:
                "workspace-a",
            activeProjectId:
                "project-happy",
            activeMissionId:
                "mission-001",
            activeTaskId:
                "task-001",
            userId:
                "user-a",
            source:
                "TEXT",
            approved:
                false,
            createdAt:
                new Date().toISOString(),
        });

    assert(
        approvalCase.status ===
            "WAITING_APPROVAL",
        "Approval gate failed.",
    );

    assert(
        approvalCase.persisted,
        "Waiting approval result was not persisted.",
    );

    assert(
        !approvalCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "EXECUTION",
        ),
        "Execution happened before approval.",
    );

    const mediumRiskCase = await happy.run({
        id: "pipeline-medium-risk",
        command: "query the customer database and summarize user data",
        organizationId: "org-a",
        workspaceId: "workspace-a",
        userId: "user-a",
        source: "TEXT",
        approved: false,
        createdAt: new Date().toISOString(),
    });

    assert(
        mediumRiskCase.status === "WAITING_APPROVAL",
        "MEDIUM-risk database/data operation did not require approval.",
    );
    assert(
        !mediumRiskCase.trace.stages.some((stage) => stage.stage === "EXECUTION"),
        "MEDIUM-risk operation executed before persisted approval.",
    );

    // ==============================================
    // APPROVED EXECUTION
    // ==============================================

    const unverifiedApproval =
        await happy.run({
            id: "pipeline-forged-approved-flag",
            command: "deploy the HAPPY application to production",
            organizationId: "org-a",
            workspaceId: "workspace-a",
            activeProjectId: "project-happy",
            activeMissionId: "mission-001",
            activeTaskId: "task-001",
            userId: "user-a",
            source: "TEXT",
            approved: true,
            createdAt: new Date().toISOString(),
        });

    assert(
        unverifiedApproval.status === "WAITING_APPROVAL",
        "Caller-controlled approved=true bypassed persisted approval verification.",
    );

    const verifierFailureHappy = new HappyOrchestrator(
        stateFile,
        {
            async verifyPersistedApproval() {
                throw new Error("approval store unavailable");
            },
        },
    );

    const verifierFailure = await verifierFailureHappy.run({
        id: "pipeline-verifier-failure",
        command: "deploy the HAPPY application to production",
        organizationId: "org-a",
        workspaceId: "workspace-a",
        userId: "user-a",
        source: "TEXT",
        approved: true,
        createdAt: new Date().toISOString(),
    }, {
        authenticatedActorUserId: "founder-001",
        organizationId: "org-a",
        workspaceId: "workspace-a",
    });

    assert(
        verifierFailure.status === "WAITING_APPROVAL",
        "Approval verifier exception did not fail closed to WAITING_APPROVAL.",
    );
    assert(
        !verifierFailure.trace.stages.some((stage) => stage.stage === "EXECUTION"),
        "Execution proceeded after approval verifier failure.",
    );

    const authorizedHappy = new HappyOrchestrator(
        stateFile,
        {
            async verifyPersistedApproval(context) {
                assert(
                    context.organizationId === "org-a" &&
                    context.workspaceId === "workspace-a" &&
                    context.requesterUserId === "user-a" &&
                    context.authenticatedActorUserId === "founder-001",
                    "Approval verifier received an incorrect tenant/requester scope.",
                );
                return true;
            },
        },
    );

    const approvedCase =
        await authorizedHappy.run({
            id:
                "pipeline-approved",
            command:
                "deploy this project to production",
            organizationId:
                "org-a",
            workspaceId:
                "workspace-a",
            activeProjectId:
                "project-happy",
            activeMissionId:
                "mission-001",
            activeTaskId:
                "task-001",
            userId:
                "user-a",
            source:
                "TEXT",
            approved:
                true,
            createdAt:
                new Date().toISOString(),
        }, {
            authenticatedActorUserId: "founder-001",
            organizationId: "org-a",
            workspaceId: "workspace-a",
        });

    assert(
        approvedCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "MISSION",
        ),
        "MISSION stage missing.",
    );

    assert(
        approvedCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "TASK_GRAPH",
        ),
        "TASK_GRAPH stage missing.",
    );

    assert(
        approvedCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "EXECUTION",
        ),
        "EXECUTION stage missing.",
    );

    assert(
        approvedCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "VERIFICATION",
        ),
        "VERIFICATION stage missing.",
    );

    assert(
        approvedCase.trace.stages.some(
            (stage) =>
                stage.stage ===
                "PERSIST" &&
                stage.status ===
                "COMPLETED",
        ),
        "PERSIST completion missing.",
    );

    assert(
        approvedCase.persisted,
        "Pipeline persistence flag is false.",
    );

    assert(
        approvedCase.status !==
            "COMPLETED",
        "Fake real-world completion detected.",
    );

    assert(
        approvedCase.status ===
            "NOT_YET_CONNECTED" ||
        approvedCase.status ===
            "PARTIAL" ||
        approvedCase.status ===
            "FAILED",
        "Unexpected approved pipeline state.",
    );

    // ==============================================
    // FILE EXISTS
    // ==============================================

    assert(
        existsSync(stateFile),
        "Orchestration persistence file was not created.",
    );

    // ==============================================
    // RESTART SIMULATION
    // ==============================================

    const restartedPersistence =
        new PersistenceService(
            new JsonFileStateAdapter(
                stateFile,
            ),
        );

    const restartedStore =
        createHappyStateStore(
            restartedPersistence,
            "org-a",
            "workspace-a",
            "user-a",
        );

    const restoredCommand =
        await restartedStore
            .repository("COMMAND")
            .list();

    const restoredMission =
        approvedCase.missionId
            ? await restartedStore
                .mission()
                .get(
                    approvedCase.missionId,
                )
            : undefined;

    const restoredExecution =
        approvedCase.executionRequestId
            ? await restartedStore
                .execution()
                .get(
                    approvedCase.executionRequestId,
                )
            : undefined;
    const restoredTasks =
        await restartedStore
            .task()
            .list();

    type PersistedExecutionRecord = {
        data?: {
            approved?: boolean;
        };
    };
    type PersistedTaskRecord = {
        data?: {
            status?: string;
            dependencyIds?: string[];
            targetReference?: {
                entityId?: string;
                entityType?: string;
            };
        };
    };

    const restoredExecutionRecord =
        restoredExecution as
            PersistedExecutionRecord | undefined;
    const verifiedApprovalReachedExecution =
        restoredExecutionRecord?.data?.approved === true;

    assert(
        verifiedApprovalReachedExecution,
        "Verified approval was not propagated to the execution request.",
    );

    const persistedTaskRecords =
        restoredTasks.map(
            (record) => record as PersistedTaskRecord,
        );
    const targetTask = persistedTaskRecords.find(
        (record) =>
            record.data?.targetReference?.entityId ===
            "project-happy",
    );
    const rootTask = persistedTaskRecords.find(
        (record) =>
            (record.data?.dependencyIds ?? []).length === 0,
    );

    assert(
        targetTask !== undefined,
        "Resolved project target was not preserved in the persisted mission task graph.",
    );
    assert(
        (rootTask?.data?.status === "BLOCKED" || rootTask?.data?.status === "FAILED"),
        "The root task was not held after execution or verification failed.",
    );
    assert(
        targetTask?.data?.status === "PENDING",
        "A dependent task ran before its prerequisite passed verification.",
    );
    const restoredVerification =
        approvedCase.verificationRequestId
            ? await restartedStore
                .verification()
                .get(
                    approvedCase.verificationRequestId,
                )
            : undefined;
    const restoredEvidence =
        approvedCase.verificationRequestId
            ? await restartedStore
                .evidence()
                .list()
            : [];

    type PersistedEvidenceRecord = {
        data?: {
            verificationRequestId?: string;
            executionRequestId?: string;
        };
    };

    const executionEvidenceRestored =
        restoredEvidence
            .map(
                (record) =>
                    record as PersistedEvidenceRecord,
            )
            .some(
                (record) =>
                    record.data?.verificationRequestId ===
                        approvedCase.verificationRequestId &&
                    record.data?.executionRequestId ===
                        approvedCase.executionRequestId,
            );

    assert(
        executionEvidenceRestored,
        "Execution evidence was not restored after restart.",
    );

    const evidencePersisted =
        restoredEvidence.length > 0;

    const restoredAudits =
        await restartedStore
            .audit()
            .list();

    assert(
        restoredCommand.length >= 2,
        "Persisted commands were not restored after restart.",
    );

    assert(
        restoredMission !==
            undefined,
        "Mission was not restored after restart.",
    );

    assert(
        restoredExecution !==
            undefined,
        "Execution state was not restored after restart.",
    );

    assert(
        restoredVerification !==
            undefined,
        "Verification state was not restored after restart.",
    );

    assert(
        restoredTasks.length >= 5,
        "Mission task graph was not persisted.",
    );

    assert(
        restoredAudits.length >= 1,
        "Audit state was not persisted.",
    );

    // ==============================================
    // TENANT ISOLATION
    // ==============================================

    const otherTenant =
        createHappyStateStore(
            restartedPersistence,
            "org-b",
            "workspace-b",
            "user-b",
        );

    const otherTenantCommands =
        await otherTenant
            .repository("COMMAND")
            .list();

    assert(
        otherTenantCommands.length === 0,
        "Cross-tenant command visibility detected.",
    );

    let crossTenantBlocked =
        false;

    const persistedCommandId =
        restoredCommand[0]?.id;

    assert(
        persistedCommandId !== undefined,
        "No persisted command ID available for isolation test.",
    );

    try {
        await otherTenant
            .repository("COMMAND")
            .get(
                persistedCommandId,
            );
    } catch (error) {
        crossTenantBlocked =
            error instanceof Error &&
            error.message ===
                "TENANT_ISOLATION_VIOLATION";
    }

    assert(
        crossTenantBlocked,
        "Cross-tenant direct read was not blocked.",
    );

    // ==============================================
    // DURABLE PIPELINE MISSION + TASK INTEGRATION
    // ==============================================

    const durableTenantStore = new InMemoryTenantPersistenceAdapter();
    const durableStateFile = join(testDirectory, "durable-mode-must-not-use-local-file.json");
    const durableHappy = new HappyOrchestrator(
        durableStateFile,
        undefined,
        durableTenantStore,
    );
    const durableResult = await durableHappy.run({
        id: "pipeline-durable-mission",
        command: "research the HAPPY platform architecture",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
        userId: "user-durable",
        source: "TEXT",
        createdAt: new Date().toISOString(),
    }, {
        authenticatedActorUserId: "user-durable",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
    });
    const durableScope = {
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
        userId: "user-durable",
    };
    const durableMissions = await durableTenantStore.list<{ taskIds: string[] }>(
        durableScope,
        { entityType: "MISSION" },
    );
    const durableTasks = await durableTenantStore.list<{ missionId: string; status: string }>(
        durableScope,
        { entityType: "TASK" },
    );

    assert(
        durableResult.missionId !== undefined &&
        durableMissions.some((record) => record.id === durableResult.missionId),
        "Main orchestration pipeline did not persist its mission through the durable tenant adapter.",
    );
    assert(
        durableTasks.length > 0 &&
        durableTasks.every((record) => record.data.missionId === durableResult.missionId),
        "Main orchestration pipeline did not persist the complete task graph in the durable tenant adapter.",
    );
    assert(
        durableTasks.some((record) => record.version > 1),
        "Main orchestration pipeline did not persist task lifecycle transitions through the durable adapter.",
    );
    const durableCommands = await durableTenantStore.list(
        durableScope,
        { entityType: "COMMAND" },
    );
    const durableMemories = await durableTenantStore.list(
        durableScope,
        { entityType: "MEMORY" },
    );
    const durablePlanRecords = await durableTenantStore.list(
        durableScope,
        { entityType: "MISSION" },
    );
    const durableAuditRecords = await durableTenantStore.list(
        durableScope,
        { entityType: "AUDIT_EVENT" },
    );
    assert(
        durableCommands.some((record) => (record.data as { rawInput?: string }).rawInput === "research the HAPPY platform architecture"),
        "Durable pipeline did not store its command in tenant persistence.",
    );
    assert(
        durableMemories.length === 0,
        "Durable pipeline must not create unsupported SESSION memory; its command is already durable.",
    );
    assert(
        durablePlanRecords.some((record) => record.id.startsWith("plan-")),
        "Durable pipeline did not store its execution plan in tenant persistence.",
    );
    assert(
        durableAuditRecords.some((record) => record.id === "audit-final-pipeline-durable-mission"),
        "Durable pipeline did not store its final audit event in tenant persistence.",
    );
    const durableVerificationRequests = await durableTenantStore.list(
        durableScope,
        { entityType: "VERIFICATION_REQUEST" },
    );
    const durableVerifications = await durableTenantStore.list(
        durableScope,
        { entityType: "VERIFICATION" },
    );
    const durableEvidence = await durableTenantStore.list(
        durableScope,
        { entityType: "EVIDENCE" },
    );
    assert(
        durableVerificationRequests.length > 0,
        "Durable pipeline did not persist verification requests in tenant persistence.",
    );
    assert(
        durableVerifications.length > 0,
        "Durable pipeline did not persist verification results in tenant persistence.",
    );
    assert(
        durableEvidence.length > 0,
        "Durable pipeline did not persist execution evidence in tenant persistence.",
    );
    assert(
        !existsSync(durableStateFile),
        "Durable pipeline unexpectedly created or wrote the legacy local JSON state file.",
    );

    const durableApprovalResult = await durableHappy.run({
        id: "pipeline-durable-approval",
        command: "deploy the HAPPY application to production",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
        userId: "user-durable",
        source: "TEXT",
        approved: false,
        createdAt: new Date().toISOString(),
    }, {
        authenticatedActorUserId: "user-durable",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
    });
    const durableApprovals = await durableTenantStore.list(
        durableScope,
        { entityType: "APPROVAL" },
    );
    const durableAuditsAfterApproval = await durableTenantStore.list(
        durableScope,
        { entityType: "AUDIT_EVENT" },
    );
    assert(
        durableApprovalResult.status === "WAITING_APPROVAL" &&
        durableApprovals.some((record) =>
            record.id === "approval-pipeline-durable-approval" &&
            (record.data as { status?: string }).status === "WAITING_APPROVAL",
        ),
        "Durable pipeline did not persist the approval gate in tenant storage.",
    );
    assert(
        durableAuditsAfterApproval.some((record) =>
            record.id === "audit-pipeline-durable-approval",
        ),
        "Durable pipeline did not persist the waiting-approval audit event in tenant storage.",
    );
    assert(
        !existsSync(durableStateFile),
        "Durable approval flow unexpectedly wrote to the legacy local JSON state file.",
    );

    const missionsBeforePrincipalMismatch = await durableTenantStore.list<{ taskIds: string[] }>(
        durableScope,
        { entityType: "MISSION" },
    );
    const missionCountBeforePrincipalMismatch = missionsBeforePrincipalMismatch.length;
    const mismatchStateFile = join(testDirectory, "principal-mismatch-state.json");
    const mismatchHappy = new HappyOrchestrator(
        mismatchStateFile,
        undefined,
        durableTenantStore,
    );
    const mismatchedPrincipalResult = await mismatchHappy.run({
        id: "pipeline-durable-principal-mismatch",
        command: "research the HAPPY platform architecture",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
        userId: "user-durable",
        source: "TEXT",
        createdAt: new Date().toISOString(),
    }, {
        authenticatedActorUserId: "different-user",
        organizationId: "org-durable",
        workspaceId: "workspace-durable",
    });
    const durableMissionsAfterMismatch = await durableTenantStore.list(
        durableScope,
        { entityType: "MISSION" },
    );
    assert(
        mismatchedPrincipalResult.status === "NOT_YET_CONNECTED" &&
        durableMissionsAfterMismatch.length === missionCountBeforePrincipalMismatch,
        "Durable pipeline did not fail closed on a request/verified-principal mismatch.",
    );
    assert(
        !existsSync(mismatchStateFile),
        "A mismatched durable principal wrote request data to the legacy local state file before failing closed.",
    );

    // ==============================================
    // CLEANUP
    // ==============================================

    if (existsSync(testDirectory)) {
        rmSync(
            testDirectory,
            {
                recursive: true,
                force: true,
            },
        );
    }

    console.log(
        "STEP 23 persistence integration test: PASS",
    );

    console.log({
        commandPersisted:
            restoredCommand.length >= 2,

        missionPersisted:
            restoredMission !==
            undefined,

        taskGraphPersisted:
            restoredTasks.length >= 5,

        executionPersisted:
            restoredExecution !==
            undefined,

        verificationPersisted:
            restoredVerification !==
            undefined,
        evidencePersisted:
            evidencePersisted,

        auditPersisted:
            restoredAudits.length >= 1,

        restartRecovery:
            true,

        tenantIsolation:
            true,

        crossTenantBlocked,

        approvalGate:
            approvalCase.status ===
            "WAITING_APPROVAL",

        fakeCompletionPrevented:
            approvedCase.status !==
            "COMPLETED",

        persistedFlag:
            approvedCase.persisted,
    });
}

main().catch(
    (error: unknown) => {
        console.error(error);
        process.exitCode = 1;
    },
);

