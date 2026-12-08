import type { AIRequest, AIResponse } from "./types";

export interface AnthropicAdapterOptions {
  apiKey?: string;
  defaultModel?: string;
  baseUrl?: string;
  fetcher?: typeof fetch;
}

export class AnthropicAdapter {
  constructor(private readonly options: AnthropicAdapterOptions = {}) {}

  private apiKey(): string | undefined {
    return this.options.apiKey?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || undefined;
  }

  private model(request: AIRequest): string {
    return request.model?.trim() || this.options.defaultModel?.trim() || process.env.ANTHROPIC_MODEL?.trim() || "claude-3-7-sonnet-latest";
  }

  isConfigured(): boolean { return Boolean(this.apiKey()); }

  async complete(request: AIRequest, requestId: string): Promise<AIResponse> {
    const provider = "ANTHROPIC" as const;
    const model = this.model(request);
    const apiKey = this.apiKey();
    if (!apiKey) return { success: false, provider, model, requestId, status: "NOT_YET_CONNECTED", errorCode: "ANTHROPIC_API_KEY_MISSING", errorMessage: "ANTHROPIC_API_KEY is not configured." };

    const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const messages = request.messages.filter((message) => message.role !== "system").map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: message.content }));
    try {
      const response = await (this.options.fetcher ?? fetch)(`${(this.options.baseUrl ?? "https://api.anthropic.com").replace(/\\/$/, "")}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: request.maxTokens ?? 2000, temperature: request.temperature, system: system || undefined, messages }),
        signal: AbortSignal.timeout(30_000),
      });
      const payload = await response.json() as { content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string } };
      if (!response.ok) throw new Error(payload.error?.message || `ANTHROPIC request failed with HTTP ${response.status}.`);
      return {
        success: true, provider, model, requestId, status: "COMPLETED",
        content: (payload.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join(""),
        usage: { inputTokens: payload.usage?.input_tokens, outputTokens: payload.usage?.output_tokens, totalTokens: payload.usage ? (payload.usage.input_tokens ?? 0) + (payload.usage.output_tokens ?? 0) : undefined },
      };
    } catch (error) {
      return { success: false, provider, model, requestId, status: "FAILED", errorCode: "ANTHROPIC_REQUEST_FAILED", errorMessage: error instanceof Error ? error.message : String(error) };
    }
  }
}
