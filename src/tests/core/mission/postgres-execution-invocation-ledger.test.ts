import {
  PostgresExecutionInvocationLedger,
} from "../../../core/mission/postgres-execution-invocation-ledger";
import type { WorkerDatabaseSessionProvider } from "../../../core/mission/postgres-worker-database-broker";
import type { WorkerTenantScope } from "../../../core/mission/worker-database-broker";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const scope: WorkerTenantScope = {
    workerPrincipalId: "principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const observation = {
    kind: "ACKNOWLEDGED",
    provider: "happy-execution-engine:v1",
    providerRequestId: "happy-execution:key-1",
    response: { executionResultId: "execution-result-1", requestId: "request-1", evidenceIds: ["evidence-1"], completedAt: "2026-12-01T10:00:00.000Z" },
  } as const;
  const sessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query(sql: string, values: readonly unknown[] = []) {
          calls.push({ sql, values });
          if (sql.includes("claim_execution_invocation")) {
            return { rows: [{
              claim_status: "ACQUIRED",
              claim_token: "claim-token-1",
              provider_request_id: "happy-execution:key-1",
              observation: null,
            }] };
          }
          if (sql.includes("complete_execution_invocation")) {
            return { rows: [{ completed: true }] };
          }
          if (sql.includes("lookup_execution_invocation")) {
            return { rows: [{
              claim_status: "COMPLETED",
              provider_request_id: "happy-execution:key-1",
              observation,
            }] };
          }
          throw new Error("UNEXPECTED_LEDGER_RPC");
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;

  const ledger = new PostgresExecutionInvocationLedger(sessions, scope);
  const claim = await ledger.claim({
    outboxId: "outbox-1",
    idempotencyKey: "key-1",
    payloadDigest: "sha256:" + "a".repeat(64),
    requestId: "request-1",
    providerRequestId: "happy-execution:key-1",
  });
  assert(claim.status === "ACQUIRED" && claim.claimToken === "claim-token-1",
    "ledger did not return the database-issued claim token");
  assert(calls[0].values[4] === "outbox-1",
    "claim was not bound to the immutable outbox id");

  await ledger.complete({
    outboxId: "outbox-1",
    idempotencyKey: "key-1",
    payloadDigest: "sha256:" + "a".repeat(64),
    claimToken: "claim-token-1",
    observation,
  });
  assert(calls[1].values[4] === "outbox-1" && calls[1].values[7] === "claim-token-1",
    "completion did not carry outbox identity and fencing token");

  const found = await ledger.lookup({
    idempotencyKey: "key-1",
    providerRequestId: "happy-execution:key-1",
  });
  assert(found.status === "COMPLETED" && found.observation.kind === "ACKNOWLEDGED",
    "completed database observation was not recovered");
  assert(calls.every((call) => call.sql.startsWith("select ")),
    "ledger exposed a non-fixed SQL operation");
  const foreignLookupSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "IN_PROGRESS",
            provider_request_id: "happy-execution:foreign-key",
            observation: null,
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const foreignLookupLedger = new PostgresExecutionInvocationLedger(foreignLookupSessions, scope);
  const foreignLookup = await foreignLookupLedger.lookup({
    idempotencyKey: "requested-key",
    providerRequestId: "happy-execution:requested-key",
  });
  assert(foreignLookup.status === "CONFLICT",
    "lookup adapter returned IN_PROGRESS for a foreign provider request ID");

  const failureObservation = {
    kind: "DEFINITIVE_FAILURE",
    provider: "happy-execution-engine:v1",
    providerRequestId: "happy-execution:failed-key",
    code: "BLOCKED",
    message: "provider rejected the request",
  } as const;
  const failureCalls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const failureSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query(sql: string, values: readonly unknown[] = []) {
          failureCalls.push({ sql, values });
          if (sql.includes("complete_execution_invocation")) return { rows: [{ completed: true }] };
          if (sql.includes("lookup_execution_invocation")) return { rows: [{
            claim_status: "COMPLETED",
            provider_request_id: "happy-execution:failed-key",
            observation: failureObservation,
          }] };
          throw new Error("UNEXPECTED_FAILURE_LEDGER_RPC");
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const failureLedger = new PostgresExecutionInvocationLedger(failureSessions, scope);
  await failureLedger.complete({
    outboxId: "outbox-failed",
    idempotencyKey: "failed-key",
    payloadDigest: "sha256:" + "b".repeat(64),
    claimToken: "claim-token-failed",
    observation: failureObservation,
  });
  assert((failureCalls[0].values[8] as { providerRequestId?: string }).providerRequestId ===
    "happy-execution:failed-key",
    "failure completion dropped its provider request identity");
  const failedLookup = await failureLedger.lookup({
    idempotencyKey: "failed-key",
    providerRequestId: "happy-execution:failed-key",
  });
  assert(failedLookup.status === "COMPLETED" &&
    failedLookup.observation.kind === "DEFINITIVE_FAILURE" &&
    failedLookup.observation.providerRequestId === "happy-execution:failed-key",
    "failure lookup did not preserve its provider request identity");

  const mismatchedObservationSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "COMPLETED",
            provider_request_id: "happy-execution:requested-key",
            observation: {
              ...failureObservation,
              providerRequestId: "happy-execution:foreign-key",
            },
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const mismatchedLedger = new PostgresExecutionInvocationLedger(mismatchedObservationSessions, scope);
  let mismatchedObservationRejected = false;
  try {
    await mismatchedLedger.lookup({
      idempotencyKey: "requested-key",
      providerRequestId: "happy-execution:requested-key",
    });
  } catch (error) {
    mismatchedObservationRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_PROVIDER_REQUEST_ID_MISMATCH";
  }
  assert(mismatchedObservationRejected,
    "ledger accepted a completed observation bound to another provider request");

  const unboundFailureSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "COMPLETED",
            provider_request_id: "happy-execution:requested-key",
            observation: {
              kind: "DEFINITIVE_FAILURE",
              provider: "happy-execution-engine:v1",
              code: "BLOCKED",
              message: "provider rejected the request",
            },
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const unboundFailureLedger = new PostgresExecutionInvocationLedger(unboundFailureSessions, scope);
  let unboundFailureRejected = false;
  try {
    await unboundFailureLedger.lookup({
      idempotencyKey: "requested-key",
      providerRequestId: "happy-execution:requested-key",
    });
  } catch (error) {
    unboundFailureRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_OBSERVATION";
  }
  assert(unboundFailureRejected,
    "ledger accepted a definitive failure without its provider request identity");


  const mismatchedClaimSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "COMPLETED",
            claim_token: null,
            provider_request_id: "happy-execution:requested-key",
            observation: {
              ...failureObservation,
              providerRequestId: "happy-execution:foreign-key",
            },
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const mismatchedClaimLedger = new PostgresExecutionInvocationLedger(mismatchedClaimSessions, scope);
  let mismatchedClaimRejected = false;
  try {
    await mismatchedClaimLedger.claim({
      outboxId: "outbox-requested",
      idempotencyKey: "requested-key",
      payloadDigest: "sha256:" + "c".repeat(64),
      requestId: "request-requested",
      providerRequestId: "happy-execution:requested-key",
    });
  } catch (error) {
    mismatchedClaimRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_PROVIDER_REQUEST_ID_MISMATCH";
  }
  assert(mismatchedClaimRejected,
    "claim replay accepted a completed observation bound to another provider request");

  const invalidAcknowledgementSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          throw new Error("INVALID_ACKNOWLEDGEMENT_REACHED_DATABASE");
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const invalidAcknowledgementLedger = new PostgresExecutionInvocationLedger(invalidAcknowledgementSessions, scope);
  let emptyAcknowledgementIdRejected = false;
  try {
    await invalidAcknowledgementLedger.complete({
      outboxId: "outbox-empty-id",
      idempotencyKey: "empty-id",
      payloadDigest: "sha256:" + "d".repeat(64),
      claimToken: "claim-token-empty-id",
      observation: {
        kind: "ACKNOWLEDGED",
        provider: "happy-execution-engine:v1",
        providerRequestId: "   ",
        response: {},
      },
    });
  } catch (error) {
    emptyAcknowledgementIdRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_OBSERVATION";
  }
  assert(emptyAcknowledgementIdRejected,
    "adapter accepted an ACKNOWLEDGED observation with an empty provider request id");


  const invalidAcknowledgementResponseSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = { async query() { throw new Error("INVALID_RESPONSE_REACHED_DATABASE"); } };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const invalidAcknowledgementResponseLedger = new PostgresExecutionInvocationLedger(
    invalidAcknowledgementResponseSessions, scope,
  );
  let missingResultIdentityRejected = false;
  try {
    await invalidAcknowledgementResponseLedger.complete({
      outboxId: "outbox-invalid-response",
      idempotencyKey: "invalid-response",
      payloadDigest: "sha256:" + "9".repeat(64),
      claimToken: "claim-token-invalid-response",
      observation: {
        kind: "ACKNOWLEDGED",
        provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:invalid-response",
        response: { evidenceIds: ["evidence-1"] },
      },
    });
  } catch (error) {
    missingResultIdentityRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_ACKNOWLEDGEMENT_RESPONSE";
  }
  assert(missingResultIdentityRejected,
    "ledger accepted an acknowledgement without execution-result and request identity");

  let duplicateEvidenceRejected = false;
  try {
    await invalidAcknowledgementResponseLedger.complete({
      outboxId: "outbox-duplicate-evidence",
      idempotencyKey: "duplicate-evidence",
      payloadDigest: "sha256:" + "8".repeat(64),
      claimToken: "claim-token-duplicate-evidence",
      observation: {
        kind: "ACKNOWLEDGED",
        provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:duplicate-evidence",
        response: {
          executionResultId: "result-duplicate",
          requestId: "request-duplicate",
          evidenceIds: ["evidence-1", "evidence-1"],
          completedAt: null,
        },
      },
    });
  } catch (error) {
    duplicateEvidenceRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_ACKNOWLEDGEMENT_RESPONSE";
  }
  assert(duplicateEvidenceRejected,
    "ledger accepted duplicate evidence IDs in an acknowledged result");

  let accessorResponseRejected = false;
  const accessorResponse = Object.defineProperty({}, "requestId", {
    enumerable: true, get() { throw new Error("UNTRUSTED_GETTER_INVOKED"); },
  });
  try {
    await invalidAcknowledgementResponseLedger.complete({
      outboxId: "outbox-accessor-response",
      idempotencyKey: "accessor-response",
      payloadDigest: "sha256:" + "7".repeat(64),
      claimToken: "claim-token-accessor-response",
      observation: {
        kind: "ACKNOWLEDGED",
        provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:accessor-response",
        response: accessorResponse,
      },
    });
  } catch (error) {
    accessorResponseRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_ACKNOWLEDGEMENT_RESPONSE";
  }
  assert(accessorResponseRejected,
    "ledger invoked or accepted accessor-backed acknowledgement response data");

  // A database row for a different provider request must never grant a claim,
  // even if the RPC labels it ACQUIRED and returns a plausible fencing token.
  const foreignProviderClaimSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "ACQUIRED",
            claim_token: "foreign-claim-token",
            provider_request_id: "happy-execution:foreign-key",
            observation: null,
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const foreignProviderClaimLedger = new PostgresExecutionInvocationLedger(
    foreignProviderClaimSessions, scope,
  );
  const foreignProviderClaim = await foreignProviderClaimLedger.claim({
    outboxId: "outbox-requested",
    idempotencyKey: "requested-key",
    payloadDigest: "sha256:" + "e".repeat(64),
    requestId: "request-requested",
    providerRequestId: "happy-execution:requested-key",
  });
  assert(foreignProviderClaim.status === "CONFLICT",
    "claim adapter trusted an ACQUIRED row bound to a foreign provider request");

  // ACQUIRED without a non-empty database-issued token is not authority to
  // invoke a provider. It must degrade to CONFLICT rather than fabricate one.
  const tokenlessClaimSessions = {
    async withTransaction<T>(operation: (client: never) => Promise<T>): Promise<T> {
      const client = {
        async query() {
          return { rows: [{
            claim_status: "ACQUIRED",
            claim_token: "   ",
            provider_request_id: "happy-execution:requested-key",
            observation: null,
          }] };
        },
      };
      return operation(client as never);
    },
  } as unknown as WorkerDatabaseSessionProvider;
  const tokenlessClaimLedger = new PostgresExecutionInvocationLedger(tokenlessClaimSessions, scope);
  const tokenlessClaim = await tokenlessClaimLedger.claim({
    outboxId: "outbox-tokenless",
    idempotencyKey: "tokenless-key",
    payloadDigest: "sha256:" + "f".repeat(64),
    requestId: "request-tokenless",
    providerRequestId: "happy-execution:requested-key",
  });
  assert(tokenlessClaim.status === "CONFLICT",
    "claim adapter accepted ACQUIRED without a database-issued claim token");


  let blankFailureMessageRejected = false;
  try {
    await invalidAcknowledgementResponseLedger.complete({
      outboxId: "outbox-blank-failure",
      idempotencyKey: "blank-failure",
      payloadDigest: "sha256:" + "6".repeat(64),
      claimToken: "claim-token-blank-failure",
      observation: {
        kind: "DEFINITIVE_FAILURE",
        provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:blank-failure",
        code: "PROVIDER_REJECTED",
        message: "   ",
      },
    });
  } catch (error) {
    blankFailureMessageRejected = error instanceof Error &&
      error.message === "EXECUTION_LEDGER_INVALID_OBSERVATION";
  }
  assert(blankFailureMessageRejected,
    "ledger accepted a definitive failure with a blank message");

  console.log("PostgreSQL execution invocation ledger adapter tests: PASS");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
