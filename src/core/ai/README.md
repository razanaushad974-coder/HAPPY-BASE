# HAPPY unified AI gateway

All product-level AI calls should pass through `AIGateway`. Provider adapters must not be imported by UI components or called directly from client-side code.

## Provider adapters

- `GeminiAdapter`: Google GenAI SDK.
- `CompatibleChatAdapter`: Groq and OpenAI chat-completions-compatible APIs.
- `AnthropicAdapter`: Anthropic Messages API.

All adapters accept injected `fetcher` functions for deterministic contract tests. API keys are resolved from constructor options or server-side environment variables. Do not log or return credential values.

## Request and response contract

Use the shared `AIRequest` and `AIResponse` types. Keep provider selection explicit when a workflow requires a specific model/provider. When no provider is selected, `PRIMARY_AI_PROVIDER` (one of `GEMINI`, `GROQ`, `OPENAI`, `ANTHROPIC`) takes precedence if that provider has a configured credential. If it is unset, invalid, or points to an unconfigured provider, the gateway falls back to the existing deterministic configured-provider order: Gemini, Groq, OpenAI, then Anthropic. This setting is server-side only; it never overrides an explicit provider on an individual request.

System messages are preserved as system instructions for Anthropic and Gemini. For chat-completions-compatible providers they are sent as system messages.

## Configuration and status semantics

The registry detects whether a non-empty credential is configured. `CONNECTED` currently means configured, not verified reachable or healthy. Never show it as a live health check. A real health check must make a controlled request with bounded timeout, safe telemetry and explicit approval for billable/live provider access.

Missing credentials return `NOT_YET_CONNECTED`; provider request errors return `FAILED`. Do not synthesize successful responses.

## Tests

Run `npx --yes tsx@4.23.15 src/core/ai/multi-provider-adapters.test.ts` or the full `npm run test:security` suite. The adapter tests use mock fetch and do not contact provider services.
