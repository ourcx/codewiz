# codeWiz Home 结构说明

## 目标

当前首页是 `VS Code Webview` 里的前端壳子，重点先把信息架构、组件拆分和扩展点设计好，方便后续逐步接入真实能力。

这个页面主要承担 4 类职责：

1. 展示 codeWiz 首页入口和品牌信息
2. 暴露高频操作入口，比如创建 MR、本地 CR、创建泳道
3. 提供统一的对话输入区，承接 Agent / Subagent / 模型选择
4. 接收扩展侧通过 `webview.postMessage(...)` 发送过来的上下文

## 目录结构

```text
src/webview/
├── hooks/
│   └── use-extension-message.ts
├── home/
│   ├── components/
│   │   ├── composer-panel.tsx
│   │   ├── context-preview.tsx
│   │   ├── hero-section.tsx
│   │   ├── icons.tsx
│   │   ├── quick-action-list.tsx
│   │   └── top-bar.tsx
│   ├── config.ts
│   ├── index.tsx
│   └── style.module.css
├── css-modules.d.ts
├── main.tsx
├── types.ts
└── vendor-modules.d.ts
```

## 组件职责

### `main.tsx`

- 只做 React 挂载
- 不放业务逻辑，避免入口文件不断膨胀

### `home/index.tsx`

- 首页总装配层
- 只负责拼装页面区块
- 统一从 `useExtensionMessage()` 获取扩展侧消息

### `home/components/top-bar.tsx`

- 顶部导航区
- 左侧展示品牌 `codeWiz`
- 右侧预留新建对话、历史、设置等入口

### `home/components/hero-section.tsx`

- 首页头图区
- 展示 Logo、主标题和介绍文案

### `home/components/quick-action-list.tsx`

- 中部的大按钮区域
- 每个按钮都是独立配置项，后续可以直接接工作流或命令

### `home/components/context-preview.tsx`

- 展示扩展侧传进来的上下文摘要
- 当前只展示最近一条消息
- 后续可以扩展成多条上下文、折叠卡片、pin、删除、排序

### `home/components/composer-panel.tsx`

- 底部输入区
- 负责模式选择、模型选择、输入框和快捷功能区
- 当前只是前端壳子，发送逻辑尚未接后端或扩展命令

### `hooks/use-extension-message.ts`

- 统一监听 `window.message`
- 把扩展侧消息接到 React 世界里
- 后续如果改成状态管理或消息总线，这里是最优先替换点

## 当前数据流

```text
extension.ts
  -> webview.postMessage(message)
  -> useExtensionMessage()
  -> HomePage
  -> ContextPreview
```

目前首页消费的是扩展侧已有的两类消息：

- `selectedCode`
- `currentFile`

## 为什么这样拆

### 1. 页面壳子和能力接入分离

首页先解决“长什么样”和“怎么扩”，不把具体业务能力硬编码进某一个巨型组件里。

### 2. 配置和视图分离

按钮、下拉选项等静态数据统一放在 `config.ts`，这样后续替换成服务端返回配置或者实验开关时，组件层不用大改。

### 3. 消息入口统一

所有来自扩展侧的消息先进入 `useExtensionMessage()`，避免每个组件自己监听 `window.message`。

### 4. 兼顾 VS Code Webview 场景

- 组件尽量轻量
- 样式不依赖浏览器全局重置库
- 当前第三方包仅用于提升交互体验，不引入重型 UI 框架

## 当前引入的轻量依赖

- `clsx`：用于组合组件状态类名
- `react-textarea-autosize`：让输入框自动增高，更符合 AI 对话输入体验

## 后续建议扩展点

### 输入区

- 接入真实发送能力
- 增加 slash command 面板
- 增加拖拽上传文件/图片
- 增加会话草稿缓存

### 快捷动作区

- 为每个动作补真实点击行为
- 支持 loading / disabled / 最近使用排序

### 上下文区

- 支持多条上下文
- 支持删除、折叠、置顶
- 支持从编辑器继续追加上下文

### 顶部导航

- 接入会话列表
- 接入设置页抽屉
- 支持新建对话时清空当前上下文和输入区