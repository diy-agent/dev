# diy2 workbench 现状盘点与分包方案

> 档位：**草稿**（工作区）。2026-11-30 · 房间 51。配套 `web-first-survey.md` / `workbench-decouple.md`。
> 用途：回答「要不要分包、分几个包」。**结论先行**：要，但只分 **1 个新包**；另外 3 处必须改的污染点、2 类不必进包。

> **落地状态（2026-12-01 更新）**：方案已实现 —— 主仓 PR #741 抽出 `@diy-agent/workbench-shell`
> （`pkgs.ts/ui/workbench-shell`，`ShellFrame` + `window.tsx` / `AreaHost.tsx` / `model.ts` / `glyphs.tsx` /
> `theme.css`），diy2 改为消费；A/B/C 三处解耦都按本文的「覆盖口 + 宿主传值」做了。
> 同批归档 5 个包（`workbench-ui` / `ui-core` / `actor` / `serial-queue` / `session-store-memory`）、
> 删 4 个（`workbench-plugin` / `workbench-dock` / `model-config-page` / `bot-config-page`）。
> ⚠️ 还删了 `ui/design`，但那是**误判**：dev 的 `pkgs/dev-ui/src/index.css` 用相对路径 `@import` 它，
> 包名扫不到 —— PR #755 已恢复。**本文「零消费者」类判断请补一条：相对路径 @import 也要扫。**

## 0. 结论

| 问题 | 答案 |
|---|---|
| 需要分包吗 | **需要**。现在 1534 行零/低业务的壳逻辑住在 `apps/diy2/src/workbench/` 里，任何第二个 app 只能复制 |
| 分几个包 | **1 个**：`@diy-agent/workbench-shell`（UI 壳骨架）+ 一个 CSS 子路径。**不拆** theme / router / kit 三个小包（理由见 §4） |
| 必须先修什么 | 3 处：硬编码区域名（`AREA_SLOTS`）、唯一一处 `entity-chat` 订阅（`useSelectedRoom`）、主题变量对 shadcn 的硬依赖 |
| 不该进包的是什么 | 页面定义（`pages.tsx`）、业务视图（chat/units/rooms/usage…）、地址层（`NavAddress`）—— 它们属于 diy2 这个 app |

**量**：`model.ts 336 + window.tsx 250 + AreaHost.tsx 917 + glyphs.tsx 31 = 1534` 行 TS，加 `workbench.css 921` 行。

## 1. 现状：17 个文件逐个判

| 文件 | 行 | 外部依赖 | 判定 |
|---|---|---|---|
| `model.ts` | 336 | 仅 `react`（`ReactNode`） | **进包**。page/area/view 三概念 + 布局偏好读写，字面零业务（`rg room\|bot\|task` 无命中） |
| `window.tsx` | 250 | `react` / `lucide-react` / `./glyphs` / `./model` | **进包**。头注明写「不认识任何业务」，贡献式（`WindowContribution`）已是依赖倒置 |
| `AreaHost.tsx` | 917 | `react` / `ui-shadcn`(DropdownMenu) / `./window` / `./model` / **`entity-chat`** | **进包，先改 2 处**（§2 A、B） |
| `glyphs.tsx` | 31 | 无 | **进包** |
| `workbench.css` | 921 | CSS 变量：`--wb-*`（自定义）+ `--background/--border/--foreground/--primary/--muted/--popover`（shadcn） | **进包，先改**（§2 C） |
| `ThemePicker.tsx` | 116 | `ui-shadcn` / `lucide` | 可进包，但键名 `diy2.theme` 是 app 的 ⇒ **留 app**，包以后给个注入 storage 的版本再说 |
| `pages.tsx` | 533 | `./model` + 9 个业务视图 | **留 app**（页面定义 = 这个 app 长什么样） |
| `App.tsx` | 341 | `entity-chat` 的 Sidebar / JobsPanel / RoomDialogsProvider / useRooms / useSelectedRoom / useModelSetup | **留 app**（装配器） |
| `global.tsx` | 146 | `ActiveErrorsGlyph` / `ActiveJobsGlyph` / `RoomStatusChips` / `navigate` | 留 app（标题栏业务按钮） |
| `settings.ts` / `status.ts` / `usage.ts` | 79/39/33 | `registerPage` / `addressOf` / `NavAddress` | 留 app（地址 = 业务） |
| `ConversationAreaBar.tsx` | 26 | `RoomMenu` / `SurfaceTabs` / `useRoomDialogsContext` | 留 app |
| `BotProfilesView.tsx` / `ModelConfigView.tsx` / `DefaultModelCard.tsx` | 435/1550/64 | `entity-chat` 的 modelConfig / ModelSelectButton | 留 app |
| `UsageView.tsx` | 273 | `diy2` / `useRooms` / `chat-transport-rpc` 类型 | 留 app |
| `MigrationScreen.tsx` | 392 | 仅 `ui-shadcn` | 留 app（diy2 的库迁移屏，形态可以参考但语义是 diy2 的） |

## 2. 业务污染点（逐条，带行号与改法）

### A. 硬编码区域名 —— 最脏的一处

```ts
// AreaHost.tsx:90
const AREA_SLOTS = ['detail', 'assets', 'diag'] as const;
// AreaHost.tsx:92-96
const AREA_FALLBACK = { detail: { title: '详情', side: 'left' }, assets: { title: '资产', side: 'right' }, diag: { title: '诊断', side: 'bottom' } };
```

渲染器把「diy2 的页面有哪三块附件」写死了：`Workbench` 按 `AREA_SLOTS` 遍历生成标题栏按钮（`AreaHost.tsx:884-905`）。
dev 的区域是「应用详情 / 文件 / 监控」，名字与数量都不同。

**改法**：按 `api.page.areas`（模板声明顺序，`definePage` 已保证 center 在首位）派生；`AREA_FALLBACK` 删掉（模板必给 `title` 与 `slot`）。
副作用检查：现在多页共用一个固定顺序 ⇒ 切页时右侧按钮不跳（`2026-11-30 用户裁`）。按模板派生后，**同一 app 的多个 pageType 区域数不同就会跳** —— 这是产品决定，不是实现细节，得在包里留一个 `areaSlots?: readonly string[]` 覆盖口，让 app 自己声明「我的几页共用哪几块」。

### B. 唯一一处 store 订阅

```ts
// AreaHost.tsx:38
import { roomTitle, useSelectedRoom } from '@diy-agent/entity-chat';
// :875 / :883
const room = useSelectedRoom();
title: room ? roomTitle(room) : null,
```

整份壳只有这一处依赖对话业务，用来在窗口标题栏中间显示当前房间名。

**改法**：`Workbench` 加一个 prop `titleOf?: () => ReactNode`（缺省不画），diy2 在 `App.tsx` 传 `() => { const room = useSelectedRoom(); return room ? roomTitle(room) : null; }`。
注意 hooks 不能在回调里调 ⇒ 实际形状是 `usePageTitle?(): ReactNode`（砖写成 hook 名），或由宿主用 `useMemo` 算好传 `title: ReactNode`。**后者更干净**：壳不认识 hook，只看值。

### C. 主题变量对 shadcn / entity-chat 的硬依赖

- `workbench.css:28-47`：`--wb-*` 定义在 `body` 上，值直接取 `var(--background)` / `var(--border)` / `var(--foreground)`；
- `src/index.css`：`@import '@diy-agent/entity-chat/styles.css'` + `@source '../../../pkgs.ts/ui/entity-chat/src'` —— **壳的基线样式来自业务包**。

壳进包后，别的 app 没引 entity-chat 就会得到一片无色的布局。

**改法**：`--wb-*` 给 fallback（`var(--background, #fff)` 这一组），包内只依赖 `ui-shadcn`（纯展示，本来就是壳的合法依赖）；`entity-chat/styles.css` 的引用留在 diy2 的 `index.css`（它是 app 的观感选择）。
另：包的 CSS 走子路径 `@diy-agent/workbench-shell/theme.css`，不新增包。

### D. 地址 / 页面注册（业务，不进包）

`registerPage('settings')` / `addressOf` / `navigate` / `NavAddress`（`settings.ts:12`、`status.ts:13`、`usage.ts:13`、`global.tsx:18,23`、`App.tsx:228`）。
这些是「房间 / 设置 / 所有房间」这套 diy2 地址，dev 需要的是「页面 + 选中对象」。**不抽公共地址层**（§4）。

### E. 业务视图与组件（留 app）

`pages.tsx:459-533` 注册了 9 个 view：`units / detail / chat / assets / diag / settings / rooms / usage / guide`，全部绑 `entity-chat` 组件或 `diy2` 客户端。
`ConversationAreaBar`（26 行）与 `BotProfilesView` / `ModelConfigView` / `DefaultModelCard` / `UsageView` 同理。

### F. 业务词表（随 A 一起消失）

`详情 / 资产 / 诊断`（AREA_FALLBACK）、`任务 / 项目 / 房间 / 所有房间 / 用量花费`（pages.tsx 的页面标题）。壳里不该有任何一个。

## 3. 分包方案：`@diy-agent/workbench-shell`

```
pkgs.ts/ui/workbench-shell/
  src/
    model.ts        ← 原样搬（page/area/view 模型 + PageState/Chrome 持久化）
    window.tsx      ← 原样搬（标题栏 + 贡献合并）
    AreaHost.tsx    ← 搬 + 改 A/B
    glyphs.tsx      ← 原样搬
    index.ts        ← 导出面
  src/workbench.css ← 搬 + 改 C（子路径导出）
```

**导出面**（只这些，别的一律不给）：
`definePage` / `area` / `defineView` / `viewsIn` / `materializeView`(如果它不绑业务) / `Workbench` / `useWb` / `Window` / `combineWindow` / `useChrome` / `FarGlyph` + 类型 `PageDef` `AreaDef` `ViewDef` `PageState` `OpenedView` `Chrome` `Side` `Mode` `WindowContribution` `WbApi`。

**依赖白名单**：`react` / `lucide-react` / `@diy-agent/ui-shadcn`。**禁止** `entity-chat` / `chat-core` / `dev-core` / `rpc`（加一条 lint，见 §5 第 3 步）。

**不导出**：任何页面定义、任何地址类型、任何业务组件、`ThemePicker`。

## 4. 为什么不拆成 2~3 个包（逐候选）

| 候选 | 结论 | 理由 |
|---|---|---|
| `workbench-theme`（CSS 变量） | **不拆** | 只有 1 个 921 行 CSS；子路径 `./theme.css` 已隔离。单独发包要两份 package.json / exports / 版本，收益为零 |
| `workbench-pages`（页面注册 + 路由） | **不拆** | diy2 的地址是 `NavAddress`（房间 / 项目 / 设置），属于 entity-chat；壳只需要 page/area/view 三件（已在 `model.ts`）。硬抽一个「通用地址层」会造出第二套路由抽象，而 dev 自己写 20 行 hash 就够了 |
| `workbench-kit`（ListRow / JobCard / ThemePicker 等纯展示件） | **缓一期** | 它们住在 `entity-chat` 里，剥离要改 30+ 处调用点，收益（dev 的观感统一）这一期用不上。dev 先借 `ui-shadcn` 原子 |
| 保留 `workbench-ui`（旧手写 DOM 布局） | **归档** | 与 AreaHost 是两套布局真源；dev 已不 import，`apps/dev/sha.sh` 的构建项已删（本轮） |

一句话：**window / AreaHost / model 三者互相 import，拆开只会立刻再互相依赖**（window 依赖 model 的 `Chrome/Side`，AreaHost 依赖 window 的 `WindowContribution`）。按「一起改、一起发」的粒度分，1 个包是对的。

## 5. 迁移顺序（每步可单独验收）

1. **建包**：搬 4 个文件 + CSS，改 A/B/C 三处；`./sha.sh check` 通过，`ui-shadcn` 是唯一 UI 依赖。
2. **diy2 改消费**：删本地 4 个文件，`App.tsx` / `pages.tsx` 改 import，`title` 改由 `App.tsx` 算好传入。
   验收：切页 / 区域收起 / 最大化 / 尺寸记忆 / 主题切换，五项与迁移前一致（动手前先录一份行为快照，别只凭眼睛）。
3. **锁边界**：包内加一条 lint（oxlint `no-restricted-imports` 禁 `@diy-agent/entity-chat` / `rpc` / `dev-core`），防回退。
4. **dev 接入**：`pkgs/dev-ui` 用它搭两页（`dev-pages` 那条需求），壳里的区域 = 应用详情 / 文件 / 监控。

## 6. 风险

- **A 的副作用**是产品级：区域按钮「切页不跳」是靠固定 `AREA_SLOTS` 实现的。按模板派生后必须提供 `areaSlots` 覆盖口，否则 diy2 观感退化。
- **C 的 fallback** 会让壳体在没有 shadcn 变量的页面里变成白底黑字 —— 这是有意为之（至少看得见），但要在包 README 写清「宿主必须提供 `--background/--foreground/--border` 这一组」。
- diy2 是主仓，抽包要开 worktree（`~/git/diy/diy.worktrees/51-workbench-shell`）；本仓 dev 的改动在 main 上（本仓例外）。
