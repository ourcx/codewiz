# 运行示例

```typescript
/* ============================================================
 * 下面是可直接运行的示例（pnpm demo）
 * ============================================================ */

import { LLMClient } from "./client/LLMClient.js";
import { ModelRegistry } from "./client/ModelRegistry.js";
import {
  ModelProviderType,
  type ProviderConfig,
} from "./config/providerConfig.js";
import type { ModelConfig } from "./config/modelConfig.js";
import { defineTool } from "./basics/tool.js";

/**
 * 集中式配置：
 *  - OpenAI / Azure / OpenRouter 天然兼容，直接用 openai_chat_completions。
 *  - Doubao(Ark) / Ollama 若走 OpenAI 兼容端点，同样用 openai_chat_completions，无需新写 Provider。
 *  - Anthropic / Gemini 属非兼容协议，这里先登记配置；放开对应 Provider 后即可使用。
 */
function buildRegistry(): ModelRegistry {
  const providers: ProviderConfig[] = [
    {
      id: "openai-main",
      type: ModelProviderType.OPENAI,
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY,
      wireApi: "openai_chat_completions",
    },
    {
      id: "doubao-ark",
      type: ModelProviderType.DOUBAO,
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: process.env.ARK_API_KEY,
      wireApi: "openai_chat_completions", // 复用 OpenAI 兼容协议
    },
    {
      id: "ollama-local",
      type: ModelProviderType.OLLAMA,
      baseUrl: "http://localhost:11434/v1", // Ollama 的 OpenAI 兼容模式
      wireApi: "openai_chat_completions",
    },
    // 非兼容协议：放开 ProviderFactory 里对应 case 后可用
    {
      id: "anthropic-main",
      type: ModelProviderType.ANTHROPIC,
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: process.env.ANTHROPIC_API_KEY,
      defaultHeaders: { "anthropic-version": "2023-06-01" },
      wireApi: "anthropic_messages",
    },
  ];

  const models: ModelConfig[] = [
    {
      model: "gpt-4o",
      providerId: "openai-main",
      capabilities: { streaming: true, toolCalling: true, vision: true },
      fallbackModels: ["doubao-code"], // 主模型不可用时降级
    },
    {
      model: "doubao-code",
      providerId: "doubao-ark",
      actualModelName: "doubao-seed-code-preview", // 真实模型名与逻辑名解耦
      capabilities: { streaming: true, toolCalling: true },
    },
    {
      model: "llama3.1",
      providerId: "ollama-local",
      capabilities: { streaming: true, toolCalling: false },
    },
    {
      model: "claude-3-5-sonnet",
      providerId: "anthropic-main",
      capabilities: { streaming: true, toolCalling: true, vision: true },
    },
  ];

  return new ModelRegistry(providers, models);
}

async function demo(): Promise<void> {
  const registry = buildRegistry();
  const client = new LLMClient(registry, {
    retry: { maxAttempts: 3 },
    enableFallback: true,
  });

  const messages = LLMClient.buildMessages(
    "你是一个简洁的编程助手。",
    "用一句话解释什么是适配器模式。",
  );

  // 定义一个工具（演示统一 tool schema）
  const weatherTool = defineTool("get_weather", "查询某城市天气", {
    type: "object",
    properties: {
      city: { type: "string", description: "城市名" },
    },
    required: ["city"],
  });

  console.log("=== 流式输出（业务层完全不感知底层是哪家模型）===");
  try {
    for await (const event of client.streamChat({
      model: "gpt-4o",
      messages,
      tools: [weatherTool],
      temperature: 0.3,
    })) {
      switch (event.type) {
        case "text_delta":
          process.stdout.write(event.delta);
          break;
        case "tool_call_done":
          console.log(
            "\n[工具调用]",
            event.toolCall.name,
            event.toolCall.arguments,
          );
          break;
        case "usage":
          console.log("\n[用量]", event.usage);
          break;
        case "done":
          console.log("\n[结束]", event.response.finishReason);
          break;
        case "error":
          console.error("\n[错误]", event.error.code, event.error.message);
          break;
      }
    }
  } catch (err) {
    console.error("调用失败：", err);
  }
}

export { buildRegistry, demo };
```
