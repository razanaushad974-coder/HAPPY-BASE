import type {
  AIProvider,
  AIProviderInfo,
} from "./types";

export interface AIProviderRegistryOptions {
  geminiApiKey?: string;
  geminiModel?: string;
  groqApiKey?: string;
  groqModel?: string;
  openaiApiKey?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
}

function value(injected: string | undefined, environment: string | undefined): string | undefined {
  return injected?.trim() || environment?.trim() || undefined;
}

export class AIProviderRegistry {
  constructor(private readonly options: AIProviderRegistryOptions = {}) {}

  list(): AIProviderInfo[] {
    return ["GEMINI", "GROQ", "OPENAI", "ANTHROPIC", "LOCAL"].map((provider) => this.get(provider as AIProvider));
  }

  get(provider: AIProvider): AIProviderInfo {
    switch (provider) {
      case "GEMINI":
        return {
          provider,
          status: value(this.options.geminiApiKey, process.env.GEMINI_API_KEY) ? "CONNECTED" : "NOT_YET_CONNECTED",
          defaultModel: value(this.options.geminiModel, process.env.GEMINI_MODEL) ?? "gemini-2.5-flash",
        };
      case "GROQ":
        return {
          provider,
          status: value(this.options.groqApiKey, process.env.GROQ_API_KEY) ? "CONNECTED" : "NOT_YET_CONNECTED",
          defaultModel: value(this.options.groqModel, process.env.GROQ_MODEL) ?? "llama-3.3-70b-versatile",
        };
      case "OPENAI":
        return {
          provider,
          status: value(this.options.openaiApiKey, process.env.OPENAI_API_KEY) ? "CONNECTED" : "NOT_YET_CONNECTED",
          defaultModel: value(this.options.openaiModel, process.env.OPENAI_MODEL) ?? "gpt-4.1-mini",
        };
      case "ANTHROPIC":
        return {
          provider,
          status: value(this.options.anthropicApiKey, process.env.ANTHROPIC_API_KEY) ? "CONNECTED" : "NOT_YET_CONNECTED",
          defaultModel: value(this.options.anthropicModel, process.env.ANTHROPIC_MODEL) ?? "claude-3-7-sonnet-latest",
        };
      case "LOCAL":
        return { provider, status: "NOT_YET_CONNECTED" };
    }
  }

  isConnected(provider: AIProvider): boolean {
    return this.get(provider).status === "CONNECTED";
  }
}
