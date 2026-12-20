# dev 集成悬浮 agent 助手（内存版）— 评估与方案

> 状态：草稿（u2 评估产物）· 2026-12-20 · 批 2 / u2
> **方向修正（2026-12-20，u3）**：用户已否掉 HTTP+NDJSON 方案 ——「http 的方式不完善，无法完成复杂工作」。
> 改用 dev 已有的 `@diy-agent/rpc`（同一条 `/rpc` ws 连接，前缀 `diy.dev.agent`）：
> `pkgs/dev-agent` 包提供契约（api.ts：snapshot unary / command server-stream / cancel unary）、
> RPC 版 `AgentClient`（client.ts：createRpcAgentClient）与服务端绑定（server.ts：bindAgentRpc）；
> `apps/dev/server.ts` 在已有 `bind` 里 `bindAgentRpc(binding, { runtime })`，**不新增任何 HTTP 路由**。
> 下文 §2.1 的 `/api/agent` HTTP 路由 + `createNodeHandler` / `http` 挂载口已作废，以本节为准；
> 其余（内存 store / 只读 diy2 model 配置 / dev-ui 悬浮窗 / 验证口径）不变。
>
> **u4 落地（2026-12-20）**：`pkgs/dev-ui/src/assistant.tsx`（右下角悬浮按钮 + 380×560 面板，
> `AgentProvider` + `createRpcAgentClient` + `ChatViewSurface`）；`main.tsx` 在 web 形态挂上（Electron 暂不挂）；
> `web-bridge.ts` 暴露 `binding`（ChannelClientBinding）给同一条 /rpc 的 agent 服务；
> `index.css` 补 `ui-shadcn` / `agent-ui-shadcn` 的 styles + `@source`。
> **a2ui 围栏扩展本版没挂**：`@diy-agent/a2ui` 静态带入 `@a2ui/agent`（Node 侧 fs/path），
> esbuild browser bundle 直接失败；先用共享 chat-view 的纯 Markdown（围栏降级成代码块），后续要图再处理 browser stub / 懒加载。
> 需求：评估 `~/git/diy/diy` 的 agent SDK 与 `apps/agent-demo`，给出 dev 项目集成 agent 组件的方案；
> 先做一个悬浮的 bot 助手：内存会话、不落盘存储、模型配置只读 diy2。

## 1. 评估：agent SDK 是什么、能直接用吗

可嵌入 SDK = `~/git/diy/diy/pkgs.ts` 下那组 `@diy-agent/agent-*` 包 + 两个 UI 包，
参考实现在 `apps/agent-demo`（只依赖 agent api 包的最小 demo，**不是 diy2**：无任务域、无 sqlite）。

| 包 | 角色 | 关键出口 |
|---|---|---|
| `pkgs.ts/agent/agent-protocol` | wire 契约（纯类型 + NDJSON） | `AgentSnapshot` / `AgentCommand` / `AgentEvent` |
| `pkgs.ts/agent/agent-runtime` | 服务端装配 | `createAgentService`（runtime + WHATWG handler）、`createSafeAgent`、`createNodeHandler`（node:http 适配）、`createAgentContext` |
| `pkgs.ts/agent/agent-client` | 浏览器传输 | `createHttpClient({ baseUrl })`（GET snapshot / POST command NDJSON） |
| `pkgs.ts/ui/agent-ui` | React 接入层（无皮肤） | `AgentProvider`、`useAgent` / `useAgentContext`、`registerFenceRenderer` |
| `pkgs.ts/ui/agent-ui-shadcn` | 共享 chat 渲染皮肤 | `AgentChatWorkspace`、`ChatViewSurface` / `ChatViewProvider`、`ChatViewPorts`、`agentSnapshotToTimeline`、`ModelConfigChip`、`CompactPanel`、`AgentTracePanel`、`BotAvatar` |
| `pkgs.ts/ui/ui-shadcn`（dev 已在用） | shadcn 语义变量 + 基础组件 | `styles.css`、`Select` / `Slider` |
| `pkgs.ts/ui/a2ui`（可选） | 围栏渲染扩展 | `A2uiJsonFence` / `A2uiExpressFence` / `MermaidFence` + `styles.css` |
| `pkgs.ts/agent/tools`（可选） | 默认工具集 | `buildTools` / `makeShellTool` / `detectPreferredShell` |

`apps/agent-demo` 的接线方式（可直接照着搬）：

- `server.ts`：
  - `createAgentService({ basePath: '/api/agent', storeConfig: { kind: 'memory' }, modelStoreConfig: { kind: 'file' }, agents: { default: createSafeAgent(...) } })`
  - `createNodeHandler(handler)` 挂到 node `createServer`，路径 `/api/agent/*` 先走 agent handler，其余走静态文件
  - `storeConfig: { kind: 'memory' }` = 内存会话（进程退即失）；`modelStoreConfig: { kind: 'file' }` =
    读 `DIY_MODEL_CONFIG` 或 `DIY_HOME/model.yaml`（`model.ts` 的 `modelOptionsOf(env)`，
    解析口径在 `pkgs.ts/model/runtime`：`DIY_MODEL_CONFIG` > `DIY_HOME/model.yaml`，**没有默认回落**）
  - `threadId` 只是不透明会话键；demo 自己的 `<agentId>/<会话名>` 前缀校验属于 demo 域，不必照搬
- `src/main.tsx`：
  - `const client = createHttpClient({ baseUrl: '/api/agent' })`
  - `<AgentProvider client={client} threadId={threadId} agentId={agentId}>` 包住聊天区
  - `ChatViewProvider ports={...}` + `ChatViewSurface`：`entries = agentSnapshotToTimeline({ items, running, streaming }, { ...liveTurn, author })`
  - `registerFenceRenderer(['a2ui','a2ui-json'], A2uiJsonFence)` / `a2ui-express` / `mermaid`
  - **有界高度**是硬要求（demo 注释：`h-screen overflow-hidden`，否则 MessageScroller 的 spacer 反馈把内容区越撑越大）

与 dev 现状的差距（结论：可行、且不需要改 diy 主仓代码）：

1. dev 的 `pkgs/dev-server` 目前只有「静态文件 + `/api/info` + WS `/rpc`」，没有 HTTP 业务路由 →
   需要加一个通用挂载口（如 `http?: (req, res) => Promise<boolean>`，返回 true = 已处理），
   把 agent handler 挂在同端口 `/api/agent/*`（与 `/rpc` 共用 port，零 electron）。
2. dev-ui 已在用 React 19 + Tailwind v4 + `@diy-agent/ui-shadcn` + `workbench-shell`；
   agent-ui-shadcn 的 CSS 需要补 `@import '@diy-agent/agent-ui-shadcn/styles.css'`
   和 `@import '@diy-agent/ui-shadcn/styles.css'`，以及 `@source` 扫
   `pkgs.ts/ui/agent-ui-shadcn/src` / `ui-shadcn/src` / `a2ui/src`（参照 diy2 的 `apps/diy2/src/index.css`）。
3. dev 仓消费主仓包走 `file:../../../diy/pkgs.ts/...`（workbench-shell 已证明可行：真实路径落在 diy 树里，
   传递依赖走 diy 的 `node_modules` 链接）；agent 包同样加 `file:` 依赖即可，不需要发布。
4. **服务端构建的运行时形态（关键约束，复审补）**：`apps/dev/sha.sh` 的 `_build_server` 目前是
   `esbuild server.ts --bundle --external:electron --external:@diy-agent/*`，即把 `@diy-agent/*` 全留成
   运行时裸 import。但主仓的 agent 包有一半 **main 指向 `./src/index.ts`**（无扩展名相对 import）：
   `agent-runtime` / `agent-protocol` / `agent-client` / `agent-ui` / `agent-ui-shadcn` / `agent` /
   `model-runtime` 都这样；身上有 `dist` 的只有 `rpc` / `tools` / `context` / `skills` / `model-catalog` /
   `llm-provider`。Node v24.19 虽能 strip types，但 ESM 仍要求显式扩展名 —— 实测从 dev 仓
   `node -e "import('@diy-agent/workbench-shell')"` 直接报
   `Cannot find module '/Users/ccc/git/diy/diy/pkgs.ts/ui/workbench-shell/src/model' imported from .../src/index.ts`。
   所以 **agent 服务端不能沿用 `--external:@diy-agent/*`**：必须把 agent-* 源码包 bundle 进 server 产物，
   只外置有 dist 的包（`@diy-agent/dev-*`、`rpc`、`tools`、`remote` 等）+ `zod`（单实例：dev 的
   `node_modules/zod` 已 symlink 到 diy 那份，external 后运行时自然同一实例，别把 zod 打包出第二份）。
   `ai` / `lexical` 等第三方依赖随 bundle 打进去即可。**实测（diy 目录内 esbuild 试 bundle）：**
   `--bundle --platform=node --format=esm --external:zod --external:electron` 能成（1.4 MB）；但 ESM 产物里 CJS 依赖会留
   `Dynamic require of "path" is not supported`，必须加 `--banner:js="import{createRequire as __cr}from'module';const require=__cr(import.meta.url);"`
   后才能跑（加完 node 直跑打印四个 function ✓）。替代方案 `tsx server.ts`（agent-demo 的 `lab` 就这么跑）
   也能跑通，但 dev web 产物是自包含 `build/app/server/index.mjs`，优先改 esbuild 外置名单。
   界面侧本来就是把 `@diy-agent/*` bundle 进 `index.js`，不受这条影响（`--alias:react/react-dom` 继续钉住本仓一份）。

## 2. 方案：悬浮 bot 助手（内存版）

### 2.1 服务端（dev-server + apps/dev）

- `pkgs/dev-server/src/server.ts`：新增可选 `http?: (req, res) => Promise<boolean>` 挂载口（在 `/api/info` 之后、
  `serveStatic` 之前调用；true = 已处理，不再继续）；同时补 `close()` 时清路由（无额外资源）。
- `apps/dev/server.ts`：装配 agent 服务
  - `storeConfig: { kind: 'memory' }`（不落盘，重启即空）
  - `modelStoreConfig: { kind: 'file' }`；启动时若 `DIY_MODEL_CONFIG` / `DIY_HOME` 都没给，
    设 `process.env.DIY_MODEL_CONFIG = <diy2 数据根>/model.yaml`（`~/.diy2/model.yaml`，只读；
    允许 `DEV_AGENT_MODEL_CONFIG` 覆盖）。**不写 diy2 数据根**，不改 key / 配置
  - 单 agent `assistant`：`createSafeAgent({ bot: { id:'dev-assistant', name:'dev 助手', persona, modelKey:'' }, tools: buildTools + shell（cwd=仓库根）, toolsHint, context })`
    - 初始版本工具可选：先用 `buildTools`（read/write/edit）+ shell（cwd = `worktree`），
      与 demo 同一份；不需要 skills / 任务域
  - `createAgentService({ basePath: '/api/agent', ... })` → `createNodeHandler(agent.handler)`；
    `http` 钩子判断 `pathname === '/api/agent' || startsWith('/api/agent/')` 时交给 `nodeHandler`
  - 线程固定 `threadId = 'assistant'`、`agentId = 'assistant'`（单会话，刷新页面仍在进程内；
    `dev` 重启清空 —— 符合「内存版、不存储」）
- 模块依赖与构建落点（分列，防漏）：
  - **apps/dev `package.json`（dependencies）**：`@diy-agent/agent-runtime`、`@diy-agent/agent-protocol`（类型）、
    `@diy-agent/tools` —— 全部写成 `file:../../../diy/pkgs.ts/agent/...`；「只给 `agent-runtime` 一条」不够，
    TypeScript / esbuild 直接 import 的包都要列。
  - **apps/dev/sha.sh `_build_server`**：外置名单从 `--external:@diy-agent/*` 收窄为显式白名单
    （`electron` + `@diy-agent/dev-*` + `@diy-agent/rpc`（含 `/*`）+ `@diy-agent/tools` + `@diy-agent/remote`）+ `--external:zod`，
    并加 `--banner:js="import{createRequire as __cr}from'module';const require=__cr(import.meta.url);"`（实测必需，CJS 依赖 require node 内置模块）；
    其余 `@diy-agent/*`（agent-*、model-runtime、agent 等）交给 esbuild bundle。改完先单跑 `_build_server` + `node build/app/server/index.mjs` 验证 import 能起来。
  - **pkgs/dev-ui `package.json`（dependencies）**：`@diy-agent/agent-protocol`、`@diy-agent/agent-client`、
    `@diy-agent/agent-ui`、`@diy-agent/agent-ui-shadcn`；要围栏渲染再加 `@diy-agent/a2ui`。
    `ui-shadcn` / `react` / `react-dom` 已有，不重复加。
  - 装法：改完 package.json 在仓库根跑 `npm install`（生成 `node_modules/@diy-agent/*` 链接 + 更新 package-lock），不要手建软链。
- 注意：`modelOptionsOf` / `modelOf` 在 agent-runtime / model-runtime 里都读 `process.env`，
  所以 `DIY_MODEL_CONFIG` 必须在 `createAgentService` **之前**设好；这对 dev server 进程只影响 agent 的模型解析

### 2.2 界面（dev-ui）

- 新增 `pkgs/dev-ui/src/assistant.tsx`：悬浮入口
  - 右下角固定按钮（`fixed bottom-4 right-4 z-40`），点开一块**有界尺寸**面板（如 380×560，`flex flex-col overflow-hidden`），
    再点或 × 收起；缺省收起
  - 面板内：`<AgentProvider client={createHttpClient({ baseUrl: '/api/agent' })} threadId="assistant" agentId="assistant">`
    + `ChatViewProvider ports` + `ChatViewSurface`（消息 / 过程组 / composer）
  - `ports` 复用 demo 的最小口径：`Markdown = ChatViewMarkdown`（注册 a2ui/mermaid 围栏渲染器）、`BotAvatar = ShadcnBotAvatar`、`MessageAttachments`、`LiveStatusLine`
  - 只做最小 composer：`running` / `draft` / `mentionCandidates`（空）/ `send` / `cancel`；模型选择、压缩面板、技能列表
    可以先不放进悬浮窗（需要时下一刀加 `ModelConfigChip` / `CompactPanel`）
- `pkgs/dev-ui/src/main.tsx`：`<Shell ctx={ctx} />` 旁边渲染 `<Assistant />`（和 `<Toast />` 同一层，挂在 #root 内）
- 样式 `pkgs/dev-ui/src/index.css`：
  - `@import "@diy-agent/ui-shadcn/styles.css"`、`@import "@diy-agent/agent-ui-shadcn/styles.css"`、`@import "@diy-agent/a2ui/styles.css"`
  - `@source` 补 `../../../diy/pkgs.ts/ui/{agent-ui-shadcn,ui-shadcn,a2ui}/src`
  - 风险：ui-shadcn 的语义变量是 shadcn neutral 基准（`--background`/`--foreground`/`--muted`），
    与 dev 的 M3 令牌（`--md-sys-color-*`）是两套；首版悬浮面板可以用 neutral 基准，
    若要跟 dev 配色一致，在面板根加局部覆盖（`.dev-assistant { --background: var(--md-sys-color-surface); ... }`）
- 依赖（`pkgs/dev-ui/package.json`）：`@diy-agent/agent-protocol`、`@diy-agent/agent-client`、`@diy-agent/agent-ui`、
  `@diy-agent/agent-ui-shadcn`、`@diy-agent/a2ui`（可选，若要围栏渲染）；均 `file:../../../diy/pkgs.ts/...`

### 2.3 验证（验收口径）

1. `cd ~/git/diy/dev/apps/dev && ./sha.sh web --port 5323` → 页面能开，右下角按钮在
2. `curl http://127.0.0.1:5323/api/agent/snapshot?threadId=assistant` 回 JSON（`models` 来自 `~/.diy2/model.yaml`）
3. 点开悬浮窗发一句 → 流式回复 / 过程组正常；关闭再开历史还在（进程内存里）
4. 重启 `dev web` → 历史清空（不落盘）；`~/.diy2` 下文件 mtime 不变（只读）
5. 跑 `./sha.sh check` / 相关测试；界面构建 + server 构建都过

## 3. 实施顺序

1. **u2（本轮）**：本评估 + 方案（本文件）
2. **u3**：先服务端（dev-server `http` 挂载口 + apps/dev agent 装配 + 依赖安装 + `_build_server` 外置名单/ banner 改造），
   `curl` 快照自测；再界面（悬浮窗组件 + main.tsx 挂载 + CSS），
   `dev web` 实测；最后 `./sha.sh check` / 构建验证并提交

## 4. 待决 / 风险

- diy2 的模型配置路径：按生产数据根约定 `~/.diy2/model.yaml`；若本机 diy2 用了别的 home，
  用 `DEV_AGENT_MODEL_CONFIG` 覆盖（不把 `~/.diy2` 写进代码以外的任何地方）
- `agent-ui-shadcn` 与 dev 的 Tailwind 版本 / CSS 层序：照 diy2 + agent-demo 的 imports 清单补；
  若出现样式串色，先收进悬浮面板作用域
- 双 React：构建侧已有 `--alias:react` / `react-dom` 钉住（##531 的坑），新增包沿用同一份
- 工具写权限：首版工具 cwd 限定 `dev` 仓库根；是否给 bash 可在实测后再调
