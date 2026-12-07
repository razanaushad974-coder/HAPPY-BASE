import type {
  AdapterStatus,
  ExecutionAdapter,
  ExecutionCapability,
  ExecutionRequest,
  ExecutionResult,
} from "./types";

/**
 * A contract placeholder is never an executable adapter.
 *
 * "AVAILABLE" is intentionally downgraded: this class has no side-effect
 * implementation and must not manufacture a COMPLETED result. Replace it
 * with a concrete adapter before enabling a capability.
 */
export class ContractExecutionAdapter
  implements ExecutionAdapter
{
  constructor(
    public readonly capability: ExecutionCapability,
    private readonly adapterStatus: AdapterStatus =
      "NOT_YET_CONNECTED",
  ) {}

  status(): AdapterStatus {
    return this.adapterStatus === "AVAILABLE"
      ? "NOT_YET_CONNECTED"
      : this.adapterStatus;
  }

  canExecute(
    _request: ExecutionRequest,
  ): boolean {
    return false;
  }

  async execute(
    request: ExecutionRequest,
  ): Promise<ExecutionResult> {
    const startedAt = new Date().toISOString();

    if (request.requiresApproval && !request.approved) {
      return {
        id: crypto.randomUUID(),
        requestId: request.id,
        capability: request.capability,
        status: "WAITING_APPROVAL",
        error: "Execution requires explicit approval.",
        evidenceIds: [],
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }

    return {
      id: crypto.randomUUID(),
      requestId: request.id,
      capability: request.capability,
      status: "NOT_YET_CONNECTED",
      error: `${request.capability} has no concrete execution implementation.`,
      evidenceIds: [],
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }
}
