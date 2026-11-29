# codeWiz 架构说明：LLM 通信链路、Tool/Agent 能力与扩展设计分析

> 分析对象：`codewiz` 仓库（VS Code 扩展，版本 0.0.1）
> 分析范围：`src/extension.ts`、`src/chat/**`、`src/agent/**`、`src/integrations/**`、`src/shared/**`、`src/webview/**`
> 文档生成日期：2026-07-26

---

## 0. 项目总览

codeWiz 是一个以 **VS Code 侧边栏 Webview** 形式提供服务的 AI Coding 插件。整个系统由四层组成，各层职责边界清晰，且已经在代码里用注释显式约定：

```
┌─────────────────────────────────────────────────────────────┐
│  Webview 层（React，浏览器沙箱）                              │
│  src/webview/**  只消费状态、只表达意图                        │
└──────────────────────────┬──────────────────────────────────┘
                postMessage 双向消息（src/shared/webview.ts 定义协议）
┌──────────────────────────┴──────────────────────────────────┐
│  Extension Host 层（状态中枢）                                │
│  src/extension.ts  CodeWizSidebarProvider                    │
│  持有：聊天记录 / 工具执行状态 / 审批 resolver / 配置存储       │
└──────────────────────────┬──────────────────────────────────┘
                 runAgent(client, registry, options)
┌──────────────────────────┴──────────────────────────────────┐
│  Agent 层（工具编排循环）                                     │
│  src/agent/**  loop.ts + registry.ts + tool.ts + terminal/   │
└──────────────────────────┬──────────────────────────────────┘
                 client.streamChat(LLMChatRequest)
┌──────────────────────────┴──────────────────────────────────┐
│  Chat 层（统一 LLM 适配层）                                   │
│  src/chat/**  LLMClient → Router → Provider → 各家官方 SDK    │
│  OpenAI 兼容 / Anthropic Messages / Gemini GenerateContent    │
└─────────────────────────────────────────────────────────────┘
```

打包由 `esbuild.js` 完成，产出两个独立 bundle：`dist/extension.js`（Node/CJS，extension host 运行）和 `dist/webview/main.js`（浏览器/IIFE，webview 运行）。`node-pty` 因含原生模块被声明为 external，运行时通过 `createRequire` 动态加载。

---

## 1. LLM 与 Chat 的通信机制（src/chat）

### 1.1 分层设计

`src/chat` 是一个**厂商无关的统一 LLM 适配层**，核心思想是：上层业务只依赖一组归一化的数据结构，所有厂商差异被压到 Provider 内部消化。

| 模块          | 文件                                                                | 职责                                                                         |
| ------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 统一数据结构  | `basics/message.ts` `request.ts` `response.ts` `tool.ts` `error.ts` | 定义 `LLMMessage`、`LLMChatRequest`、`LLMStreamEvent`、`LLMTool`、`LLMError` |
| 门面          | `client/LLMClient.ts`                                               | 业务唯一入口：`chat()`（非流式，带重试+降级）与 `streamChat()`（流式）       |
| 注册表        | `client/ModelRegistry.ts`                                           | 集中管理 `ProviderConfig` 和 `ModelConfig` 映射                              |
| 路由          | `client/ModelRouter.ts`                                             | 逻辑模型名 → 具体模型配置 + provider 配置；`resolveChain()` 解析降级链       |
| 工厂          | `client/ProviderFactory.ts`                                         | 按 `wireApi` 实例化 Provider（provider 类型和 wire 协议是两个维度）          |
| Provider 实现 | `providers/*`                                                       | OpenAICompatible / Anthropic / Google 三个实现，内部使用各家官方 SDK         |
| 重试          | `utils/retry.ts`                                                    | 指数退避 + 抖动，仅对 `LLMError.retryable` 的错误重试                        |

关键抽象：**逻辑模型名与真实模型名解耦**。`ModelConfig.model` 可以是别名（如 `coding-fast`），`actualModelName` 才是发给厂商的真实名，且支持 `fallbackModels` 声明降级链。**wireApi 与厂商类型解耦**：Doubao（火山 Ark）、Ollama、Azure、OpenRouter 都复用 `openai_chat_completions` 协议，接入新的 OpenAI 兼容厂商只需新增一份 `ProviderConfig`，零代码改动。

### 1.2 请求下行链路（业务 → 模型）

```
LLMChatRequest { model, messages, tools, toolChoice, temperature, signal, ... }
  → LLMClient.streamChat()
    → ModelRouter.resolve(model)         // 逻辑名 → { modelConfig, providerConfig }
    → providerCache 命中或 ProviderFactory.create()
    → provider.streamChat(request, modelConfig)
      → buildParams()：把统一结构翻译成厂商 SDK 入参
```

各家的翻译差异全部封在 Provider 内部：

- **OpenAICompatibleProvider**：`role:'tool'` → `{role:'tool', tool_call_id}`；assistant 的 `toolCalls` → `tool_calls[]`；多模态 user 消息转 `content parts`（全文本时退化为字符串以兼容更多后端）；工具定义转 `tools[].function.parameters`。
- **AnthropicProvider**：system 消息被抽出拼成顶层 `system` 字段；`role:'tool'` 转成 user 消息里的 `tool_result` block；assistant 的工具调用转 `tool_use` block；`toolChoice:'required'` 映射为 `{type:'any'}`。
- **GoogleProvider**：assistant 映射为 `model` role，system 走 `systemInstruction`，工具调用/结果转 `functionCall` / `functionResponse` parts。

### 1.3 响应上行链路（模型 → 业务）：归一化流式事件

这是整套通信的核心协议。所有 Provider 把各家 SSE/chunk 流统一翻译成同一组事件（`basics/response.ts`）：

```ts
type LLMStreamEvent =
	| { type: 'text_delta'; delta: string } // 文本增量，直接透传 UI
	| { type: 'tool_call_delta'; toolCall: PartialToolCall } // 参数尚未拼完的半截调用
	| { type: 'tool_call_done'; toolCall: LLMToolCall } // 参数完整，可以执行
	| { type: 'usage'; usage: LLMUsage }
	| { type: 'done'; response: LLMResponse } // 聚合后的完整响应
	| { type: 'error'; error: LLMError };
```

上层只需 `for await` 消费，完全不感知底层是 OpenAI 的 `choices[].delta.tool_calls`、Anthropic 的 `content_block_delta`（`text_delta` / `input_json_delta`），还是 Gemini 的 chunk。两个实现细节值得注意：

1. **流式工具参数的累积**：OpenAI 流式里 `arguments` 分多个 chunk 按 index 送达，`ToolCallAccumulator` 负责按 index 拼接 name/arguments，流结束时统一 `JSON.parse`；Anthropic 侧用 `toolByIndex` Map 累积 `input_json_delta`。`tool_call_done` 只在流结束时发出——这保证了 agent 层拿到的一定是完整参数。
2. **错误归一化**：`normalizeSdkError()` 把 SDK 异常统一转成 `LLMError`，带归一化错误码（`AUTH_ERROR` / `RATE_LIMIT` / `CONTEXT_LENGTH_EXCEEDED` / `ABORTED` ...）和 `retryable` 标记。上层分支只看错误码，不看厂商原始错误。Provider 构造 SDK 时统一 `maxRetries: 0`，把重试权收回给上层 `withRetry`。

### 1.4 重试与降级策略

- **非流式 `chat()`**：`enableFallback` 开启时按 `resolveChain()` 依次尝试主模型和降级模型；每个模型内部再套 `withRetry`（指数退避+抖动）。不可重试的参数类错误（非 `PROVIDER_ERROR`）直接抛出，不浪费降级机会。
- **流式 `streamChat()`**：代码注释里明确了取舍——"流式天然难以在中途重试，一旦开始产出就不再切换模型"。当前实现流式**完全没有**重试/降级（连"建立连接前降级一次"也未实现，注释描述超前于实现，见 §3）。
- **取消**：`AbortSignal` 从 webview 的停止按钮 → extension 的 `AbortController` → `LLMChatRequest.signal` → SDK fetch，全链路贯通。

### 1.5 配置如何变成 Client（integrations/llm）

`integrations/llm/settings.ts` 是设置系统的单一事实源：内置 5 家 provider 预设（Anthropic / OpenAI / Google / Doubao / Ollama），每家带默认协议、默认 baseUrl、模型列表和能力声明。`normalizeLLMSettings()` 负责补默认值、修正非法组合（如切 provider 后残留旧 model）；`buildProviderConfig()` / `buildModelConfig()` 把用户设置翻译成 `src/chat` 的配置对象；`createLLMClient()` 一步组装出可用的 `LLMClient`。存储上普通配置进 `globalState`，apiKey 单独进 VS Code `secrets`。

---

## 2. Tool 与 Agent 能力的代码交互

### 2.1 工具的双面形态（src/agent/tool.ts）

`AgentTool` 继承 `LLMTool`，是"内部完整形态"：

```ts
interface AgentTool extends LLMTool {
	category: 'builtin' | 'skill' | 'rag' | 'terminal' | 'mcp';
	sideEffect: 'none' | 'read' | 'write' | 'destructive';
	approval?: 'never' | 'once' | 'always';
	streaming?: boolean;
	handler: (args, ctx) => Promise<R> | AsyncIterable<R>; // 支持流式工具
}
```

发给 LLM 前由 `toLlmTool()` 剥离成只含 `name / description / inputSchema` 的最小 schema——**模型只能看到接口，handler、审批策略等执行元数据只在扩展侧存在**。`ToolCtx` 是 handler 与外界交互的唯一通道（`signal` 取消、`stream` 增量输出、`userId/metadata` 审计透传），handler 不直接碰 UI。

### 2.2 ToolRegistry（src/agent/registry.ts）

- `register()` / `resolve()`：管理内部真实工具，重名默认抛错（可 `override`）。
- `toolsFor(filter?)`：导出给 LLM 的精简 schema 列表，agent loop **每轮 step 重新取一次**，动态 provider 刷新后可自然生效。
- `addProvider()` / `reloadFromProviders()`：`ToolProvider` 接口（一个 `list()` 方法）是为 terminal/rag/mcp/skill 等"工具来源"预留的挂载点——这是最重要的扩展口之一（当前尚无调用方）。

当前实际注册的工具只有两个（`extension.ts` 构造函数里）：`builtin_echo`（验证链路用，故意设 `approval:'always'` 以随时验证审批 UI）和 `terminal_execute`。

### 2.3 Agent Loop（src/agent/loop.ts）——整条链路的心脏

`runAgent(client, registry, options)` 是 `src/chat` 之上的一层循环，一个 step = "一次 LLM 调用 + 可能的一批工具执行"。未传 `maxSteps` 的兼容默认值是 8；显式传 `maxSteps: null` 表示无步数上限，主对话和主 AI 子代理均使用该模式：

```
for step in 0..maxSteps:
  ① tools = registry.toolsFor()                      // 每轮刷新
  ② for await event of client.streamChat({messages, tools}):
       text_delta      → 累积 assistantText，onTextDelta 透传 UI
       tool_call_done  → 收集进 completedToolCalls
       done            → 兜底：有些 provider 只在 done 里给聚合 toolCalls
       error           → throw
  ③ messages.push({role:'assistant', content, toolCalls})   // 保留 toolCalls 供下轮关联
     若无 tool call → 返回（模型给出最终回答，循环收敛）
  ④ 逐个执行 tool call：
       registry.resolve(name)  找不到 → 回填 {error:'tool_not_found'} 让模型自我修正
       parseToolArguments()    容错：非对象包成 {value}，解析失败保留 {raw}
       审批判定：approval==='always' 或（'once' 且未批过）→ onToolCall 先通知 UI
                → await onToolStart() 挂起等待用户点击
                → 拒绝则回填 {error:'user_denied'}，模型可继续推理
       执行：withTimeout(runToolHandler(), 60s)
             AsyncIterable 结果逐 chunk 消费并经 ctx.stream 推给 UI
       失败不打断 agent：回填 {error, retryable} 结构
  ⑤ messages.push({role:'tool', toolCallId, content: truncateForLlm(result, 20k字符)})
     → 进入下一轮 step，模型基于工具结果继续推理
显式数字预算耗尽 → throw 'agent step limit exceeded'
maxSteps:null → 继续运行，直到模型不再调用工具、用户取消、超时或请求失败
```

设计上有几个亮点：

- **失败即数据**：工具找不到、参数解析失败、执行超时、用户拒绝，全部转成结构化结果回填给模型而不是中断会话，把"纠错权"交还给 LLM。
- **上下文保护**：`truncateForLlm` 把超过 20,000 字符的工具结果截断成 `{truncated, originalLength, preview}`，terminal 执行器还有独立的 `maxBytes(2MB)/maxLines(500)` 双保险，防止 stdout 打爆上下文。
- **审批不交给 LLM**：`requiresApproval` 在 agent 层依据工具元数据判定，模型无法自我豁免。

### 2.4 审批链路：Promise 挂起 + UI 回传

这是 agent 与 UI 交互中最精巧的部分（`extension.ts`）。`runAgent` 的 `onToolStart` 回调返回 Promise，扩展侧的 `requestToolApproval()` 把"同步函数调用"转换成"等待 UI 的异步流程"：

```
agent loop ──onToolStart()──→ requestToolApproval()
                                ① pendingToolApprovals 增加一条审批卡片状态
                                ② postState() 推给 webview 渲染"允许/拒绝"按钮
                                ③ return new Promise(resolve =>
                                     toolApprovalResolvers.set(requestId, resolve))
                                        ← agent loop 停在 await 处
webview 用户点击 ──'tool/approval-response'──→ handleToolApprovalResponse()
                                ④ 取出 resolver 并 resolve(approved)
                                        ← agent loop 继续执行或回填 user_denied
```

`stopMessage()` 会先 abort 请求，再把所有挂起的 resolver 以 `false` 解开——否则 runAgent 会永远卡在等待审批，本轮对话无法结束。requestId 复用 tool_call id，保证同一工具被多次调用时状态不串线。

terminal 工具还有**第二层产品级审批**：`commandGuard.checkCommand()` 判定 `needApproval` 的命令（`rm` / `git push` / `npm publish` / 全局安装）会额外弹 VS Code 原生 modal。两层审批职责不同——agent 层是通用工具审批入口，guard 层是终端专属安全兜底。

### 2.5 终端工具安全模型（src/agent/terminal）

`terminal_execute` 的执行链是"纵深防御"式的：

1. **cwd 沙箱**：用 `path.relative` 判定工作目录不得逃出 workspace（避免 `/repo` vs `/repo2` 前缀误判）；受控允许 `cd 子目录 && 命令` 形式，但 cd 目标含 `$ ` \` `; & | > <` 即拒绝解析。
2. **denylist 优先**：`rm -rf /`、fork bomb、`curl|sh`、`sudo`、`git push --force` 等命中直接拒绝，不进审批；支持用户自定义拦截命令（逗号/换行分隔，前缀匹配）。
3. **allowlist 兜底**：默认只放行 pnpm/npm/yarn/git/node/npx/tsc/ls/pwd/cat 十类研发命令，非白名单一律拦截。
4. **人工审批**：见上节。
5. **受限执行**：`terminalExecutor.run()` 优先用 node-pty（保留彩色/tty 体验），`posix_spawnp failed` 时自动回退 `child_process`；带超时 kill、AbortSignal 联动、输出限行限字节、ANSI 剥离。实时输出经 `ctx.stream` → `onToolChunk` → `liveOutput` 流回侧边栏，回填给 LLM 的聚合结果单独限长。

### 2.6 端到端时序（一条消息的完整生命周期）

```
用户在 ComposerPanel 输入 → sendChat() → postMessage {type:'chat/send', message, model}
  → extension.sendMessage()
      · 塞入 user 消息 + 空 assistant 占位（status:'streaming'），postState()
      · createLLMClient(settings) → runAgent(client, toolRegistry, {...回调})
          onTextDelta    → assistant 占位内容追加 delta → postState() 整包刷新
          onToolCall     → upsertToolExecution(pending_approval/running) → postState()
          onToolStart    → requestToolApproval() 挂起等 UI
          onToolChunk    → execution.liveOutput 追加 → postState()（终端实时输出）
          onToolResult   → buildToolResultView() 收敛成 text/json/terminal 视图
      · finally：收尾 status（done/error），isStreaming=false，postState()
  → webview 收到 'webview/state'，整包替换 state
  → HomePage 把 chat.messages 和 tools.executions 按 createdAt 混排成统一时间线渲染
```

---

## 3. 链路可用性分析

### 3.1 已经做对的事（可用性正资产）

- **状态中枢模式**：所有状态（聊天记录、页面路由、工具状态）都在扩展侧，webview 刷新/折叠再展开后可完整恢复；`webview/ready` 信号 + 整包 `postState` 保证首屏一致性；前端另备 `createFallbackState()` 兜底，扩展消息未回前不会白屏。
- **收敛性保证**：maxSteps 上限、工具 60s 超时、结果 20k 字符截断、终端 2MB/500 行限流、stop 按钮统一解开审批 Promise——每个可能"挂住"的点都有出口。
- **错误面收敛**：LLMError 统一错误码 + retryable 语义；工具失败回填而非中断；webview 有 ErrorBoundary，渲染崩溃时展示错误堆栈而非白屏。
- **安全存储**：apiKey 走 VS Code secrets；webview CSP 严格（default-src 'none' + nonce 脚本）；localResourceRoots 限制在 dist。
- **消息队列**：生成中用户继续发消息会进 `MsgQueue` 排队，流式结束后自动出队发送，避免"正在生成，请稍后"的硬拒绝体验。

### 3.2 当前链路的可用性风险与缺口

按严重程度排列：

1. **跨轮次丢失工具上下文（正确性缺口）**。`buildChatRequestMessages()` 每轮从 `chatMessages`（只有 user/assistant 纯文本）重建请求消息，`runAgent` 内部积累的 `assistant.toolCalls` 和 `role:'tool'` 结果消息**不会被写回会话状态**。后果：下一轮提问时模型完全不记得上一轮调用过什么工具、拿到过什么结果，只能看到自己当时的文本总结。`RunAgentResult.messages` 已经返回了完整轨迹，但 extension 侧没有消费它——这是最值得优先修复的一条。

2. **多步 agent 的文本拼接问题**。`onTextDelta` 把所有 step 的文本增量都追加进同一个 assistant 气泡。若模型在 step1 说"我先查一下"、工具执行后 step2 继续输出，两段文本会无分隔地拼在一起，且工具卡片按 `createdAt` 排序可能插在气泡之后而非中间。当前 UI 时间线把消息和工具混排的思路是对的，但"一个 runAgent = 一个气泡"的粒度与多步循环不匹配。

3. **终端默认超时过短**。`shellIntegrationTimeoutSeconds` 默认 4 秒，`pnpm install`、`tsc` 全量编译这类命令几乎必然 `timedOut`。工具虽会规范返回 `{timedOut:true}` 不至于挂死，但可用性上大量合法命令跑不完。建议默认值提到 60s+ 并按命令类型区分。

4. **allowlist 的链式命令绕过面**。`checkCommand` 的白名单正则只锚定命令**开头**（`/^git(\s|$)/`），`git status && <任意命令>` 或 `ls; ...` 可通过白名单，仅靠 denylist 的有限模式兜底。由于外层还有人工审批 + workspace cwd 沙箱，风险可控但不为零。更稳的做法是拒绝含 `&& ; |`（除受控 cd 前缀外）的复合命令，或对每个分段独立过 allowlist。

5. **全量 postState 的性能天花板**。每个 text_delta、每个终端输出 chunk 都触发一次完整 `WebviewState` 序列化 + postMessage + React 整树 reconcile。会话短时无感，长对话 + 长终端输出时消息频率和负载都会明显放大。可引入节流（如 30–50ms 合并一次）或增量消息类型（`chat/delta`）。

6. **流式无重试/降级**。`streamChat` 直接 `router.resolve` 单模型直连，`LLMClient` 注释里"建连前做一次降级尝试"并未实现；`enableFallback` 设置项对主聊天链路（流式）实际不生效。首 token 前的失败（auth、限流、网络）完全暴露给用户。

7. **会话不持久化**。`chatMessages` 只在 provider 实例内存里，VS Code 重启/扩展重载即丢失；配置有持久化而会话没有。`RunAgentResult.messages` 的注释已预留"会话持久化或调试回放"用途，落地点在 extension 侧接 `globalState` 或文件存储。

8. **零散小问题**：`registry.reloadFromProviders()` 无人调用（provider 机制尚未启用）；`agent/mcp`、`integrations/sso`、`integrations/telemetry` 均为空文件；`ollama_chat` wireApi 声明了但 factory 未实现（走 /v1 兼容模式可用）；home/config.ts 里的静态 `modelOptions` 与设置页真实模型列表并存（首页实际用的是 `state.llm.modelOptions`，静态表是死代码）；`webview/error` 横幅无自动消失/关闭交互。

**总体结论**：主链路（输入 → agent loop → 工具审批/执行 → 流式回显）已经完整可用且异常路径覆盖细致，属于"骨架健全、循环收敛"的状态；主要缺口集中在**多轮上下文保真**（#1、#2）和**默认参数/性能调优**（#3、#5），而不是架构问题。

---

## 4. 扩展口（Extension Points）盘点

代码里的扩展点分两类：**已预留接口的**（接上即用）和**注释/目录占位的**（需要新建实现）。

### 4.1 工具生态扩展（最核心）

| 扩展口       | 位置                                                                                                                                 | 接入方式                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增内置工具 | `defineAgentTool()` + `toolRegistry.register()`                                                                                      | 一个对象即一个工具：声明 inputSchema/category/sideEffect/approval + handler。terminal 工具就是范本，含流式输出（AsyncIterable/ctx.stream）与二级审批的完整示例       |
| 动态工具来源 | `ToolProvider` 接口 + `registry.addProvider()` / `reloadFromProviders()`                                                             | **为 MCP 设计的挂载点**：实现一个 `list(): AgentTool[]`，MCP 连接变化后 reload，loop 每轮 `toolsFor()` 自动拿到新工具。`src/agent/mcp/index.ts` 目录已占位（空文件） |
| 工具过滤     | `registry.toolsFor(filter)`                                                                                                          | 按 category/sideEffect 过滤本轮暴露给模型的工具，可用于实现"模式"（如只读模式只暴露 `sideEffect:'read'` 工具）                                                       |
| Sub-agent    | `src/agent/subAgent/`（空目录）+ UI 已有 Agent/Subagent 模式下拉                                                                     | runAgent 本身可重入：一个 handler 内部再调 runAgent 即是子代理；`modeOptions` 前端入口已就位                                                                         |
| RAG / Skills | `src/agent/rag/`、`src/agent/skills/`（空目录）；category 枚举已含 `'rag'`/`'skill'`；`ToolResultView` 注释预留 "RAG 命中走引用列表" | 作为工具接入即可，UI 侧同步扩展 resultView 类型                                                                                                                      |

### 4.2 模型/厂商扩展

- **OpenAI 兼容厂商**：零代码——新增一条 `ProviderPreset`（settings.ts）即可，wireApi 用 `openai_chat_completions`（Doubao、Ollama 已是范例）。
- **非兼容协议厂商**：继承 `AbstractLLMProvider` 实现 chat/streamChat（把厂商流翻译成 6 种 `LLMStreamEvent`），在 `ProviderFactory` 登记一个 case，再加 `WireApiType` 枚举值。
- **多模型路由/降级**：`ModelRegistry` + `fallbackModels` 机制已就绪，当前 `buildModelRegistry()` 只注册单 provider 单 model，扩成多模型只需改这一处组装逻辑。
- **能力声明**：`ModelCapabilities`（toolCalling/vision/maxContextTokens...）已定义并随预设填写，但上层还没消费——可用于"模型不支持 toolCalling 时自动隐藏工具"之类的兼容逻辑。

### 4.3 系统提示词与集成

- `integrations/prompt/` 已模块化了十余个提示词片段（PRODUCT_INFORMATION、TONE_AND_FORMATTING、SEARCH_INSTRUCTIONS...），`buildChatRequestMessages()` 目前只拼了两个，代码注释 `//// TODO 这里是系统提示词，初始构造` 标明这是提示词工程的组装点。
- `integrations/sso/`、`integrations/telemetry/`：空文件占位。`postWebviewMessage()` 和 `handleWebviewMessage()` 注释均写明"出入口已收口，便于集中加埋点/日志"——telemetry 的接入面已经准备好。
- `ToolCtx.userId / metadata`：审计与鉴权透传通道已打通到 handler 层，等 SSO 落地即可启用。

### 4.4 消息协议与 UI 状态扩展

`src/shared/webview.ts` 是唯一协议定义点，扩展新能力的标准动作是：加一个消息 type（两个 union 各一侧）→ `handleWebviewMessage` 加 case → hook 加一个 action 方法。`ToolResultView` 是 discriminated union，注释明确预留 `table / diff / ragHits` 等新视图类型——`buildToolResultView()` 的类型守卫模式（isTerminalToolResult）即是扩展模板。`WebviewPage` 目前只有 `home | settings`，加页面同理。

### 4.5 命令与入口扩展

`package.json` contributes 已注册 activitybar 容器、右键子菜单（打开侧边栏/添加代码/添加文件）。新增入口命令的模式固定：`registerCommand` → `revealSidebar()` → `provider.postMessage(SidebarContextMessage)`。`SidebarContextMessage.type` 目前是 `'selectedCode' | 'currentFile'` 字面量 union，可扩展 diff、诊断信息、git 变更等新上下文类型。首页 `quickActions`（创建 MR / 本地 CR / 创建泳道）只有配置没有行为，`onAction` 分发器就是接入点。

---

## 5. 前端可封装的组件库分析

### 5.1 现有组件资产

`AGENTS.md` 已确立组件复用约定（表单用 TextInput、下拉用 SelectField、按钮用 Button，禁止裸写原生元素）。当前分两级：

**通用基础组件（`src/webview/components/`）——已经是组件库雏形：**

| 组件               | 现状                                                                                                                                                  | 组件库成熟度                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Button`           | 原生 button 薄封装                                                                                                                                    | 低——无 variant/size/loading，页面里靠外部 className（primaryButton/secondaryButton 散在各页 css 里）区分样式，收敛 variant 是第一步 |
| `SelectField`      | 自定义下拉，带 label、compact/wide 尺寸、10KB 样式                                                                                                    | 中——已有尺寸体系，缺 disabled/搜索/分组                                                                                             |
| `TextInput`        | 受控输入框                                                                                                                                            | 低——可与表单行布局合并抽象                                                                                                          |
| `ReadonlyTerminal` | **最有价值的组件**：xterm.js 只读终端，折叠展开、INPUT/OUTPUT 分区、ANSI 配色主题、增量写入（新文本是前缀延伸时只 write 差量）、ResizeObserver 自适应 | 高——已可独立发布级别，接口就是一个 `ToolExecutionState`                                                                             |

**业务组件（`home/components/`、`setting/components/`）**：TopBar、HeroSection、QuickActionList、ContextPreview、ComposerPanel、ToolPanel、TabButton、三个 SettingsPane。其中 ComposerPanel（模式/模型选择 + 自适应输入 + 消息队列 + 快捷键发送 + 焦点保持）和 ToolPanel（审批卡片 + 状态徽标 + 结果视图分发）是 AI Chat 场景的高复用价值组件。

### 5.2 建议的组件库分层方案

如果要把这套 UI 封装成可复用的组件库（如 `@codewiz/ui`），按现有代码自然切分为四层：

```
Layer 1  primitives（无业务依赖，仅依赖 VS Code CSS 变量）
         Button(variant/size/loading) · SelectField · TextInput ·
         TabButton · Badge/StatusChip(从 toolChip 抽出) · ErrorBanner ·
         Collapse(从 ReadonlyTerminal 折叠逻辑抽出)

Layer 2  chat 组件（依赖 shared/webview.ts 的类型，不依赖通信实现）
         MessageBubble(user/assistant/error/streaming) · MessageTimeline(混排排序) ·
         ComposerPanel · MessageQueuePanel · ContextPreviewCard · QuickActionGrid

Layer 3  tool 组件（依赖 ToolExecutionState/ToolResultView）
         ToolExecutionCard(=ToolPanel) · ApprovalActions ·
         ReadonlyTerminal · JsonResultView · TextResultView ·
         (预留) DiffResultView · TableResultView · RagHitsView

Layer 4  容器/通信层（唯一知道 VS Code 的层）
         useExtensionMessage(可再拆成 useWebviewBridge + useWebviewState) ·
         AppErrorBoundary · SettingsPage 装配
```

这个分层的可行性由现有架构直接保证：**所有组件已是纯受控组件**（只吃 props、只回调意图，不碰 vscodeApi），`shared/webview.ts` 的类型就是天然的组件库 props 契约，`useExtensionMessage` 是唯一的通信耦合点。把 Layer 1–3 抽到独立包后，同一套组件可复用到 JetBrains webview、浏览器版或 Electron 场景，只需替换 Layer 4 的 bridge 实现（postMessage → WebSocket/HTTP 皆可）。

### 5.3 封装前需要补齐的工作

1. **样式收敛**：当前 14KB 的 `home/style.module.css` 承载了大量本应属于组件的样式（messageBubble、toolExecutionCard、queuePanel、primaryButton...），需下沉到各组件自己的 module.css；主题已统一走 `--vscode-*` CSS 变量，抽包时可再包一层 design token 做非 VS Code 环境的回退值。
2. **Button 组件补 variant 体系**（primary/secondary/icon/danger + disabled/loading），消灭页面级按钮样式类。
3. **ToolResultView 渲染器注册表**：把 `renderToolResult` 的 if/else 改成 `Record<ToolResultView['type'], Component>` 映射，新结果类型（diff/table/ragHits）即插即用，与 §4.4 的协议扩展口对齐。
4. **清理死代码**：`home/config.ts` 的静态 `modelOptions` 已被 `state.llm.modelOptions` 取代，抽库前应删除，避免组件库带着两套模型来源。
5. **Storybook/vitest 环境**：组件均为纯受控，天然可脱离 VS Code 用 mock state 开发调试（`createFallbackState()` 已经就是现成的 mock 工厂）。

---

## 6. 总结

codeWiz 当前处于"链路验证完成、能力待填充"的阶段：`chat` 层的厂商适配、`agent` 层的工具循环与审批、`webview` 的状态整包同步这三条主干设计质量较高，各层之间的契约（`LLMStreamEvent`、`AgentTool`、`WebviewState`）定义清晰且注释完备，扩展位（MCP/RAG/Skill/SubAgent/多模型路由/结果视图）已经用类型枚举、空目录和 TODO 注释的形式显式预留。短期最值得投入的三件事：把 `RunAgentResult.messages` 写回会话状态以修复跨轮工具上下文丢失、调整终端默认超时、对 postState 做节流；中期沿 `ToolProvider` 接口接入 MCP、沿 `ToolResultView` 扩展 diff/引用视图，即可把骨架长成完整产品。
