# 本机指标库（VictoriaMetrics）

dev 管一个本地 VictoriaMetrics 单机实例：**dev 启动后自动拉起**，抓取本机在跑实例的 `GET /metrics`，提供 vmui 查询界面和 Prometheus 兼容 API。它不是产品的一部分，只是开发/排查工具。

## 入口

| 入口 | 说明 |
|---|---|
| dev 启动器「观测 → 指标」页 | 默认在跑；手动停止/重启 / 打开 vmui / 「diy2 性能总览」dashboard / VM 自身 `/metrics` / 日志 / 数据目录 / 抓取目标 / agent 配置（速查见 `docs/observability.md`） |
| `./sha.sh link` | 把 `dev` bin link 到全局；之后任意目录 `dev` 启动（自动拉起 VM） |
| `./sha.sh metrics status [--json]` | 状态 + 目标；`--json` 给 agent / 脚本 |
| `./sha.sh metrics targets` | 只列抓取目标 |
| `./sha.sh metrics open` | 打开 vmui |
| `./sha.sh metrics query '<PromQL>'` | 即时查询；区间用 `--start=... --end=... --step=15s` |
| `./sha.sh metrics url` | 只打印 vmui URL |

默认地址：

- vmui：<http://127.0.0.1:8428/vmui/>
- API：`http://127.0.0.1:8428/api/v1`
- VM 自身指标：`http://127.0.0.1:8428/metrics`

数据 / 二进制 / 日志 / scrape 配置都在本仓 `build/metrics/`（被 `.gitignore` 收）：

```
build/metrics/
  bin/victoria-metrics           # pinned v1.157.0（+ .version）
  downloads/                     # 下载缓存
  data/                          # TSDB（retention 3d）
  scrape.yml                     # file_sd 配置
  targets.json                   # dev 每次快照自动重写
  victoria-metrics.log
  victoria-metrics.pid / port
  status.json                    # 最近一次状态（agent 可直接读，不必起 CLI）
```

## 抓取目标的前提

实例必须暴露 Prometheus 文本格式的 `GET /metrics`。dev 每次拉取快照时探测已知端口：

- 探测成功过 ⇒ 永久保留在 `targets.json`（实例卡住导致超时时**不会**被踢出，否则越卡越看不见）
- 从没成功过 ⇒ 不写入，UI 显示具体原因（404 / 不是 Prometheus 文本 / fetch failed）
- 只抓 `127.0.0.1` 上、注册表里存在的实例端口

diy2 的第一版导出在 `apps/diy2/server/prom-metrics.ts`（事件循环 lag / cpuRatio / blocked & stalls、load、RSS、进程 CPU）。更多指标按 `diy/docs/plans/2026-11-28-observability-metrics-export.md` 补。

## 给 agent

```bash
# 稳定 JSON：URL + 目标 + agent 配置
./sha.sh metrics status --json

# 即时查询（VM 必须带 time；CLI 已处理）
./sha.sh metrics query 'sum by (verdict) (increase(diy2_event_loop_blocked_total[10m]))'

# 直接打 API
curl -sG http://127.0.0.1:8428/api/v1/query \
  --data-urlencode 'query=up' \
  --data-urlencode "time=$(date +%s)"
```

接 Prometheus MCP（[official](https://github.com/prometheus/prometheus-mcp)）时：

```bash
PROM_MCP_PROMETHEUS_URL=http://127.0.0.1:8428 \
PROM_MCP_PROMETHEUS_BACKEND_TYPE=victoriametrics \
prometheus-mcp --mcp.transport=http
```

dev 的「监控」页会展示同一串环境变量，可直接复制。

## 为什么有这些 flag

- `-search.latencyOffset=0s`：VM 缺省把「现在」回退 30s，本机 5s 抓取时会显得「刚采的点查不到」；dev 设 0。
- `-promscrape.fileSDCheckInterval=5s`：`targets.json` 改了 5s 内生效，不用重启 VM。
- `-retentionPeriod=3d`：本地 dev 够用；想回看更久改 `MetricsManagerOptions.retention`。

## 常见问题

| 现象 | 查法 |
|---|---|
| 目标一直不可用 | `curl -s 127.0.0.1:<实例端口>/metrics \| head`；404 说明该实例还没接 `/metrics` |
| 查询结果为空 | 确认带了 `time`；再看 `up{instance="127.0.0.1:<端口>"}` |
| VM 起不来 | 看 `build/metrics/victoria-metrics.log`；端口被占会自动顺延，端口记录在 `build/metrics/port`；界面可手动「启动」 |
| 想换 pinned 版本 | 改 `pkgs/dev-core/src/metrics.ts` 的 `VM_VERSION`，删 `build/metrics/bin` 后重启 dev |

## 边界

- dev 启动即自动拉起 VM；关掉 dev 后 VM 仍在跑（agent 还能查）。要停只能在「监控」页点停止（没有 CLI stop）；手动重启 dev 会复用同一个 VM。
- 不存任何用户数据；指标名 / 标签由应用自己控制，避免 roomId / botId 这类高基数标签。
- 生产实例（`~/.diy2`）只有在重启到带 `/metrics` 的构建后才会被抓取；旧进程不会被 dev 改动。
