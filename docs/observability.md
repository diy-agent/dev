# 观测怎么看：指标 + 调用链（一页速查）

dev 启动器里有一块「观测」（底部区域，缺省展开），两个页签：

| 页签 | 看什么 | 数据源 |
|---|---|---|
| **指标** | 本机指标库（VictoriaMetrics）状态 / 抓取目标 / 13 块自绘折线图（可调时间范围·实例·列数·高度） | VictoriaMetrics（`127.0.0.1:8428`） |
| **调用链** | 本机调用链库（Jaeger v2）状态 / 打开 Jaeger UI / OTLP 地址 / 给 agent 的 curl | Jaeger v2（`127.0.0.1:16686`） |

两者都随 dev 启动自动拉起（`DIY_DEV_TRACES=0` / `DIY_DEV_METRICS=0` 可关），详单见
`docs/metrics.md` 与 `docs/traces.md`。

## 指标（VictoriaMetrics）

- **自绘图表面板**：观测→指标页自带 13 块 Recharts 折线图（panel 定义：`pkgs/dev-core/dashboards/diy2-overview.json`），
  顶上可选 时间范围（5m–6h）/ 实例（全部或单个抓取目标）/ 列数 / 高度（100–240px）；每 10s 刷新。
- **CLI**：`./sha.sh metrics status --json` / `query '<PromQL>'`。
- 没有 `/metrics` 的实例不会进抓取目标（目标表里标红并给原因）。

## 调用链（先读本机 trace 文件；Jaeger 是可选外送）

- **逻辑**：指标 = diy2 自身 `/metrics`（Prometheus 文本，VM 自己拉）；**trace = diy2 写本地文件**
  （`<home>/log/trace/<日期>.jsonl`，自包含主账）。dev 的「调用链」页**直接读这些文件**
  （与「运转」页同一份 `eventsRows`）——**不需要任何实例配 `OTEL_EXPORTER_OTLP_ENDPOINT`**；
  手工起的 prod / 外部实例同样能看。
- 「调用链」里的「本机 trace」卡片：最近 60 分钟的 trace 列表（时间/实例/根 span/时长/花费）→ 点开看 span 瀑布
  （按 `parentSpanId` 缩进、时长条、token/cost/brief）。
- **Jaeger v2 是可选外送**（OTLP push）：dev 启动器起的 launch 会自动注入 `OTEL_EXPORTER_OTLP_ENDPOINT`
  （+ `OTEL_SERVICE_NAME=diy2-<launch>`）；若 shell 里配了 `LANGFUSE_*`，dev 会改注入 Langfuse 端点/头
  （见 `docs/langfuse-export.md`；想强制走 Jaeger 设 `DIY_DEV_LANGFUSE=0`）。手工起的实例自己带标准 `OTEL_*`。
  Jaeger UI 的 Search 页 Service 选 `diy2-<launch>`；列表里只有 `jaeger`（它自己）也算正常。
- **按 trace_id 找**：`grep <trace_id> <diy2 home>/log/trace/*.jsonl`。
- span 树：`diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`，另有 `diy2.compact`
  （定义见主仓 `pkgs.ts/agent/agent/src/tracing.ts`）。
- **CLI**：`./sha.sh traces status --json` / `open` / `otlp`。

## 运转（Perspective：跨实例事件流分析）

- 观测区域的第三个 tab：**运转**（指标 / 调用链 / 运转）。用 [FINOS Perspective](https://perspective.finos.org/) 做实时的表 + 图分析。
  数据源是 dev 主进程的 `events.rows` RPC：读每个实例 home 的 `log/trace/*.jsonl`（按字节增量读，
  本地文件只读，不上传）；页面 2s 轮询（可关掉实时）→ `table.replace(rows)` 原地刷新。
- **一行 = 一个 span**：列有 `instance` / `kind`（llm / tool / step / turn / compact / rpc / other）/ `span` /
  `model` / `provider` / `inputTokens` / `outputTokens` / `cost`（USD）/ `ttfbMs` / `durationMs` /
  `tool` / `brief`（工具一句话摘要）/ `status` / `chatId` / `turnId` / `requestBytes` / `ts` / `time`。
- **一键预设**（图表行）：表格 / 花费·按实例 / 花费·随时间（`minute` 分桶）/ token·按模型 /
  花费·模型×时间 / 耗时·按工具 / 耗时·随时间；首开默认「花费·随时间」。摘要行实时显示总花费、输入/输出 token、
  llm / 工具数与最慢一项；右上角凸轮切任意插件（Y Bar / X/Y Line / Heatmap…）。
- **钻取**：点图表柱子或表格行（`perspective-click`）→ 右侧面板显示选中维度、命中行汇总（花费 / token）
  与最慢几条 / 同 trace 的 span 序列；可一钮「视图只看这些维度」把 filter 套到当前视图，清过滤 / 关闭。
- **其它用法**：点右上角齿轮/图表图标切插件（Table = 数据表；Y Bar / X Bar / X/Y Line / X/Y Scatter / Heatmap 等）；
  左侧「筛选」把 `instance` / `kind` / `model` / `status` 一选，下面「分组」拖 `instance` / `model` / `kind`，
  度量拖 `cost` / `inputTokens` / `durationMs` 求和求均。透视配置会存到 localStorage（下次打开还在）。
  窗口下拉选 15/30/60/240 分钟；`limit` 缺省 5000 行（超出时顶部会写「已截断」）。
- **数据从哪里来**：`diy2` 的 OTel span（`diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`），
  字段名见 `pkgs/dev-core/src/events.ts::activityRowOf`。
- **分析视图（金融式时序）**：第二行切到「分析视图（金融式时序）」（Recharts，现算 row），八个方法论 view：
  · 趋势·均线·异常带（分钟值 + MA(5) + μ+2σ 标红）· 累计 burn rate（累计曲线 + 线性趋势斜率）·
  环比（前半 vs 后半，按实例）· 构成堆叠（按 model）· Pareto 80/20（model 排名 + 累计占比）·
  分位 P50/P90/P99（llm 按 model）· 性价比 $/Mtok · 散点（inputTokens × durationMs）；
  度量可切 花费($)/tokens/耗时(ms)；点柱子/条形把 minute / instance / model 挂到钻取面板。
- **为什么不用 VM**：VM 只有聚合指标（P99 / 计数），没有「这一次请求是哪个 model、多少 token、多少钱」；
  请求级明细只在 trace jsonl 里。

## 分析（跨实例花费与模型视角，u46）

- 观测区域的第四个 tab：**分析**（`pkgs/dev-ui/src/analysis.tsx`，Observable Plot —— 选型见 `docs/chart-lib-selection.md`）。
  数据源同「运转」：`events.rows`（`ActivityRow`），2s 轮询。问「花费有没有异常、哪个服务商 model 贵/慢/出事、在哪个实例」。
- **链路**：时序图（每分钟 × 实例花费折线）→ **拖选时间窗**（左右边可拖、窗内可平移；单击空白清窗）→
  下面三张图只算窗内（再叠实例过滤）：
  · **花费构成 · 按 model**（柱可点 → 只看这个 model）；
  · **散点 · 输入 tokens × 单次花费**（对数纵轴，点选一行 → 右下行详情：时间 / 实例 / model / provider / cost / tokens / ttfb / brief …）；
  · **归因流向 · provider → model**（手写 SVG 带宽流，点带/节点过滤 model）；
  · 没有选中行时列「最贵 6 条」。
- **模型特点 view**（顶部切换）：按 model 汇总 —— 次数 / 花费 / $/Mtok / 输入·输出 tokens /
  耗时 P50·P90 / 错误数（status 非 ok/unset）/ 实例分布；点一行按该 model 过滤，下面列该 model 的实例分布 + 最贵行。
- 顶部还有：窗口（15/30/60/240 分钟）、实时开关、实例过滤按钮（全部 / 各实例）、已选 model 的清除。
- **读法**：散点右上方的离群点 = 单次很贵请求（点开看 inputTokens / model）；构成/流向里占比异常 = 某 model 在吃钱；
  模型特点里 $/Mtok 高或 P90 慢 = 服务商 model 特点问题；错误列 > 0 = 请求失败。

## 怎么看「卡顿」

1. 观测→指标页先看 **事件循环 lag 峰值 / p99** 与 **卡顿 Windows**（选实例可以只看那一台）。
2. 要定位某一次慢：看 **HTTP / RPC p99** 的 route 维度，再到 Jaeger 里按时间点 (或 jsonl 里
   `slow` 日志) 找那一条 trace。`diy2` 日志里的 `[diy2:slow]` 行会直接写调用名与耗时。
3. 前端卡顿/崩溃走 Bugsink（dev 也在管；`docs/bugsink.md`）。

### 快速调查：卡顿 / 慢（agent 按这个顺序走）

1. **一句话结论**：`diy2 ops health`（或 `curl -s http://127.0.0.1:5192/api/health`，按实例端口换）——
   `verdict` + 逐条 `checks`（`what` / `detail` / `hint`）。先看有没有 `maintenance` / `restarts` / `slow_span` / `db` / `lag`。
2. **三类成因**（对号入座）：
   - **本进程在算 vs 被饿死**：`diy2_event_loop_cpu_ratio`（≥0.5 = 本进程算；≈0 = 没抢到 CPU）与
     `diy2_event_loop_blocked_total{verdict="starved"}` 的增量；在 VM 里 `./sha.sh metrics query 'diy2_event_loop_cpu_ratio'`。
     机器 sleep / resume 也会被记成假 lag（`cpuRatio=0%`，时间长得离谱）。
   - **系统维护任务耗时**（#136 调度器，生活里看「设置 → 维护任务」页 / RPC `maintenance.list` 的 `lastRun` / `recentRuns`）：
     `diy2_maintenance_job_duration_seconds{job=...}` / `_max_duration_seconds` / `_last_run_timestamp_seconds` /
     `diy2_maintenance_job_last_ok` / `diy2_maintenance_job_runs_recent{job,result}`（job：`retention-content-sweep` /
     `debug-log-prune` / `content-store-evict`）。观测→指标页最后一栏「系统维护任务耗时」；`/api/health` 里有
     `maintenance` check（进程内任务 ≥1s warn / ≥5s bad / 失败 warn，**不看 uptime**，所以刚启动那一下也会报；
     cancelled 不算故障；子进程任务 `retention-content-sweep` **只看失败，耗时不报 health**——它不占主循环）。
     启动卡顿多半是它：`retention-content-sweep` 在 660MB 库上实测 14.8s（#136 已把它延后 2 分钟 + 挪进子进程；
     主进程日志看「维护任务完成/失败：<标题>」）。
   - **慢调用**：`/api/health` 的 `slowest`（带 `brief` 摘要）或调用链页 / `~/.diy2/log/trace/<日期>.jsonl` 里搜 `traceId`；
     `diy2.llm.request` 慢归 `llm_wait`（上游等模型，不算本机）。
3. **日志**：`<home>/log/app/<日期>.log`（JSON 行）搜 `diy2:lag` / `diy2:boot` / `diy2:slow`。
   `[diy2:boot] 装配完成 total=… | 各 stage` 那行会直接写 `启动卡顿主因：<stage>`。
4. **指标（VM）**：`./sha.sh metrics query '<PromQL>'`；没有 VM 的实例就直接 `curl <host>:<port>/metrics`。
5. **前端卡顿 / 崩溃**走 Bugsink（`docs/bugsink.md`）。

## 边界

- 本机工具，只绑 `127.0.0.1`；指标名 / 标签由应用控制，别加 roomId / botId 这类高基数标签。
- 生产实例（`~/.diy2`）只有重启到带 `/metrics` 的构建后才会被抓取。
