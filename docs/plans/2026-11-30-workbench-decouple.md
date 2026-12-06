# workbench 组件库拆解清单：纯 UI 与业务依赖

> 档位：**草稿**（工作区，未进 main 索引）。2026-11-30 · 房间 51 · 配套 `web-first-survey.md`。
> 用途：逐文件判「原样复用 / 剥离业务后复用 / 不适合复用（另建）」，并列出缺口。

> **落地状态（2026-12-01 更新）**：本文的判定已落成代码 —— 见 `workbench-split.md` 的落地状态段。
> `workbench-ui` 已归档到主仓 `archive/pkgs/workbench-ui`，`apps/dev/sha.sh` 的构建项已删（随 ##531 web 形态）。
> **判据三条**（只看这三条，不看名字）：
> ① 是否 import `entity-chat` 的 store / hooks；② props 里有没有数据入口（能受控）；③ 是否带 diy2 的业务词表（room / bot / 任务地址）。

## 1. diy2 的新壳（`apps/diy2/src/workbench/`，共 5373 行）

| 文件 | 行数 | 判定 | 依据 / 动作 |
|---|---|---|---|
| `window.tsx` | 237 | **原样复用** | 头注自述「不认识任何业务」，import 只有 react / lucide-react / `glyphs` / `model`。整份可搬 |
| `model.ts`（page/area/view 模型 + chrome 偏好） | 336 | **原样复用** | 头注明写「不带任何布局引擎依赖」；定义的是 PageDef / ViewDef / PageState 这些**壳自己的概念**，只有 storage 键带 `workbench:` 前缀（无业务词表） |
| `glyphs.tsx` | 31 | **原样复用** | 纯图标 |
| `AreaHost.tsx` | 897 | **剥离 1 处后复用** | 唯一耦合：`:38 import { roomTitle, useSelectedRoom }`，只用于区域标题显示房间名 ⇒ 改成宿主传入 `titleOf(scope)`（约 5 行接口） |
| `App.tsx` | 340 | 留在 app | 装配导航 + 页 + 弹窗，import 一圈 entity-chat hooks |
| `pages.tsx` | 533 | 留在 app | 页面定义（项目/任务/设置/状态/用量） |
| `global.tsx` | 120 | 留在 app | 标题栏右上那颗全局按钮 + 房间状态 chips |
| `settings.ts` / `status.ts` / `usage.ts` | 79/39/33 | 留在 app | 页面注册（`registerPage` / `addressOf`，业务地址） |
| `ConversationAreaBar.tsx` | 26 | 留在 app | 对话区那一行（RoomMenu / SurfaceTabs） |
| `BotProfilesView.tsx` / `ModelConfigView.tsx` / `DefaultModelCard.tsx` | 435/1550/64 | 留在 app | 模型与 role 配置页（业务） |
| `MigrationScreen.tsx` | 392 | 留在 app | diy2 的库迁移屏（业务） |
| `workbench.css` | — | **需提炼成主题包** | 与 `index.css`、`ui-shadcn/styles.css` 三处变量，见 §4 缺口 3 |

**可提炼净量**：window 237 + AreaHost 897 + glyphs 31 + model 的一半 ≈ **1100 行零业务 UI**。

## 2. entity-chat 的导出部件（dev 可能想用的）

| 组件 | 判定 | 依据 |
|---|---|---|
| `ListRow` | **原样复用** | props 全是 `leading/title/meta/trailing/active/onSelect/indent/expanded`，零 store |
| `JobCard` | **原样复用** | 只吃 `view: JobView` + `live`；但 `JobView` 类型来自 `chat-core`（类型依赖可接受） |
| `Dialogs` / `Modal` | **剥离后复用** | 已受控（room 从 props / context 进），但 `DIR_SUGGESTIONS` + `roomTitle` 是业务词表 ⇒ 参数化后可用 |
| `ModelPicker` / `ModelSelectPanel` / `EffortButtons` | 不适合复用（dev 不需要） | 自订阅 `useDefaultModelKey` / `useProviders` |
| `Sidebar` | **不适合复用（另建）** | 外观受控（`open` + 全回调），但数据源是 `useNavSources()` + `useAddress()`，地址语义是「项目/任务」；dev 的导航是「页面切换」⇒ 另建 20 行 nav 即可 |
| `TaskPanel` / `JobsChip` / `RoomStatusChips` / `ActiveGlyphs` | 留在 diy2 | 自订阅 `useRooms` / `useActiveJobs` / `useRoomStatusCounts` |
| `UnitBoardView` | **剥离后复用**（可选） | props 已受控（`room` + `onOpenUnit`），但 `room` 是业务对象、内部还有右栏展开状态；dev 的「应用矩阵」若要用得先把 `room` 换成一个扁平 `rows` 入参 |
| `ui-shadcn` 22 个原子 | **原样复用** | 纯展示，props 进 DOM 出（`index.ts` 头注已定这条规矩） |

## 3. 主仓的 workbench 系包

| 包 | 判定 | 理由 |
|---|---|---|
| `workbench`（Electron 主进程壳） | **保留**，只 main 用 | 窗口 / 单实例 / CDP 仍然要；`page:invoke` 那套在 web 形态下会变成死代码（见 survey §2.1） |
| `workbench-ui`（手写 DOM 布局） | **建议归档** | 与 AreaHost 是两套布局真源；dev 已不 import，却仍在 `apps/dev/sha.sh:116` 构建 |
| `workbench-plugin`（插件契约） | 暂不动 | dev 只有一页，用不上 manifest |
| `workbench-dock`（区域树引擎） | 暂不动 | 是路线 B 的引擎；选 A 就不引入 |
| `ui-kit` | 不可用（dev 侧） | solid-js 栈，dev 是 React |

## 4. 缺口（「存在一定的不足」落成可执行清单）

1. **壳不是包** —— 1100 行零业务 UI 住在 app 里。→ 建 `@diy-agent/workbench-app`（或按裁决落到别处），diy2 改为消费。
2. **两套布局真源** —— `workbench-ui` 与 `AreaHost` 并存。→ 归档前者，删 `apps/dev/sha.sh` 的构建项。
3. **主题不成包** —— 三个 css 各自成文。→ 提炼 `workbench-theme`（或让 `ui-shadcn/styles.css` 吃下 wb 变量）。
4. **地址/页面注册绑死业务** —— `address.ts` / `navigate` / `registerPage` 是「项目/任务」语义；dev 需要「哪个页面 + 选中哪个对象」这层。→ 壳包里给一层最小的 `page registry + hash 路由`（不进 entity-chat）。
5. **复合组件没有数据入口** —— `Sidebar` / `TaskPanel` / `JobsChip` 自订阅 store。→ 本轮不为 dev 改造；dev 需要的能力用 `ui-shadcn` + `ListRow` 自建。
6. **无「矩阵/多列树表」通用件** —— dev 的应用页是 worktree × launch 的矩阵（`app.tsx:158 buildTree`）。→ 用 `ui-shadcn` 的 `Table` + `ListRow` 组合，不新造。

## 5. dev 现有 UI 能力 → 组件映射（重建时按这张表落）

| dev 现状 | 行数 | 换成 |
|---|---|---|
| `chrome.tsx` TitleBar（页面导航 + 实例名 + 通知徽标） | 160 | 壳包 `Window`（贡献式）+ `ui-shadcn` `Badge` / `DropdownMenu` |
| `chrome.tsx` StatusBar（在跑数 / 输出状态） | — | `Window` 底部贡献位 或 `AreaHost` 的 bottom 槽 |
| `app.tsx` Sidebar（worktree / app 树） | ~150 | `ui-shadcn` + `ListRow`（`indent` / `expanded` 已经有了） |
| `app.tsx` 卡片（Card / KV / ActionBar / LogCard…） | ~490 | `ui-shadcn` `Card` / `Separator` / `ScrollArea` + 少量自写 |
| `app.tsx` `useSplitWidth`（拖宽 + `dev.splitWidth`） | ~22 | 壳包 `AreaHost` 的 `Resizer`（尺寸已进快照） |
| `files.tsx` / `worktrees.tsx` / `metrics.tsx` / `ref.tsx` / `devtools.tsx` | 211/231/290/188/42 | 保留业务逻辑，外壳换组件 |

## 6. 剥离动作（每处一句话，执行时照做）

1. `AreaHost.tsx:38` 删 `roomTitle, useSelectedRoom`，换 `titleOf: (scope) => string`（宿主注入）。
2. `model.ts` 整体进壳包（page/area/view 是壳的概念，不是 diy2 业务）；只把 storage 键名参数化。
3. 壳包导出面只留：`Window` / `AreaHost` / `Resizer` / `chrome-prefs` / 类型；**不导出任何页面定义**。
4. 壳包里禁 `import '@diy-agent/entity-chat'`（加一条 lint/knip 约束，防回退）。
5. 主题三合一：`index.css` / `workbench.css` 的变量并进主题包，app 只 `import`。
