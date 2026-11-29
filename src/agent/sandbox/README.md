# 读写工具接入沙箱

<!-- markdownlint-disable MD010 -->

完整架构、操作系统后端、checkpoint 和残余风险见
[CodeWiz 本地沙箱与会话回退设计](../../docs/codewiz-沙箱与回退设计.md)。

普通 Tool handler 运行在 VS Code Extension Host 内。Seatbelt/Bubblewrap 只能限制独立
子进程，不能只限制 Extension Host 中的一个函数。因此：

- Shell、CLI、编译器等进程型工具走 `terminalExecutor` 的 `TerminalSandboxPolicy`。
- 文件读取和写入工具走 `ToolCtx.workspace`，禁止直接调用 `node:fs`。
- `write` / `destructive` 工具会被 `runAgent` 强制要求用户审批。
- `plan` 模式的写入必须通过 `requireWorkspaceFileSandbox(ctx, 'write')` 拒绝。

## 读取工具

```ts
import { defineAgentTool } from '../tool.js';
import { requireWorkspaceFileSandbox } from './workspaceFiles.js';

export const readFileTool = defineAgentTool<{ path: string }>({
	name: 'workspace_read_text',
	category: 'builtin',
	sideEffect: 'read',
	approval: 'never',
	inputSchema: {
		type: 'object',
		properties: { path: { type: 'string' } },
		required: ['path'],
	},
	handler: async ({ path }, ctx) => {
		const workspace = requireWorkspaceFileSandbox(ctx, 'read');
		return workspace.readText(path);
	},
});
```

`readText` 会执行以下检查：

1. 将相对路径解析到当前 workspace root。
2. 展开真实路径中的符号链接。
3. 拒绝工作区外目标和 `.git`。
4. 检查文件类型和读取字节上限。

## 写入工具

```ts
export const writeFileTool = defineAgentTool<{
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

`writeText` 会额外拒绝写入符号链接本身，并使用同目录临时文件加 `rename`，避免中断时
留下半截文件。写入发生在当前轮 checkpoint 之后，因此可以随会话一起回退。

## 不允许的接入方式

```ts
handler: async ({ path, content }) => {
	await fs.writeFile(path, content); // 禁止：绕过 workspace、plan mode 和符号链接边界
};
```

如果工具需要删除、移动、批量改写或二进制写入，应先扩展 `WorkspaceFileSandbox` 的原子
API 和测试，再给 Tool handler 使用。不要在每个工具中复制路径判断逻辑。

<!-- markdownlint-enable MD010 -->
