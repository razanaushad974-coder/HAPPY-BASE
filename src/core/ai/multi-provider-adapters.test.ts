import assert from "node:assert/strict";
import { CompatibleChatAdapter } from "./compatible-chat-adapter";
import { AnthropicAdapter } from "./anthropic-adapter";
import { AIProviderRegistry } from "./provider-registry";
import { AIGateway } from "./gateway";

async function run(): Promise<void> {
  const groq = new CompatibleChatAdapter({
    provider: "GROQ",
    apiKey: "test-groq-key",
    fetcher: async (input, init) => {
      assert.equal(String(input), "https://api.groq.com/openai/v1/chat/completions");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-groq-key");
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      assert.deepEqual(body.messages.map((message) => message.role), ["system", "user"]);
      return new Response(JSON.stringify({
        choices: [{ message: { content: "Groq response" } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const groqResult = await groq.complete({
    provider: "GROQ",
    mode: "UNDERSTAND",
    messages: [{ role: "system", content: "System" }, { role: "user", content: "Hello" }],
  }, "test-groq");
  assert.equal(groqResult.success, true);
  assert.equal(groqResult.content, "Groq response");
  assert.equal(groqResult.usage?.totalTokens, 18);

  const anthropic = new AnthropicAdapter({
    apiKey: "test-anthropic-key",
    fetcher: async (input, init) => {
      assert.equal(String(input), "https://api.anthropic.com/v1/messages");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-api-key"), "test-anthropic-key");
      assert.equal(headers.get("anthropic-version"), "2023-06-01");
      const body = JSON.parse(String(init?.body)) as { system: string; messages: Array<{ role: string }> };
      assert.equal(body.system, "Be concise");
      assert.deepEqual(body.messages.map((message) => message.role), ["user"]);
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "Claude response" }],
        usage: { input_tokens: 13, output_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const anthropicResult = await anthropic.complete({
    provider: "ANTHROPIC",
    mode: "REASON",
    messages: [{ role: "system", content: "Be concise" }, { role: "user", content: "Hello" }],
  }, "test-anthropic");
  assert.equal(anthropicResult.success, true);
  assert.equal(anthropicResult.content, "Claude response");
  assert.equal(anthropicResult.usage?.totalTokens, 18);

  const gateway = new AIGateway({
    groq: {
      apiKey: "gateway-groq-key",
      fetcher: async () => new Response(JSON.stringify({ choices: [{ message: { content: "Gateway routed" } }] }), { status: 200, headers: { "content-type": "application/json" } }),
    },
  });
  assert.equal(gateway.defaultProvider(), "GROQ");
  const gatewayResult = await gateway.complete({
    mode: "UNDERSTAND",
    messages: [{ role: "user", content: "Route me" }],
  });
  assert.equal(gatewayResult.success, true);
  assert.equal(gatewayResult.provider, "GROQ");
  assert.equal(gatewayResult.content, "Gateway routed");

  const providerEnvironmentKeys = ["PRIMARY_AI_PROVIDER", "GEMINI_API_KEY", "GROQ_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;
  const previousProviderEnvironment = new Map(providerEnvironmentKeys.map((key) => [key, process.env[key]]));
  for (const key of providerEnvironmentKeys) delete process.env[key];
  process.env.PRIMARY_AI_PROVIDER = "ANTHROPIC";
  try {
    const preferredGateway = new AIGateway({
      groq: { apiKey: "preferred-test-groq", fetcher: async () => new Response(JSON.stringify({ choices: [{ message: { content: "Groq fallback" } }] }), { status: 200, headers: { "content-type": "application/json" } }) },
      anthropic: { apiKey: "preferred-test-anthropic", fetcher: async () => new Response(JSON.stringify({ content: [{ type: "text", text: "Primary provider selected" }] }), { status: 200, headers: { "content-type": "application/json" } }) },
    });
    assert.equal(preferredGateway.defaultProvider(), "ANTHROPIC");
    const preferredResult = await preferredGateway.complete({
      mode: "UNDERSTAND",
      messages: [{ role: "user", content: "Use primary" }],
    });
    assert.equal(preferredResult.provider, "ANTHROPIC");
    assert.equal(preferredResult.content, "Primary provider selected");

    process.env.PRIMARY_AI_PROVIDER = "OPENAI";
    assert.equal(preferredGateway.defaultProvider(), "GROQ");
  } finally {
    for (const key of providerEnvironmentKeys) {
      const previous = previousProviderEnvironment.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }

  const registry = new AIProviderRegistry({
    groqApiKey: "groq",
    openaiApiKey: "openai",
    anthropicApiKey: "anthropic",
  });
  assert.equal(registry.get("GROQ").status, "CONNECTED");
  assert.equal(registry.get("OPENAI").status, "CONNECTED");
  assert.equal(registry.get("ANTHROPIC").status, "CONNECTED");
  assert.equal(registry.get("LOCAL").status, "NOT_YET_CONNECTED");

  const missing = new CompatibleChatAdapter({ provider: "OPENAI", apiKey: " " });
  const missingResult = await missing.complete({ provider: "OPENAI", mode: "UNDERSTAND", messages: [{ role: "user", content: "Hello" }] }, "test-missing");
  assert.equal(missingResult.status, "NOT_YET_CONNECTED");

  console.log("Multi-provider AI adapter contracts: PASS");
}

void run();
