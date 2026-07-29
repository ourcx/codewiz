# AGENTS

- `pre-commit`：对暂存区文件执行 `lint-staged`，自动跑 `eslint --fix` 和 `prettier --write`
- `pre-push`：执行 `pnpm run check`，统一校验类型和 ESLint

## 说明文件库

`src/docs/home-structure.md` ：前端首页说明

## Webview 组件约定

- 表单输入优先复用 `src/webview/components/TextInput`
- 通用下拉优先复用 `src/webview/components/SelectField`
- 通用按钮优先复用 `src/webview/components/Button`
- 非必要不要在 webview 里直接新增原生 `<input>` / `<button>`，优先扩展现有组件能力

## 日志系统

每实现一个功能，都要使用`src/integrations/telemetry`的`track`方法，记录埋点事件。

```txt
webview（浏览器沙箱，无文件系统）
   │  postMessage { type:'telemetry/event', name, props }     ← 前端埋点转发
   ▼
extension.ts  handleWebviewMessage / runAgent 回调 / 命令入口   ← 主要埋点采集点
   │  telemetry.track(name, props, ids)
   ▼
src/integrations/telemetry/（本方案新增，填充现有空占位目录）
   ├── types.ts      事件结构 / Sink 接口 / 采集级别
   ├── fileSink.ts   JSONL 追加写入 + 按天轮转 + 过期清理
   └── index.ts      Telemetry 单例（缓冲、定时 flush、级别控制）
                     + log（vscode LogOutputChannel，调试日志流）
   │
   ▼
context.globalStorageUri/telemetry/events-2026-07-26.jsonl     ← 每行一个 JSON 事件
```

```ts
import { initTelemetry, log, telemetry, textMeta } from './integrations/telemetry/index.js';
telemetry.track(
	'tool.call',
	{
		tool: tool.name,
		category: tool.category,
		requiresApproval,
		argsChars: this.stringifyForPreview(args).length,
	},
	{ chatId, toolCallId },
);
log().error('chat failed', error);
```

事件结构

```json
    {
    "ts": 1785075231955,        // 毫秒时间戳
    "seq": 42,                  // 会话内单调递增，排查乱序/丢失
    "sessionId": "uuid",        // 每次扩展 activate 生成一次
    "chatId": "uuid",           // 一轮对话（一次 sendMessage）内共享，可选
    "toolCallId": "call_xxx",   // 复用模型下发的 tool_call id，可选
    "name": "tool.result",      // 事件名，见字典
    "props": { ... }            // 事件私有属性
    }
```

sessionId → chatId → toolCallId 三级 id 可以把一轮对话中的 LLM 请求、工具调用、审批动作串成完整链路。

### 2.2 埋点字典（首批）

| 事件名            | 触发点                     | props                                                      |
| ----------------- | -------------------------- | ---------------------------------------------------------- |
| `session.start`   | activate                   | `version`                                                  |
| `ui.action`       | handleWebviewMessage 入口  | `type`（消息类型）                                         |
| `webview.*`       | 前端转发的 telemetry/event | 前端自定义                                                 |
| `chat.send`       | sendMessage 开始           | `model, providerId, promptChars, historyCount, hasContext` |
| `llm.first_token` | 本轮首个 text_delta        | `latencyMs`                                                |
| `llm.usage`       | streamChat 的 usage 事件   | `inputTokens, outputTokens, step`                          |
| `llm.retry`       | withRetry 的 onRetry       | `code, attempt, delayMs`                                   |
| `chat.done`       | sendMessage 正常结束       | `steps, durationMs, answerChars`                           |
| `chat.error`      | sendMessage 异常           | `code, aborted, durationMs`                                |
| `chat.stop`       | stopMessage                | `pendingApprovals`（被强制解开的审批数）                   |
| `tool.call`       | onToolCall                 | `tool, category, requiresApproval, argsChars`              |
| `tool.approval`   | handleToolApprovalResponse | `approved`                                                 |
| `tool.result`     | onToolResult               | `tool, ok, durationMs, resultChars, truncated`             |
| `terminal.guard`  | checkCommand 判定后        | `blocked, needApproval, reason, commandHead`（只取首个词） |
| `terminal.result` | 终端执行结束               | `exitCode, durationMs, timedOut, truncated, outputChars`   |
| `settings.save`   | saveSettings               | `providerId, model, useCustomBaseUrl`（**不含 apiKey**）   |

### 2.3 隐私规则

- **apiKey 永不进入事件**（连打码形式都不允许，事件构造处就不引用该字段）。
- prompt / 代码上下文 / 工具输出默认只记 `chars` 长度与 `sha8` 摘要（见 `textMeta()`），`telemetryLevel === 'verbose'` 时才允许附带原文片段。
- 采集级别 `off | metrics | verbose` 存在 `codewizSettings.telemetryLevel`，用户可关。
