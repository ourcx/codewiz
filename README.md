# CodeWiz Agent Workbench

在 VS Code 侧栏发起对话或安排任务，在编辑器区域的工作台查看进度、改动、验证结果和上下文。

- 支持 Codex、Gemini 和 TraeX 单独工作，也支持平等讨论和指定主代理。
- 工作台可以查看任务产物、管理上下文、保存可复用的方法，并查看本机 Agent 能力和配置状态。
- Codex 和 TraeX 使用本机 CLI，需要先安装并完成登录。Gemini 通过 API 调用，在 CodeWiz 设置里配置密钥。
- 模型请求会发送到对应服务。API 密钥使用 VS Code Secret Storage 保存，诊断事件保存在本机。

Marketplace 版目前支持 macOS Apple Silicon，需要 VS Code 1.103 或更新版本。

## 技术栈

- 基于 VS Code Extension API 开发
- 前端使用 React + TypeScript，以 WebView 形式呈现
- 后端逻辑通过 Extension Host 承载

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

## 发版

在 `package.json` 提升版本号、更新 `CHANGELOG.md`，推送或合并到 `main` 后，GitHub Actions 会自动测试、打包并发布到 Marketplace。版本号相同的提交会跳过发版。Marketplace 的扩展 ID 为 `ourcx.codewiz-agent-workbench`。

也可以在 **Actions → Release to VS Code Marketplace → Run workflow** 手动运行 `main`。默认只测试和打包，可从运行记录下载 `codewiz-darwin-arm64`。如果某个新版本发布失败，可以勾选 `publish` 重试。

首次启用自动发布时，在 [Marketplace Trusted Publishing](https://marketplace.visualstudio.com/manage/publishers/ourcx) 为 GitHub 仓库 `ourcx/codewiz` 添加策略，Workflow 填 `publish-marketplace.yml`，Environment 填 `marketplace`。发布任务使用 GitHub OIDC 获取短期凭据。

本机打包可在 Apple Silicon macOS 上运行 `pnpm run package:vsix`，VSIX 输出到 `dist/`。
