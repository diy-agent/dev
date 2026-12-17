# 观测怎么看：指标 + 调用链（一页速查）

dev 启动器里有一块「观测」（底部区域，缺省展开），两个页签：

| 页签 | 看什么 | 数据源 |
|---|---|---|
| **指标** | 本机指标库（VictoriaMetrics）状态 / 抓取目标 / 一键打开 vmui 的「diy2 性能总览」 | VictoriaMetrics（`127.0.0.1:8428`） |
| **调用链** | 本机调用链库（Jaeger v2）状态 / 打开 Jaeger UI / OTLP 地址 / 给 agent 的 curl | Jaeger v2（`127.0.0.1:16686`） |

两者都随 dev 启动自动拉起（`DIY_DEV_TRACES=0` / `DIY_DEV_METRICS=0` 可关），详单见
`docs/metrics.md` 与 `docs/traces.md`。

## 指标（VictoriaMetrics）

- **自绘图表面板**：观测→指标页自带 12 块 Recharts 折线图（避开 vmui 预定义 dashboard 写死的 500px 高），
  顶上可选 时间范围 / 实例（全部或单个抓取目标）/ 列数 / 高度。
- **打开 dashboard**：指标页「diy2 性能总览」按钮 → `http://127.0.0.1:8428/vmui/#/dashboards`，
  缺省就是 `diy2-overview.json`（事件循环 lag / 卡顿 / CPU ratio / HTTP & RPC p99 / DB size）。
- **看单个实例**：抓取目标表里「查这个实例」→ 带 `{instance="127.0.0.1:<端口>"}` 的查询链接。
- **CLI**：`./sha.sh metrics status --json` / `query '<PromQL>'` / `open`。
- 没有 `/metrics` 的实例不会进抓取目标（目标表里标红并给原因）。

## 调用链（Jaeger v2）

- dev 拉起的实例自动注入 `OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_SERVICE_NAME=diy2-<launch>`；
  手工 `./sha.sh lab` 需自己带上（见 `docs/traces.md`）。
- Jaeger UI 的 Search 页：**Service 选 `diy2-<launch>`**，按时间范围搜，点开看瀑布。
- **按 trace_id 找**：`grep <trace_id> <diy2 home>/log/trace/*.jsonl` 从 jsonl（自包含主账）翻出 id 再粘回 UI。
- span 树：`diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`，另有 `diy2.compact`
  （定义见主仓 `pkgs.ts/agent/agent/src/tracing.ts`）。
- **CLI**：`./sha.sh traces status --json` / `open` / `otlp`。

## 怎么看「卡顿」

1. 指标页打开「diy2 性能总览」，先看 **事件循环 lag 峰值 / p99** 与 **卡顿 Windows**。
2. 要定位某一次慢：看 **HTTP / RPC p99** 的 route 维度，再到 Jaeger 里按时间点 (或 jsonl 里
   `slow` 日志) 找那一条 trace。`diy2` 日志里的 `[diy2:slow]` 行会直接写调用名与耗时。
3. 前端卡顿/崩溃走 Bugsink（dev 也在管；`docs/bugsink.md`）。

## 边界

- 本机工具，只绑 `127.0.0.1`；指标名 / 标签由应用控制，别加 roomId / botId 这类高基数标签。
- 生产实例（`~/.diy2`）只有重启到带 `/metrics` 的构建后才会被抓取。
