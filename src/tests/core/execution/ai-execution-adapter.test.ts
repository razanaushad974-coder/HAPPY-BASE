import { AIExecutionAdapter } from "../../../core/execution/ai-execution-adapter";
import type { AIGateway } from "../../../core/ai/gateway";
import type { ExecutionRequest } from "../../../core/execution/types";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function request(overrides: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return {
    id: "exec-test-001",
    taskId: "task-test-001",
    missionId: "mission-test-001",
    capability: "AI",
    action: "UNDERSTAND",
    input: { command: "Explain the HAPPY execution pipeline." },
    requiresApproval: false,
    approved: false,
    risk: "LOW",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

async function main(): Promise<void> {
  let capturedProvider: unknown = "not-called";
  const fakeGateway = {
    isConfigured: () => true,
    complete: async (input: { provider?: string }) => {
      capturedProvider = input.provider;
      return {
        success: true,
        provider: "GROQ" as const,
        model: "llama-test",
        content: "AI EXECUTION OK",
        requestId: "ai_test_001",
        status: "COMPLETED" as const,
        usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      };
    },
  } as unknown as AIGateway;

  const adapter = new AIExecutionAdapter(fakeGateway);
  assert(adapter.status() === "AVAILABLE", "AI adapter should be AVAILABLE when a provider is configured.");
  assert(adapter.canExecute(request({ action: "UNDERSTAND" })), "UNDERSTAND should route to AI capability.");
  assert(adapter.canExecute(request({ action: "RESEARCH" })), "RESEARCH should route to AI capability.");

  const approvalResult = await adapter.execute(request({ requiresApproval: true, approved: false }));
  assert(approvalResult.status === "WAITING_APPROVAL", "Approval gate failed.");

  const result = await adapter.execute(request({
    input: { command: "Do this", provider: "OPENAI" },
  }));
  assert(result.status === "COMPLETED", "AI execution did not complete.");
  assert(typeof result.output === "object" && result.output !== null, "AI execution output missing.");
  assert(capturedProvider === undefined, "Tenant-controlled task input must not override the configured primary AI provider.");

  console.log("AI execution adapter provider-boundary test: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
