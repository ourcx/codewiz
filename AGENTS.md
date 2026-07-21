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
