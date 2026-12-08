import type { AIProvider, AIRequest, AIResponse } from "./types";

export interface CompatibleChatAdapterOptions {
  provider: "GROQ" | "OPENAI";
  apiKey?: string;
  defaultModel?: string;
  baseUrl?: string;
  fetcher?: typeof fetch;
}

export class CompatibleChatAdapter {
  constructor(private readonly options: CompatibleChatAdapterOptions) {}

  private apiKey(): string | undefined {
    const envName = this.options.provider === "GROQ" ? "GROQ_API_KEY" : "OPENAI_API_KEY";
    return this.options.apiKey?.trim() || process.env[envName]?.trim() || undefined;
  }

  private model(request: AIRequest): string {
    const envName = this.options.provider === "GROQ" ? "GROQ_MODEL" : "OPENAI_MODEL";
    const fallback = this.options.provider === "GROQ" ? "llama-3.3-70b-versatile" : "gpt-4.1-mini";
    return request.model?.trim() || this.options.defaultModel?.trim() || process.env[envName]?.trim() || fallback;
  }

  isConfigured(): boolean { return Boolean(this.apiKey()); }

  async complete(request: AIRequest, requestId: string): Promise<AIResponse> {
    const provider: AIProvider = this.options.provider;
    const model = this.model(request);
    const apiKey = this.apiKey();
    if (!apiKey) return { success: false, provider, model, requestId, status: "NOT_YET_CONNECTED", errorCode: `${provider}_API_KEY_MISSING`, errorMessage: `${provider}_API_KEY is not configured.` };

    try {
      const response = await (this.options.fetcher ?? fetch)(
        `${(this.options.baseUrl ?? (provider === "GROQ" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1")).replace(/\\/$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            messages: request.messages.map(({ role, content }) => ({ role, content })),
            temperature: request.temperature,
            max_tokens: request.maxTokens,
          }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      const payload = await response.json() as {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        error?: { message?: string };
      };
      if (!response.ok) throw new Error(payload.error?.message || `${provider} request failed with HTTP ${response.status}.`);
      const raw = payload.choices?.[0]?.message?.content;
      const content = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((part) => part.text ?? "").join("") : "";
      return {
        success: true, provider, model, requestId, status: "COMPLETED", content,
        usage: { inputTokens: payload.usage?.prompt_tokens, outputTokens: payload.usage?.completion_tokens, totalTokens: payload.usage?.total_tokens },
      };
    } catch (error) {
      return { success: false, provider, model, requestId, status: "FAILED", errorCode: `${provider}_REQUEST_FAILED`, errorMessage: error instanceof Error ? error.message : String(error) };
    }
  }
}
