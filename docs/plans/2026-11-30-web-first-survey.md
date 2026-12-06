# dev 迁到 diy2 的 web 优先架构：现状与差距盘点

> 档位：**草稿**（只在工作区/分支，未进 main 索引）。2026-11-30 · 房间 51。
> 用途：把「dev 从 workbench（Electron 壳 + IPC 页面插件）换成 diy2 那套 web 优先」这件事的
> 现状、差距、组件库分层与业务耦合点一次说清，供定路线。**不含实施步骤。**

## 0. 一句话结论

dev 现在的问题不是「UI 不好看」，而是**三处本该分层的地方焊在一起**：

1. **页面跑在 Electron renderer 里**，业务调用只能走 preload 递出的 IPC（`page:invoke` / `window.transport`），
   浏览器打不开 ⇒ 没有 web 形态可言；
2. **布局壳是自己写的**（`chrome.tsx` 160 行的 TitleBar/StatusBar + `app.tsx` 904 行自绘），
   而 diy2 已经有一套更好的（`window.tsx` 零业务 + `AreaHost.tsx` 槽位/区域/形态 + `ui-shadcn` 原子），
   但前者住在 `apps/diy2/src/workbench/` **不是包**，dev 想用只能复制；
3. **`workbench-ui` 是第二套布局真源**（手写 DOM 侧栏 + split），dev 已不再 import 它，
   却仍在 `apps/dev/sha.sh:116` 每次构建 —— 纯负债，且和 AreaHost 的模型互相打架。

## 1. 现状：dev 一侧的职责落点

| 包 | 职责 | 关键证据 |
|---|---|---|
| `apps/dev` | Electron 装配：窗口、单实例锁、CDP、`/ping`、preload、esbuild 打 renderer | `main.ts` 131 行；`createWorkbench({... rendererFile })` |
| `pkgs/dev-core` | 业务实现：静态发现（worktree × app.yaml）、实例注册表对账、启停、metrics、open/focus | `discovery.ts` / `instances.ts` / `actions.ts`（`openPath` 用 `open`，`focusPid` 用 `osascript`） |
| `pkgs/dev-page` | 主进程侧页面插件：把 core 的方法挂成 `PageContribution.methods` | `page.ts:315` `methods: { snapshot, start, stop, ... }` |
| `pkgs/dev-ui` | renderer：React 19 + 自写 store/slots + Tailwind/M3 令牌，2489 行 | `main.tsx` 从 `window.workbench` 拿桥；`fs.ts` 从 `window.transport` 拿 rpc 传输 |
| `pkgs/dev-fs` | 文件读写 rpc 服务，经 preload 的独立 transport 直连 | `bindFsHandlers(binding)` in `apps/dev/main.ts` |

**通道只有两条，都是 IPC**：`page:invoke`（页面 → 主进程方法表）与 `window.transport`（dev-fs）。
浏览器里两条都不存在 —— 这是 web 化的第一道墙，不是 UI 问题。

## 2. 目标形态：diy2 现在怎么跑（可直接照抄的部分）

- **单端口**：dev 模式把 vite 以 middleware 挂进自己的 HTTP server，UI 与 `/api` 同源（`apps/diy2/server/dev.ts`、
  `vite.config.ts` 头部注释：端口/代理都不在 vite 配置里，唯一真源是 `server/config.ts`）；
- **生产**：`server/static.ts` 同进程发 `build/prod/web`，`server/index.ts` 只做编排（读参数 → 装配 → 监听 → 落 `app.port`）；
- **`app.ts` 只产出 handler、不 listen**（文件头明写「想复用 handler 的调用方用 ./app」）—— 这就是能被 dev 复用的形状；
- **命令面**：`diy2 web`（`src/cli/web.ts`）探活 → 验身份（`/api/info` 的 `home`）→ 复用或拉起；`--detach` / `--open` / `--restart`；
- **没有桌面壳**：apps/diy2 的依赖里没有 electron。壳这件事 diy-app 走的是另一条路：
  `DIY_DEV_SERVER_URL`（`apps/diy-app/src/runtime.ts`）—— dev 时 GUI 加载 URL，缺省才 `loadFile` 产物。

### 2.1 通道迁移可行性（已核实）

`@diy-agent/rpc` 的 transport 是分层的，换掉 IPC 不用改契约：

| 传输 | 入口 | 浏览器可用 |
|---|---|---|
| electron | `@diy-agent/rpc/electron/{main,renderer}` | ❌（现在用的） |
| ws | `@diy-agent/rpc/ws` + `@diy-agent/rpc/ws/browser` | ✅ 已存在（`ws/browser.ts` 就是浏览器 WebSocket 适配） |
| http | `@diy-agent/rpc/http` | ⚠️ `HttpClientBinding` import 了 `node:http2`，**浏览器不能用**；服务端可用 |

⇒ `page:invoke` 那套方法表语义可以原样保留，只把 `ChannelClientBinding(ipcTransport)` 换成
`WsTransport(connectWs('/rpc'))`。diy2 的 `server/rpc.ts` 已经有 `ChannelServerBinding + WsTransport` 的范例。
`dev-fs` 同理（或直接并进页面方法表，少一条通道）。

## 3. 差距清单（逐项：现在在哪 / 迁到 web 要动什么）

| 能力 | 现在 | web 后落点 | 要动什么 |
|---|---|---|---|
| 窗口 / 单实例 / 副屏 / CDP | `apps/dev/main.ts` + `@diy-agent/workbench` | **壳**（与 web 无关） | getURL 化 `createWorkbench`，或换 diy-app 式薄壳 |
| 页面方法表（snapshot/start/stop/ref/metrics…） | IPC `page:invoke` | web server 的 rpc 服务端 | 同一个 `ChannelServerBinding`，transport 换 ws |
| dev-fs（读文件 / 目录） | preload 独立 transport | web server 同源方法 | 并进方法表或另开 ws 路径；`fs.ts` 的取 transport 方式改一处 |
| openPath / focusPid / 打开 CDP | 主进程 `child_process` | **server 侧**（同样是 node） | 零语义变化，只是从 Electron main 换成 server 进程 |
| `/ping` 远程发现 | main 里 `startPingServer` | server 里 | 一样，位置换掉 |
| 端口 / 数据根 / 产物目录 | 分散在 `main.ts` 与 `apps/dev/sha.sh` | 一处 `config` | 照 diy2 `server/config.ts`（`app.port` 粘性、CLI/env/recorded 三级来源） |
| UI 布局壳 | `dev-ui/chrome.tsx` + `app.tsx` 自绘 | 组件库 | 见 §4 |
| 轮询（每秒 snapshot+session） | `dev-ui/main.tsx` 的 `setInterval` | 不变（或改事件流） | 先不动：web 上同样成立 |

## 4. workbench 组件库：分层与业务依赖拆解

### 4.1 六层的真实分工（名字都叫 workbench，其实是六个东西）

| 包 / 目录 | 是什么 | 业务依赖 | 对 dev 可用性 |
|---|---|---|---|
| `pkgs.ts/ui/workbench` | **Electron 主进程壳**：窗口 + `page:invoke` + 插件 loader + 单实例/CDP | 无（不认识具体页面） | 只 main 用；web 无关，但窗口能力仍要它或替代品 |
| `pkgs.ts/ui/workbench-ui` | 手写 DOM 布局骨架（侧栏 + 主区 + split） | 无 | ⚠️ 与 AreaHost 重复、dev 已弃用 ⇒ 建议归档 |
| `pkgs.ts/ui/workbench-plugin` | 插件契约（manifest / registry / panel 描述符） | 无 | 暂不需要（dev 只有一页） |
| `pkgs.ts/ui/workbench-dock` | 区域树引擎（dockview）：pageType + regions + 快照 | 无（纯引擎） | ✅ 可选引擎层 |
| `apps/diy2/src/workbench/` | **diy2 的新壳**：`window.tsx` 237 行 + `AreaHost.tsx` 897 行 + 页面装配 | 混合 | ⚠️ **是 app 不是包**，这是最大的缺口 |
| `pkgs.ts/ui/ui-shadcn` | shadcn 原子组件（纯展示，22 个） | 无 | ✅ 直接用 |
| `pkgs.ts/ui/ui-kit` | 纯展示组件库，但 **solid-js** | 无 | ❌ 技术栈不匹配（dev 是 React） |

### 4.2 逐文件：哪些能直接搬、哪些要剥业务

**可直接提炼（零业务）**

- `apps/diy2/src/workbench/window.tsx`：文件头自述「不认识任何业务」，`import` 只有 react / lucide-react / `glyphs` / `model`。
  ⇒ 整份可搬，只依赖 `model.ts` 的 `Chrome/Side` 与 localStorage 键。
- `model.ts`（chrome/布局偏好的持久化）+ `glyphs.tsx`：同上。
- `apps/diy2/src/workbench/AreaHost.tsx`：渲染逻辑只有「5 槽位 + 收起 + 形态 + 最大化 + Resizer」，**唯一业务耦合是第 38 行**
  `import { roomTitle, useSelectedRoom }` —— 只用来给区域标题显示当前房间名。
  ⇒ 改成宿主注入 `titleOf(scope)` 即可变纯 UI（约 5 行的接口）。

**必须留 app 里（页面装配，不是组件）**

`App.tsx` / `pages.tsx` / `global.tsx` / `settings.ts` / `status.ts` / `usage.ts` / `ConversationAreaBar.tsx` /
`BotProfilesView.tsx` / `ModelConfigView.tsx` / `DefaultModelCard.tsx` / `MigrationScreen.tsx` ——
全部 import `@diy-agent/entity-chat` 的 store / hooks（`useRooms` / `useSelectedRoom` / `navigate` / `roomTitle` / `diy2`）。
这些是**diy2 这个 app 的页面定义**，不该进组件库（否则组件库要依赖「实体对话」业务包，方向反了
—— `ui-shadcn/src/index.ts` 头部已经把这条教训写过一次）。

**entity-chat 侧（dev 要用的部件都得剥）**

`Sidebar` / `TaskPanel` / `JobsPanel` / `ActiveJobsGlyph` / `RoomStatusChips` 都是自订阅 store 的复合组件：
数据来自 `useRooms()` 等 hook，props 里没有「数据入口」。⇒ 想让 dev 用同样的观感，要么改成 `items` 受控形态，
要么只借 `ui-shadcn` 原子重画。**这是「业务依赖拆解」里最贵的一块，得单独定**。

### 4.3 缺口清单（"workbench 存在一定的不足"具体是哪几条）

1. **壳不是包**：`apps/diy2/src/workbench/` 里 1100+ 行零业务 UI 住在 app 里，任何第二个 app 想用只能复制。← 最主要
2. **两套布局真源**：`workbench-ui`（手写 DOM + split）与 `AreaHost`（槽位模型 + dockview 系）并存，且前者仍在 dev 构建脚本里编。
3. **主题没有包**：`index.css` / `workbench.css` / `ui-shadcn/styles.css` 分散在 app 与包里，dev 要用就得抄一遍变量。
4. **地址/页面注册层绑死 entity-chat**：`address.ts` / `navigate` / `registerPage` 是 diy2 的路由，「哪一页、看哪个对象」这套概念 dev 也需要
   （应用页 / 文件页 / 监控页），但现在是业务包私有的。
5. **组件无「数据入口」props**：见 4.2 第三条，复合组件只能整块搬或重画。

## 5. 候选路线

- **A（推荐）抽 `@diy-agent/workbench-app`**：把 `window.tsx` + `AreaHost.tsx` + `model.ts` 搬成包，去掉第 4.2 节的
  唯一业务耦合（`titleOf` 注入），加一层「页面/视图注册」（dev 与 diy2 各自注册自己的页）。diy2 改为消费它。
  代价：要动 diy2 的 1100 行搬迁与回归；收益：之后「再有一个 app」成本≈0。
- **B 直接用 `workbench-dock` 的 `PageWorkbench`**：声明式 pageType + regions，走引擎。信息量最大，但与 diy2 现在的
  AreaHost 模型不同源（两套并存），实验包，风险高。
- **C 只用 `ui-shadcn` 原子 + dev 保留自绘布局**：最小改动，一周内能看到 web 形态；但重复的问题一条没解决，
  而且以后还得再搬一次（等于把 A 的成本推后）。

## 6. 待裁决策（→ 已裁，见下）

> **落地状态（2026-12-01 更新）**：四项都已定 ——
> ① 复用哪一层：只抽 1 个壳包 `@diy-agent/workbench-shell`（不拆三小包）；
> ② web server：dev 仓新建 `pkgs/dev-server`（零 electron）+ 复用 dev-page 的方法表；
> ③ desktop 壳：先不做，`dev web` 与 Electron 形态并存、共一份产物；
> ④ 本机能力：同源 ws `/rpc`，`diy.dev.fs` 与 `diy.dev.web` 挂同一条连接。

1. 组件库复用哪一层（A / B / C）。
2. dev 的 web server 从哪来：dev 仓新建 `pkgs/dev-server`（照 diy2 的 handler-only 模式）/ 把 diy2 的
   `config + listen + static` 提炼成共享包 / 先 vite dev server + 代理。
3. desktop 壳：新建与 diy2 共用的薄壳（`DIY_DEV_SERVER_URL` 模式）/ 改造 `@diy-agent/workbench` 支持 `loadURL` / 先不做壳。
4. 本机能力（fs / open / focus / CDP）暴露方式：同源 `/api` 方法 / ws `/rpc` 走现有契约 / 两者分工。
