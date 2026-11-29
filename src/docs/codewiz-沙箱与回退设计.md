# CodeWiz 本地沙箱与会话回退设计

<!-- markdownlint-disable MD010 -->

> 本文描述当前代码中的真实实现、接入方式和能力边界。  
> 适用范围：`src/agent/**`、`src/extension.ts`、终端设置和会话恢复 UI。

## 1. 目标与非目标

### 1.1 防御目标

CodeWiz 在 VS Code Extension Host 中运行，能够接触用户真实工作区、Shell、网络和本地
工具。当前沙箱主要解决以下风险：

1. 模型生成错误命令，修改或删除工作区外文件。
2. Shell 脚本、别名或子进程绕过简单命令字符串检查。
3. 写工具通过 `../`、绝对路径或符号链接逃出工作区。
4. Agent 修改文件后，用户无法回到某轮对话开始前。
5. 工具错误声明 `approval: 'never'`，绕过写操作审批。

### 1.2 当前不是完整安全边界的部分

当前实现不是 VM，也不是对 Extension Host 的整体进程隔离：

- macOS 和 Linux 的进程沙箱允许读取宿主文件系统，只限制写入位置。
- Windows 暂无真实 OS 沙箱后端，会降级为命令守卫并返回 warning。
- MCP、Skill 或其他直接运行在 Extension Host 内的 handler，不自动受
  Seatbelt/Bubblewrap 约束。
- 远程 API、副作用 MCP、数据库操作不属于文件 checkpoint 的恢复范围。
- 域名/IP 白名单尚未实现，网络策略只有整任务 `allow` / `deny`。
- checkpoint 和聊天历史只保存在当前扩展进程内，重启 VS Code 后不能恢复。

因此，当前方案的核心定位是：

> 工作区写入隔离 + 人工审批 + 轮次级文件恢复，而不是完整的机密性沙箱或 VM。

## 2. 总体架构

```text
用户消息
  |
  | 1. 创建轮次 checkpoint
  v
runAgent
  |
  +-- sideEffect none/read ----------------------------+
  |                                                    |
  +-- sideEffect write/destructive -> 强制用户审批      |
                                                       |
                 +-------------------------------------+------------------+
                 |                                                        |
                 v                                                        v
        进程型工具                                                  文件型工具
 terminal / trae-cli                                      read / write / future edit tools
                 |                                                        |
       CommandGuard + approval                              ToolCtx.workspace broker
                 |                                                        |
       Seatbelt / Bubblewrap                                realpath + workspace policy
                 |                                                        |
                 +------------------- 工作区修改 --------------------------+
                                      |
                                      v
                           2. 完成本轮 checkpoint
                                      |
                                      v
                         UI 展示“恢复到本轮前”
                                      |
                                      v
                      3. 同时恢复文件、消息和工具记录
```

整个实现分为五层：

| 层级        | 代码                                      | 职责                                    |
| ----------- | ----------------------------------------- | --------------------------------------- |
| 命令守卫    | `agent/terminal/commandGuard.ts`          | allowlist、denylist、危险模式、额外审批 |
| 进程沙箱    | `agent/terminal/sandbox.ts`               | Seatbelt/Bubblewrap 启动参数和网络边界  |
| 文件 broker | `agent/sandbox/workspaceFiles.ts`         | Extension Host 内读写工具的路径边界     |
| Agent 审批  | `agent/loop.ts`                           | write/destructive 工具强制审批          |
| 回退系统    | `agent/checkpoint/workspaceCheckpoint.ts` | 双后端快照、冲突检测、文件恢复          |

## 3. 进程型工具沙箱

### 3.1 执行链路

`terminal_execute` 的调用顺序如下：

```text
LLM tool_call
  -> runAgent 判断 sideEffect=destructive，等待用户审批
  -> terminal handler 规范化 cwd
  -> checkCommand()
  -> 必要时再次显示危险命令 modal
  -> terminalExecutor.run()
  -> buildSandboxedLaunch()
  -> node-pty
       失败时仅 IO 层回退 child_process
       沙箱 wrapper 不会被移除
```

`trae-cli` 子代理也调用同一个 `buildSandboxedLaunch()`。因此它启动的 Shell 和后续子进程
继承相同的操作系统约束。

### 3.2 macOS：Seatbelt

macOS 使用：

```text
/usr/bin/sandbox-exec -p <profile> <shell> <args...>
```

当前 profile 的关键规则：

```scheme
(version 1)
(allow default)
(deny file-write*
  (require-not
    (require-any
      (subpath "<workspace>")
      (subpath "<tempRoot>")
      (subpath "/dev"))))
(deny file-write* (subpath "<workspace>/.git"))
(deny network*) ; 仅 networkAccess=deny 时添加
```

含义：

- 默认允许读取、加载动态库和启动普通子进程。
- 只允许写工作区、授权临时目录和 `/dev`。
- 即使 `.git` 位于工作区内，也单独禁止写入。
- 默认设置下禁止网络连接和监听。
- 规则继承到 Shell 启动的整个子进程树。

路径在进入 profile 前会执行 `realpath`，避免 `/var` 与 `/private/var`、工作区符号链接等
路径表示差异造成规则失效。

注意：`sandbox-exec` 已被 Apple 标记为 deprecated。当前仍可使用，但未来需要迁移到受
支持的 App Sandbox、Virtualization Framework 或其他本地执行后端。

### 3.3 Linux：Bubblewrap

Linux 使用系统安装的 `/usr/bin/bwrap` 或 `/bin/bwrap`，不会从项目 PATH 加载同名程序。

主要挂载：

```text
--ro-bind / /
--bind <workspace> <workspace>
--ro-bind <workspace>/.git <workspace>/.git
--bind <tempRoot> <tempRoot>
--proc /proc
--dev /dev
```

其他约束：

- `--die-with-parent`：宿主 Agent 停止时，沙箱进程一并结束。
- `--new-session`：创建独立会话。
- `--unshare-net`：`networkAccess=deny` 时创建无宿主网络的 network namespace。

Linux 后端同样允许读取宿主文件系统，因为 `/` 被只读映射。它保护的是写入完整性，不是
宿主文件的读取机密性。

如果系统没有 Bubblewrap，启用沙箱时直接报错，不回退为裸 Shell。

### 3.4 Windows

当前 Windows 没有 Restricted Token、DACL 或自研沙盒实现。启用沙箱时：

- 命令仍然执行。
- `sandboxBackend` 返回 `none`。
- 结果包含明确 warning。
- 命令守卫和用户审批仍然生效。

这属于兼容性降级，不是安全沙箱。正式支持 Windows 前，需要新增独立后端，不能把当前
warning 模式视为已隔离。

### 3.5 网络策略

终端设置包含：

```ts
sandboxEnabled: boolean;
sandboxNetworkAccess: 'allow' | 'deny';
```

默认值：

```ts
sandboxEnabled: true;
sandboxNetworkAccess: 'deny';
```

当前网络策略只对进程型工具生效：

- macOS：`(deny network*)`
- Linux：`--unshare-net`
- Windows：无 OS 网络隔离

LLM Provider 自己的网络请求和 Extension Host 内 MCP 请求不经过该策略。

## 4. 命令守卫与审批

操作系统沙箱和命令守卫不能互相替代。

### 4.1 CommandGuard

`checkCommand()` 负责：

- cwd 必须位于 workspace root。
- 命令首词必须命中 allowlist。
- `sudo`、危险 Git 操作、管道下载执行等模式直接拒绝。
- 通配符、重定向、Shell 连接符要求额外确认。
- 换行、反引号、`$()` 命令替换直接拒绝。
- plan 模式只允许受控的只读命令。

守卫适合提供可解释的产品策略，但无法完整解析所有 Shell 语法，因此最终写边界仍由
Seatbelt/Bubblewrap 负责。

### 4.2 Agent 统一审批

`runAgent()` 不信任工具自己提供的 `approval`：

```ts
const requiresApproval =
	tool.sideEffect === 'write' ||
	tool.sideEffect === 'destructive' ||
	tool.approval === 'always' ||
	(tool.approval === 'once' && !approvedOnce.has(tool.name));
```

因此，只要工具声明 `sideEffect: 'write' | 'destructive'`，即使错误配置
`approval: 'never'`，运行时仍会要求用户确认。

## 5. Extension Host 内文件工具

### 5.1 为什么不能复用 Seatbelt/Bubblewrap

普通文件 Tool handler 是 Extension Host 中的一个函数：

```text
VS Code Extension Host
  -> runAgent()
    -> tool.handler()
      -> node:fs
```

Seatbelt/Bubblewrap 只能包裹独立进程。若直接限制 Extension Host，会同时影响 VS Code、
其他工具和扩展本身。因此文件工具使用应用层 broker：

```text
Tool handler
  -> requireWorkspaceFileSandbox(ctx, access)
  -> WorkspaceFileSandbox
  -> node:fs
```

### 5.2 WorkspaceFileSandbox 的边界

读取：

1. 将相对路径解析到 workspace root。
2. 对已存在路径执行 `realpath`。
3. 展开符号链接后再次检查目标仍在工作区。
4. 拒绝 `.git`。
5. 限制目标必须是普通文件。
6. 默认最多读取 2MB。

写入：

1. 先做词法路径边界检查。
2. 拒绝写入 `.git`。
3. 拒绝目标本身是符号链接。
4. 找到最近的已存在父目录并执行 `realpath`。
5. 防止父目录符号链接指向工作区外。
6. 在目标同目录写临时文件。
7. 使用 `rename` 原子替换目标。

plan 模式通过 `requireWorkspaceFileSandbox(ctx, 'write')` 拒绝写入。

### 5.3 读工具接入

```ts
import { defineAgentTool } from '../tool.js';
import { requireWorkspaceFileSandbox } from '../sandbox/workspaceFiles.js';

export const readTextTool = defineAgentTool<{ path: string }>({
	name: 'workspace_read_text',
	category: 'builtin',
	sideEffect: 'read',
	approval: 'never',
	inputSchema: {
		type: 'object',
		properties: {
			path: { type: 'string' },
		},
		required: ['path'],
	},
	handler: async ({ path }, ctx) => {
		const workspace = requireWorkspaceFileSandbox(ctx, 'read');
		return workspace.readText(path);
	},
});
```

### 5.4 写工具接入

```ts
export const writeTextTool = defineAgentTool<{
	path: string;
	content: string;
}>({
	name: 'workspace_write_text',
	category: 'builtin',
	sideEffect: 'write',
	approval: 'always',
	inputSchema: {
		type: 'object',
		properties: {
			path: { type: 'string' },
			content: { type: 'string' },
		},
		required: ['path', 'content'],
	},
	handler: async ({ path, content }, ctx) => {
		const workspace = requireWorkspaceFileSandbox(ctx, 'write');
		await workspace.writeText(path, content);
		return { ok: true, path };
	},
});
```

禁止：

```ts
handler: async ({ path, content }) => {
	await fs.writeFile(path, content);
};
```

直接使用 `node:fs` 会绕过 workspace、符号链接、plan mode 和 `.git` 边界。

### 5.5 删除、移动和批量修改

当前 broker 只提供 `readText()` 和 `writeText()`。新增以下能力时，必须先扩展 broker：

- 删除到回收站
- 永久删除
- 重命名/移动
- 二进制写入
- 批量 patch
- 创建目录

要求：

1. 在 `WorkspaceFileSandbox` 中实现原子 API。
2. 复用同一套 realpath 和 `.git` 检查。
3. 添加符号链接逃逸测试。
4. 工具声明准确的 `sideEffect`。
5. destructive 操作在 UI 中展示具体路径和影响范围。

## 6. 轮次级 checkpoint

checkpoint 在每轮用户消息进入 `runAgent()` 前创建，在本轮成功、失败或取消后完成。

```text
chat/send
  -> begin(workspaceRoot, chatId, prompt)
  -> 记录 messageCount / toolExecutionCount
  -> runAgent()
  -> complete(chatId)
  -> UI 显示恢复点
```

回退成功后同时恢复：

- 工作区文件。
- 聊天消息。
- 工具执行卡片。
- 后续 checkpoint 和会话边界。

下一次 LLM 请求会基于恢复后的聊天历史继续，而不是继续携带“未来会话”。

### 6.1 Git 后端

当 workspace root 正好等于 Git repository root 时使用 Git 后端。

流程：

1. 创建临时 `GIT_INDEX_FILE`。
2. `read-tree HEAD`，无 HEAD 时使用空 index。
3. `git add -A -- .` 将磁盘工作树写入临时 index。
4. `write-tree` 生成 tree ID。
5. 完成轮次时再次生成 tree ID，比较前后变化。
6. 回退时使用临时 index 执行 `read-tree --reset -u <tree>`。

真实 `.git/index` 不会被修改，用户原有 staged 状态保持不变。

需要注意：`git add` 和 `write-tree` 会向 `.git/objects` 写入未引用 blob/tree。它不修改
index、branch 或 refs，但长期使用可能增加 Git 对象库体积，后续由 Git GC 清理。

普通 untracked 文件会被临时 index 捕获。ignored 文件不会进入 Git tree，因此有独立备份。

### 6.2 Git ignored 文件

受保护 ignored 文件会保存：

- 文件内容
- SHA-256
- 权限 mode
- 目录
- 符号链接目标，且不跟随链接

限制：

- 最大 64MB。
- 最大 5000 个条目。
- 超限时本轮 checkpoint 标记为 unavailable，不提供半回退。

明确排除的可重建目录：

```text
node_modules
dist
build
out
coverage
.cache
.turbo
.next
.nuxt
.parcel-cache
```

嵌套于受保护目录中的可重建目录也会排除，回退时不会通过删除父目录误删它们。

### 6.3 纯文件系统后端

以下场景自动使用文件系统后端：

- 目录不是 Git repository。
- VS Code 只打开了 Git repository 的某个子目录。

文件系统后端遍历 workspace root，保存所有非排除文件。它同样不跟随符号链接。

限制：

- 最大 512MB。
- 最大 50000 个条目。
- 排除 `.git` 和上述可重建目录。
- 超限或遇到 socket/device 等不支持文件类型时，本轮 checkpoint 标记 unavailable。

### 6.4 子模块

当 workspace root 是 Git 根且包含 submodule 时，Git 后端直接禁用 checkpoint。父仓库 tree
只能记录 gitlink，无法保存子模块内部工作树。当前没有递归子模块快照，不能提供不完整回退。

### 6.5 冲突检测

回退前会重新计算当前磁盘状态，并和“最新已完成轮次”比较。

如果出现以下情况，回退被拒绝：

- Agent 结束后用户又保存了文件。
- 外部进程修改了受保护文件。
- 编辑器存在未保存 buffer。
- ignored 或普通文件状态不再匹配最新完成态。

这样可以避免选择旧 checkpoint 时覆盖用户后续落盘内容。

排除目录中的变化不参与冲突检测，因为它们明确不属于回退范围。

### 6.6 快照存储与清理

- 每个 Extension Host 会话最多保留 20 个 checkpoint。
- 文件内容备份存放在系统临时目录。
- macOS 优先使用 `COPYFILE_FICLONE`，在支持的文件系统上使用写时复制。
- checkpoint 淘汰、回退或扩展正常销毁时清理临时备份。
- 扩展进程异常退出时可能留下临时目录，目前没有启动时垃圾回收。

## 7. UI 与用户确认

恢复点作为对话时间线的一部分，位于对应用户消息之前。

展示信息：

- 创建时间。
- 用户问题摘要。
- Git / filesystem 后端。
- 受保护条目数量。
- 未覆盖的可重建目录。
- unavailable 原因。

执行回退前 modal 展示：

- 将恢复到哪轮对话开始前。
- 受影响文件数量和部分路径。
- 不参与回退的目录。
- Git 暂存区不会改变。

## 8. 埋点

当前相关事件：

```text
terminal.guard
terminal.result
tool.approval
checkpoint.create
checkpoint.complete
checkpoint.rollback
```

隐私原则：

- 命令只记录首词，不记录完整参数。
- checkpoint 记录状态、数量、耗时和错误原因。
- ignored 文件内容、`.env` 内容和备份路径不应进入 telemetry。

## 9. 测试覆盖

相关测试：

| 文件                                   | 覆盖内容                                                               |
| -------------------------------------- | ---------------------------------------------------------------------- |
| `__test__/sandbox.spec.ts`             | Seatbelt profile、macOS 越界写、`.git` 写阻断、Windows 降级            |
| `__test__/commandGuard.spec.ts`        | 危险 Git、通配符、重定向、组合命令、命令替换                           |
| `__test__/workspaceFiles.spec.ts`      | 路径逃逸、`.git`、符号链接、plan mode、原子写                          |
| `__test__/workspaceCheckpoint.spec.ts` | Git index 隔离、ignored、非 Git、Git 子目录、跨轮回退、冲突、submodule |

当前全量验证命令：

```bash
pnpm run compile
pnpm exec vitest run
```

## 10. 残余风险与后续工作

按优先级建议：

1. **Windows OS 沙箱**：实现 Restricted Token + DACL + Job Object，移除 warning 降级。
2. **读取机密性**：macOS/Linux 进程当前可读宿主文件，应增加只读路径白名单或迁移 VM。
3. **网络白名单**：增加代理层域名/IP 策略，覆盖 Extension Host 内 MCP 请求。
4. **安全删除**：实现回收站 broker，避免永久删除。
5. **MCP/Skill 隔离**：进程型 MCP 使用沙箱启动；远程副作用 MCP 使用独立权限和凭证范围。
6. **持久化 checkpoint**：支持扩展重启后恢复，并加密或安全管理临时文件。
7. **异常垃圾回收**：扩展启动时清理过期 `codewiz-*-checkpoint-*` 临时目录。
8. **原子回退事务**：当前 Git tree 和额外文件恢复不是单一文件系统事务，中途失败可能部分完成。
9. **多根工作区**：当前只使用第一个 VS Code workspace folder。
10. **TOCTOU**：应用层 realpath 检查无法完全防御恶意本地进程并发替换路径；强对抗场景需要内核/VM 边界。

## 11. 新工具接入检查表

提交新的 read/write/destructive 工具前逐项确认：

- [ ] `sideEffect` 是否准确。
- [ ] 写操作是否会被 `runAgent` 强制审批。
- [ ] 文件访问是否只通过 `ctx.workspace`。
- [ ] plan 模式是否调用 `requireWorkspaceFileSandbox()`。
- [ ] 是否拒绝 `.git` 和工作区外路径。
- [ ] 是否有符号链接逃逸测试。
- [ ] 是否会生成 checkpoint 可恢复的文件变化。
- [ ] 是否展示具体影响范围，而不是模糊的“执行工具”。
- [ ] 进程型能力是否经过 `buildSandboxedLaunch()`。
- [ ] 网络需求是否明确，默认是否可以保持 `deny`。
- [ ] 是否说明不可恢复的远程或外部副作用。

<!-- markdownlint-enable MD010 -->
