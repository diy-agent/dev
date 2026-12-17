# 本机调用链库（Jaeger v2）

dev 管一个本地 Jaeger v2 单机实例：**dev 启动后自动拉起**，接收本机实例推来的 OTLP span（diy2 的 `diy2.turn` 等），提供**瀑布图 / 按 trace_id 检索**的 UI。它不是产品的一部分，只是开发/排查工具。

> 与 diy2 的 `<home>/log/trace/*.jsonl` 是**两份数据、同一来源**：jsonl 是自包含主账（grep 用，见主仓 `apps/diy2/README.md` 的日志地图），Jaeger 是给人看的 UI。diy2 的 span 流同时写两处，停掉 Jaeger 不影响 jsonl。

## 为什么是 Jaeger v2 不是 Tempo

- Jaeger v2 = **单二进制**：自带 UI + OTLP 接收 + `badger`（嵌入式 KV，**不是**独立数据库服务，就是一个目录），一条 `--config` 起完整后端。
- Tempo 的 UI 要靠 Grafana（第二个进程 + 一套配置），对「本机 dev 工具」过重。
- 顺带说明「要不要特殊数据库」：Jaeger 默认 `config.yaml` 用 `memory`（重启即失），要用 badger 持久化只需在 config 里写目录 —— 仍是同一个进程，没有额外服务要装。

## 入口

| 入口 | 说明 |
|---|---|
| dev 启动器「观测 → 调用链」页 | 状态 / 启停 / 打开 Jaeger UI / OTLP 地址；速查见 `docs/observability.md` |
| 自动拉起 | `pkgs/dev-page/src/page.ts`（与 metrics / bugsink 同口径，`dev web` 形态也自动拉）：延后 1.5s 调 `TracesManager.start()`；`DIY_DEV_TRACES=0` 可关 |
| `./sha.sh traces status [--json]` | 状态（running / pid / UI / OTLP 端口 / 自愈）；`--json` 给 agent |
| `./sha.sh traces start` / `stop` | 手动干预（`stop` 之后自动拉起不会违背你） |
| `./sha.sh traces open` | 打开 Jaeger UI |
| `./sha.sh traces url` / `otlp` | 只打印 UI URL / OTLP HTTP 地址（给 `OTEL_EXPORTER_OTLP_ENDPOINT`） |

默认地址（被占用会自动顺延，实际值见 `build/traces/ports.json`）：

- UI：<http://127.0.0.1:16686/search>
- 查询 API：`http://127.0.0.1:16686/api`（服务列表：`/api/v3/services`，取一条：`/api/traces/<traceId>`）
- OTLP 接收：`http://127.0.0.1:4318`（HTTP）/ `127.0.0.1:4317`（gRPC）
- 健康：`http://127.0.0.1:14269/status`

数据 / 二进制 / 配置 / 日志都在本仓 `build/traces/`（被 `.gitignore` 收）：

```
build/traces/
  bin/jaeger                     # pinned v2.23.0（+ .version）
  downloads/                     # 下载缓存（68MB tar.gz）
  data/badger/{keys,values}      # span 存储（ttl 48h）
  config.yaml                    # 由 TracesManager 生成（改这里没用）
  ports.json                     # 实际端口（UI / grpc / http / admin）
  jaeger.pid / jaeger.log
  supervisor.json                # 自愈状态（intent / restarts）
  status.json                    # 最近一次状态（agent 可直接读，不必起 CLI）
```

## diy2 的 span 怎么进来

两条路，**互相独立**：

1. **dev 启动器拉起的实例**：`launchEnv` 自动注入 `OTEL_EXPORTER_OTLP_ENDPOINT=<otlp http>` + `OTEL_SERVICE_NAME=diy2-<launch>`（见 `pkgs/dev-core/src/actions.ts`）。注入是**同步读** `build/traces/{jaeger.pid,ports.json}` 判断的（`readOtlpEndpointSync`）——Jaeger 没在跑就不注入任何 `OTEL_*`，行为与没有 Jaeger 时完全一致。
2. **手工 `./sha.sh lab`**：自己带上
   ```bash
   OTEL_EXPORTER_OTLP_ENDPOINT=$(./sha.sh traces otlp) ./sha.sh lab
   ```

继承来的 `OTEL_*` 一律先清掉再注入（外层 shell 里的一次实验不该污染 dev 拉起的实例）。

## 看什么

- **按服务筛**：service.name 是 `diy2-<launch>`（`launchEnv` 注入）。
- **按 trace 找**：`grep <trace_id> <diy2 home>/log/trace/*.jsonl` 从日志那头翻出 id，粘到 UI 的搜索框。
- span 树（主仓 `pkgs.ts/agent/agent/src/tracing.ts`）：`diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`，另有 `diy2.compact`（压缩）。

## 自愈与边界

- 崩溃自动拉起：1s → 2s → 4s → … 上限 60s，连续 5 次失败后停手等人工（与 VictoriaMetrics 同款）。
- `stop` 是「人工按停」意图（写进 `supervisor.json`）：之后的自动拉起不会违背它。
- 只绑 `127.0.0.1`（UI / OTLP 都是）——本机工具，不是对外服务。
- **Jaeger 自己的指标关掉了**（`telemetry.metrics.level: none`）：它缺省抢 8888 端口，本机常被占，一旦被占就整个起不来（实测 `bind: address already in use` → exit 1）。

## 给 agent

```bash
./sha.sh traces status --json                       # running / uiUrl / otlpHttpUrl / supervise

# 服务列表
curl -s http://127.0.0.1:16686/api/v3/services

# 取一条 trace（JSON：spans[].operationName / duration / tags）
curl -s http://127.0.0.1:16686/api/traces/<traceId>
```
