# 模型配置页提取 + dev 自持模型选择的方案研究

> 状态：草稿（批 3 / u6 + u7 评估产物）· 2026-12-20
> 问题：把 diy2 的「设置 → 模型」配置页提取成公共代码或插件形式，在 dev 安装；
> 并解决 dev 自己 app 的模型选择「存哪儿」的问题（与只读 diy2 `model.yaml` 的关系）。

## 1. 现状盘点（已经有什么、还差什么）

| 层 | 现在在哪 | 能不能通用 |
|---|---|---|
| 读/写引擎 | `pkgs.ts/model/catalog`（`loadCatalog` / `availableProviders` / `saveProvider` / `saveAccount` / `renameAccount` / `removeAccount` / `readDefaultModel` / `saveDefaultModel` / `readVisionModel` / `saveVisionModel`） | **已经是与 diy2 域无关的包**（只认一个 `home` 目录里的 `model.yaml` + `providers.custom.yaml` + `data/models.dev.json`；写走 atomic tmp→rename；key 只进不出） |
| 目录快照拉取 | `pkgs.ts/model/models-dev-snapshot` 的 `refreshSnapshot` / `runtimeSnapshotAge` | 通用（只认 home） |
| 配置页服务端胶水 | `apps/diy2/server/app.ts:212` `modelConfigView()` + `:3126-3260` `models.*`（list / config / refreshSnapshot / save*，`argsOf`/`textArg` 校验 + 每次回整页快照） | 只差一层薄封装：没独立包，焊在 diy2 app.ts |
| 配置页 UI（整页） | `apps/diy2/src/workbench/ModelConfigView.tsx`（**1454 行**）+ `DefaultModelCard.tsx`（121 行） | **还没抽**：直接 import `@diy-agent/entity-chat` 的 `Modal` + `modelConfig`（7 个动词）、`@diy-agent/protocol` 的 `ModelConfigProvider/Snapshot` 类型、`@tanstack/react-form` |
| 配置页 UI（零件） | `@diy-agent/agent-ui-shadcn`：`ModelTable` + `ModelSelectOption`（与聊天页选模型表同一张）、`ModelSelectPanel` / `ModelSelectButton` / `ModelConfigChip` / `SessionModelHead` / `ModelPicker` / `EffortButtons` / `ModelConfigPanel` | 已抽、可通用 |
| dev 插件机制 | Electron：`apps/dev/index.ts` 的 `PluginEntry`（`module`/`load`，归一 `pages` → `PageContribution{id,title,icon,group,methods}`）；web：`dev-server` 的 `/rpc` `page.list` / `page.invoke`（`diy.dev.web`） | 只传**页面身份 + 方法表**；没有 UI 侧插件加载（见 §3） |
| dev UI | `pkgs/dev-ui/src/shell.tsx`：静态一个 `PageDef`（`type:'dev'`）+ 6 个 `defineView`（placement 到 `applications/side/metrics` 三个区）+ `SlotRegistry`（`sidebar`/`detail`） | 页面/视图是硬编码的；要装新页面得改 `shell.tsx` 或补一层视图注册口 |
| dev 自己的模型选择 | 目前**只在 agent-runtime 进程内存**：runtime 的 `modelOverrides`（`model.set` 写入）/ `safe-agent.ts:191` 解析；进程退就失（`u5` 的「内存版」） | 无持久化 |
| 模型配置来源 | `apps/dev/server.ts` 启动时设 `DIY_MODEL_CONFIG=~/.diy2/model.yaml`（只读）；`bot.modelKey=''` → 走 `model.yaml` 的 `defaultModel` | 只读 diy2 配置，不能写 |

## 2. 提取模型配置页：建议怎么切

### 2.1 服务层：把 app.ts 的胶水抽成通用「模型配置服务」

- 抽一个与域无关的 `createModelConfigService({ home, env, modelConfigPath? })`（新包 `@diy-agent/model-config-service`，或并入 `@diy-agent/model-catalog` 的 `config-service.ts`）：
  - `view(): ModelConfigSnapshot`（就是 `modelConfigView` 的搬家：`availableProviders` + `defaultModelKeyOf` + `readVisionModel` + `snapshotAvailable`）
  - `list()`（含 `providers`/`defaultModelKey`/`configured`/`modelConfigPath`/`snapshotMissing`）
  - 7 个写动词（`saveProvider` / `removeProvider` / `saveAccount` / `renameAccount` / `removeAccount` / `saveDefaultModel` / `saveVisionModel`，每个校验参数 → 调 catalog → 回整页快照）
  - `refreshSnapshot()`（`models-dev-snapshot.refreshSnapshot` + `runtimeSnapshotAge`）
  - 这样 diy2 的 `models.*` RPC 与 dev 的 RPC 都只做一层薄路由，`argsOf/textArg` 校验只留一份（进 service 或共享小工具）。
- 契约类型 `ModelConfigSnapshot / ModelConfigProvider / ModelConfigAccount / ModelConfigModel / ModelCostView` 目前住在 `@diy-agent/protocol`（`pkgs.ts/agent/protocol/src/types.ts:1677+`）。新服务/新 UI 包若不想背 diy2 协议大包，可把这组类型搬到 `@diy-agent/model-config-service`（或 `model-catalog`）并让 protocol re-export 兼容旧调用方。**建议搬**：这组类型本来就是模型域的，不该在 diy2 协议里当唯一真源。

### 2.2 UI 层：把 `ModelConfigView` 抽成「props 注入」的组件包

- 新建 `@diy-agent/model-config-ui`（或在 `agent-ui-shadcn` 里加子路径）：
  - `ModelConfigView({ client }: { client: ModelConfigClient })`、`DefaultModelCard({ client }: ...)`
  - `ModelConfigClient` 接口 = entity-chat `modelConfig` 的 7 个动词 + `read`（形状 `ModelConfigSnapshot` 不变）：**不 import `@diy-agent/entity-chat`**
    - `Modal` 改用 `@diy-agent/ui-shadcn` 的 `Dialog` 薄壳（entity-chat 的 `Modal` 本身就是 Dialog 的薄适配，见 `Dialogs.tsx:20`；抽进组件包 20 行即可，或直接用 Dialog）
    - `ModelTable` / `ModelSelectButton` 继续用 `agent-ui-shadcn`（已抽）
    - 依赖加 `@tanstack/react-form`（只有这个表单库没抽，`apps/diy2/package.json:57`）
    - 数据适配器由宿主传：diy2 传 `createDiy2ModelConfigClient(diy2)`（现有 `modelConfig.ts` 几乎原样）；dev 传 dev 自己的实现（见 §4）
  - `useEnterSubmit` 已在 `@diy-agent/agent-ui`（共享）
  - 顺手把 `ModelConfigChip` 已声明但没用的 `defaultModelKey` 接上（上一轮研究结论）。
- 拆分顺序：先搬 `DefaultModelCard`（121 行，依赖少）→ 拆 `ModelConfigView` 的 ProviderDetail/AccountForm/ModelForm 纯子组件 → 整页壳（状态/加载/错误）→ diy2 改 import 复用（行为不变，已有单测/手工回归）→ dev 接入。

### 2.3 要避免的两类坑

- `ModelConfigView` 里**路径是锚在 diy2 的 state**：`snapshot` 来自 `modelConfig.read()`；抽出来后不能留 `useEffect(read)` 里的全局单例，必须 props 注入 client，否则两个 app 各自读不同的 home 会串。
- key 安全边界沿用 catalog：**key 只进不出**（`saveAccount` 回 `chars`，界面永远 `••••`）；新包不得为了「好调试」把 value 打回前端。

## 3. 「插件形式 + 在 dev 安装」怎么落地

dev 现有两层「插件」：

| 层 | 机制 | 缺口 |
|---|---|---|
| 主进程 / server 方法 | `apps/dev/index.ts` 的 `PluginEntry{type:'module', data:{module}}` → workbench 的 `loadPages` 归一 `pages`（`PageContribution{id,title,methods}`）；web 侧 `dev-server` 把它挂到 `/rpc` 的 `diy.dev.web.page.list/invoke` | 只有**页面身份 + 方法表**，没有 UI 内容贡献 |
| UI | `dev-ui` 的 `Shell` 静态写死 `PageDef('dev')` 与 6 个 view；SlotRegistry 只有 `sidebar`/`detail` 两个槽 | 没有「视图/页面插件注册表」，新页面只能改 `shell.tsx` |

落地方案（分两步，先能做、再真插件化）：

1. **第一步（可立即实施，≈静态插件）**：
   - 新包 `pkgs/dev-model-config`：
     - `src/page.ts`：导出 `page: PageContribution = { id:'model-config', title:'模型配置', icon:'M', group:'设置', methods: {...} }`，方法表就是 `createModelConfigService` 的 view/list/7 个写动词（返回整页快照）
     - web：`apps/dev/server.ts` 的 `pages: [...devPage.pages, modelConfigPage]`（自动出现在 `/rpc` 的 `page.list/invoke`）
     - Electron：`apps/dev/index.ts` 的 `plugins` 数组加一条 `{ id:'model-config', type:'module', data:{ module: modelConfigPage } }`
     - UI：`@diy-agent/model-config-ui` 的 `ModelConfigView`；dev-ui 里加一个「模型」页/视图：
       - 最小：在 `shell.tsx` 加一个 view + 一个入口（比如标题栏/导航里一颗「模型」按钮，点击打开一个 dialog 或切 view；`definePage` 只有一页，把它挂到现有页的一个 area 或用 dialog 最省改动）
       - 正规：给 dev-ui 加一个极薄的**视图插件注册表**（`defineDevPlugin({ id, views, slots? })`），`main.tsx` 收集 `plugins` 后传给 `Shell`；`Shell` 的 `defineView` 列表来自 registry，页面/区域布局不写死在 shell.tsx。这样「装插件」= 加包 + `apps/dev/index.ts`/`dev-ui` 各一行注册。
2. **第二步（真插件化，可选）**：
   - dev 侧插件清单文件（如 `<dev-home>/plugins.json` 或 `apps/dev/plugins.ts`）→ 动态 `load` 包；UI 侧按 manifest 动态 import 视图（vite/esbuild 打包期要能解析包名，或运行时 ESM URL）。
   - 不建议一开始上运行时动态加载：dev 是本地工具仓，`npm` workspace + 显式注册已经够；真动态加载会把类型检查/打包期校验全丢掉。
3. **与 diy2 的复用**：diy2 继续在自己的 `pages.tsx` 里直接 import 同一个 `@diy-agent/model-config-ui` + 自己的 `createDiy2ModelConfigClient`（不改 diy2 插件形态）；dev 只是第二个消费者。

## 4. dev 自己 app 的模型选择存哪儿

先把两类数据分开：

| 数据 | 归谁 | 现状 | 建议 |
|---|---|---|---|
| provider / 账号 / key / 模型目录 / defaultModel（`model.yaml`） | 凭据 + 全局目录 | dev 只读 `~/.diy2/model.yaml`（`DIY_MODEL_CONFIG`） | **保持只读**（不在 dev 写 diy2 的 key/配置；dev 的模型配置页若要编辑 key，写 dev 自己的 home，或先只读展示） |
| dev app 自己「用哪个模型 + 推理强度」 | dev 本地偏好 | 只在 agent-runtime 内存 `modelOverrides`（重启即失） | 持久化到 **dev home 下的小 JSON**（不要写 `model.yaml`） |

### 4.1 选择存储：`<dev-home>/agent.json`（或 `model-selection.json`）

- 路径：`startDevServer` 的 `home`（web 缺省 `build/web/home`；Electron 变体 `build/<variant>/home`；`--home` 可覆盖）→ `join(home, 'agent.json')`。**按数据根分实例**，与 diy2 隔离；`dev web` 与 Electron 不共用。
- 形状（先最小）：
  ```json
  { "assistant": { "modelKey": "gh@commandcode/tencent/hy4", "reasoningEffort": "high" } }
  ```
  - 空 / 缺键 = 跟随 `model.yaml` 的 `defaultModel`（不是「没配」）
  - 以后需要多线程再扩 `threads: { [threadId]: {...} }`；单助手先只有 `assistant` 一条
  - 不存 provider/key/目录 —— 那些从只读 `~/.diy2/model.yaml` 现算（`modelHome`/`loadCatalog`）
- 写：用 atomic(tmp→rename)，与 model-catalog 的 `atomic.ts` 同口径；dev-agent RPC 加 unary：
  - `model.get({ threadId })` → `{ stored?: { modelKey?, reasoningEffort? }, defaultModelKey?: string, options }`（或并入 snapshot）
  - `model.set({ threadId, modelKey?, reasoningEffort? })` → 写文件 + 同步 runtime `model.set`（保证当前会话立即生效）
  - 启动时不预加载：每次 snapshot/command 前读文件（文件小，读一次）+ runtime 覆盖；或启动时读一次并 `model.set` 到 runtime（但 runtime 的 `model.set` 不接受 pre-load? 只是 `command`，可在首次命令前发）
- 与 runtime 的解析顺序：`dev app 存储的 modelKey（若在）` → `bot.modelKey('')` → `model.yaml defaultModel`；其中 `modelKey:''` 仍交给 runtime 缺省解析。

### 4.2 如果要让 dev 的「模型配置页」真能改配置（写侧）

有两条路，二选一：

- **A. dev 自持可写配置根（推荐，安全隔离）**：`<dev-home>/model/` 放一份 dev 自己的 `model.yaml` + `providers.custom.yaml` + `data/models.dev.json`；初次可提供「从 diy2 导入（只读源）」按钮（复制 provider/目录，不复制 key 或按需重填）；dev 的 `createModelConfigService` 指向这个 home；agent 的 `modelStoreConfig` 指向它。diy2 配置完全不动。
- **B. 直接编辑 diy2 的 `~/.diy2`（共享配置）**：改一行 `modelConfigPath` 即可，但会破坏「只读 diy2」边界，且与正在跑的 diy2 实例并发写 `model.yaml` 有冲突风险；只在明确裁「dev 就是 diy2 的模型设置入口」时选。

## 5. 推荐实施顺序（下一步）

1. **主仓（开 worktree）**：抽 `@diy-agent/model-config-service`（view/list/refresh/7 写动词）+ 搬 `ModelConfig*` 类型；diy2 `models.*` 改薄壳；单测平移。
2. **主仓 UI 包**：抽 `@diy-agent/model-config-ui`（ModelConfigView/DefaultModelCard，props 注入 `ModelConfigClient`，Modal→Dialog，加 TanStack Form）；diy2 改 import；补 `defaultModelKey` 进 `AgentModelState`（同时解决上一轮「缺省模型显示成第一个选项」问题）。
3. **dev 仓**：`<dev-home>/agent.json` 读写 + dev-agent RPC `model.get/set` + runtime/model 解析顺序；UI 显示「缺省模型」。
4. **dev 仓插件化**：`pkgs/dev-model-config`（page 方法表）+ dev-ui 视图注册口 + `apps/dev/index.ts` / server pages 注册；dev 的模型配置页先用 A（自持根）或先只读展示 + 选择持久化。

## 6. 待决问题（给人拍板）

1. dev 的模型配置页是**只读展示 diy2 的配置**，还是要**能编辑**（能编辑 → 选 A 还是 B）？
2. 选择持久化的粒度：只存 `assistant` 一条（推荐先做），还是要按 threadId 多条？
3. 「插件」目标：先做「包 + 显式注册」（1 天量级）还是必须做运行时装卸载？建议先前者。
4. 上游是否接受把 `ModelConfig*` 类型从 `@diy-agent/protocol` 搬到 model 域包（或让 protocol re-export 兼容）。

## 7. diy2 会话/机器人的模型选择存在哪（sqlite）—— 能不能复用

### 7.1 现状（u11 调研）

- **数据库**：`<home>/diy2.db`（`node:sqlite` 的 `DatabaseSync`，WAL 模式，有 `-wal` / `-shm`；见 `entity-runtime/src/db.ts:1111/1144`）。
- **模型真源在 `agent_bots` 表**（每个任务/项目一个 bot 实例）：
  - 列：`model_key TEXT` / `reasoning_effort TEXT`（均可空；空/null = 跟随数据根 `model.yaml` 的 `defaultModel` / 模型缺省 effort）
  - 读：`readBots()`（`db.ts:1773` 起 `SELECT id, type, domain_id, model_key, color, instructions, reasoning_effort FROM agent_bots`）
  - 写：`store.setBotModel(botId, modelKey, reasoningEffort)`（`db.ts:2645`）：`undefined` = 不动、`null`/空串 = 清掉回缺省、字符串 = 写入；分别 `UPDATE agent_bots SET model_key=?` / `reasoning_effort=?`
  - RPC：`chat.setModel({ botId, modelKey?, reasoningEffort? })`（`apps/diy2/server/app.ts:2869`）→ `setBotModel` → `refreshIdentities()` 让房间成员下一轮用新模型；`chat.bots` / `botRows` 从 `agent_bots` 读出给界面
  - 生效：`TurnEngine` 以 `modelKey: bot.modelKey` 构造（`bot-runtime.ts:2582`），`effectiveModelKey()` = `effectiveModelKeyOf(this.modelKey)`（`turn-engine.ts:709`）→ 空串落到 `model.yaml` 的 `defaultModel`
  - 历史账：`agent_turns.model_key`（每轮结算行）、`agent_turn_requests.model_key`（每步）也存实际生效模型键
  - 另有 `bot_profiles` / `bot_profile_defaults` 的 `model_key`/`reasoning_effort`（类型/角色级默认）；房间（task/project）级 `model_key` 已退役（`db.ts:2377` 注释）。
- **结论**：是的，diy2 的会话模型选择是 sqlite —— 存在 `agent_bots` 两个可空列里（每个 bot 一行），不是 `model.yaml`。

### 7.2 dev 能不能复用

- **不能直接复用 `entity-runtime` 的 sqlite Store**：`Store` 是 diy2 域包（100+ 方法、几十张表、迁移/历史索引/账本），把 dev 拖进去等于把刚拆开的域又背回来；dev 的 agent runtime 用 `AgentStore`（memory / jsonl）而非 sqlite。
- **可复用的是模式**：
  - 一行配置 + 两个可空字段（`modelKey` / `reasoningEffort`），空 = 跟随 `model.yaml` 默认；写入时 `undefined` = 不动、`null`/'' = 清空；
  - 一局结束把实际生效模型键写进轮次记录（`agent_turns.model_key` 的做法）— dev 已把 `stepInfo.modelKey` 落到 step 条目；花费/模型键可从这里追溯。
- **dev 的选择**：只有一个 `assistant`，不需要为它上 sqlite；推荐 `<dev-home>/agent.json`（shape 见 §4.1）。若以后 dev 要多 agent/多线程面 + 历史持久化，再考虑给 `@diy-agent/agent-runtime` 加 sqlite（`node:sqlite`）版 `AgentStore`（store 契约已抽象好）或复用 jsonl store；不建议读 diy2 的 `diy2.db`（跨实例耦合、WAL 并发与 schema 耦合风险）。
- **与配置页的关系**：配置页（`model.yaml` 的 provider/账号/key/目录/defaultModel）和「会话选哪个模型」（sqlite `agent_bots` / dev 的 agent.json）是两层：前者是模型目录 + 凭据，后者只是选择/覆盖。
