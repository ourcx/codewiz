# codeWiz

> 这个仓库的首要目标是开发一个 vscode 的 ai coding 插件

## 背景

codewiz 是 xhs 内部的一个 vscode 插件，支持 mcp、skill、subagent、连接 redoc的功能
因此本项目以xhs 的 codewiz 为目标，融合开源的 cline，力图在外部还原一个类似体验的开发工具ƒ

## 开发规范

首次拉起项目后执行：

```bash
pnpm install
```

常用命令：

```bash
pnpm run lint
pnpm run lint:fix
pnpm run format
pnpm run format:check
pnpm run check
pnpm run check:full
pnpm run test:select
```

已接入的提交钩子：

- `pre-commit`：对暂存区文件执行 `lint-staged`，自动跑 `eslint --fix` 和 `prettier --write`
- `pre-push`：执行 `pnpm run check`，统一校验类型和 ESLint

说明：

- `pnpm run check`：面向日常开发，只校验类型和 ESLint
- `pnpm run check:full`：额外执行 `prettier --check`，适合准备统一全仓格式时使用
- `pnpm run test:select`：在终端交互式选择要运行的 `vitest` 测试文件
