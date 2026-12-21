import type { AIRequest, AIResponse, AIProvider } from "./types";
import { AIProviderRegistry, type AIProviderRegistryOptions } from "./provider-registry";
import { GeminiAdapter, type GeminiAdapterOptions } from "./gemini-adapter";
import { CompatibleChatAdapter } from "./compatible-chat-adapter";
import { AnthropicAdapter } from "./anthropic-adapter";

function createRequestId(): string {
  return `ai_${crypto.randomUUID()}`;
}

export interface AIGatewayOptions {
  providerRegistry?: AIProviderRegistry;
  gemini?: GeminiAdapterOptions;
  groq?: { apiKey?: string; defaultModel?: string; baseUrl?: string; fetcher?: typeof fetch };
  openai?: { apiKey?: string; defaultModel?: string; baseUrl?: string; fetcher?: typeof fetch };
  anthropic?: { apiKey?: string; defaultModel?: string; baseUrl?: string; fetcher?: typeof fetch };
}

const SUPPORTED_PROVIDERS: readonly AIProvider[] = ["GEMINI", "GROQ", "OPENAI", "ANTHROPIC"];

export class AIGateway {
  private readonly registry: AIProviderRegistry;
  private readonly gemini: GeminiAdapter;
  private readonly groq: CompatibleChatAdapter;
  private readonly openai: CompatibleChatAdapter;
  private readonly anthropic: AnthropicAdapter;

  constructor(registryOrOptions: AIProviderRegistry | AIGatewayOptions = {}, legacyOptions?: AIProviderRegistryOptions) {
    const options: AIGatewayOptions = registryOrOptions instanceof AIProviderRegistry
      ? {
          providerRegistry: registryOrOptions,
          gemini: { apiKey: legacyOptions?.geminiApiKey, defaultModel: legacyOptions?.geminiModel },
        }
      : registryOrOptions;

    this.registry = options.providerRegistry ?? new AIProviderRegistry({
      geminiApiKey: options.gemini?.apiKey,
      geminiModel: options.gemini?.defaultModel,
      groqApiKey: options.groq?.apiKey,
      groqModel: options.groq?.defaultModel,
      openaiApiKey: options.openai?.apiKey,
      openaiModel: options.openai?.defaultModel,
      anthropicApiKey: options.anthropic?.apiKey,
      anthropicModel: options.anthropic?.defaultModel,
    });
    this.gemini = new GeminiAdapter(options.gemini);
    this.groq = new CompatibleChatAdapter({ provider: "GROQ", ...options.groq });
    this.openai = new CompatibleChatAdapter({ provider: "OPENAI", ...options.openai });
    this.anthropic = new AnthropicAdapter(options.anthropic);
  }

  isConfigured(provider?: AIProvider): boolean {
    return provider
      ? this.registry.isConnected(provider)
      : this.registry.list().some((item) => item.provider !== "LOCAL" && item.status === "CONNECTED");
  }

  defaultProvider(): AIProvider | undefined {
    const primary = process.env.PRIMARY_AI_PROVIDER?.trim().toUpperCase();
    if (primary && SUPPORTED_PROVIDERS.includes(primary as AIProvider) && this.registry.isConnected(primary as AIProvider)) {
      return primary as AIProvider;
    }
    return SUPPORTED_PROVIDERS.find((provider) => this.registry.isConnected(provider));
  }

  async complete(request: AIRequest): Promise<AIResponse> {
    const provider: AIProvider = request.provider ?? this.defaultProvider() ?? "GEMINI";
    const requestId = createRequestId();
    const providerInfo = this.registry.get(provider);

    if (providerInfo.status !== "CONNECTED") {
      return {
        success: false,
        provider,
        model: request.model ?? providerInfo.defaultModel,
        requestId,
        status: "NOT_YET_CONNECTED",
        errorCode: "AI_PROVIDER_NOT_CONNECTED",
        errorMessage: `AI provider ${provider} is not connected.`,
      };
    }

    switch (provider) {
      case "GEMINI": return this.gemini.complete(request, requestId);
      case "GROQ": return this.groq.complete(request, requestId);
      case "OPENAI": return this.openai.complete(request, requestId);
      case "ANTHROPIC": return this.anthropic.complete(request, requestId);
      case "LOCAL":
        return {
          success: false, provider, model: request.model ?? providerInfo.defaultModel,
          requestId, status: "NOT_YET_CONNECTED", errorCode: "LOCAL_PROVIDER_NOT_CONNECTED",
          errorMessage: "The local model runtime is not configured.",
        };
    }
  }
}
