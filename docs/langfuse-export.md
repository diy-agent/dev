# diy → Langfuse（外部外送归 dev）

> 2026-12-24：Langfuse/Bugsink 等外部服务从主 app 移出（主 app 只写标准 OTel：
> 本地 `log/app/*.log`、`log/trace/*.jsonl` + 标准 `OTEL_EXPORTER_OTLP_*` 外送）。
> 具体用哪个外部后端、凭证怎么拼，由 dev（本仓）负责。

## 怎么开

在启动 dev 实例的那个 shell 里给 Langfuse 官方那套变量（dev 启动器会翻译成标准 OTel 变量）：

```bash
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_BASE_URL=https://jp.cloud.langfuse.com   # LANGFUSE_HOST 也认
./sha.sh dev ...   # 或 dev 启动器页面起的实例
```

或者写到 `<dev 设备目录>/langfuse.json`（`~/.diy2/langfuse.json`，形状同旧主 app 那份）：

```json
{ "publicKey": "pk-lf-…", "secretKey": "sk-lf-…", "host": "https://jp.cloud.langfuse.com" }
```

dev 的 `launchEnv` 会注入：

| 变量 | 值 |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `<host>/api/public/otel`（主 app 按信号补 `/v1/traces` / `/v1/logs`） |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Basic <base64(pk:sk)>,x-langfuse-ingestion-version=4` |
| `OTEL_SERVICE_NAME` | `diy2-<launch>`（或显式给的值） |

优先级：Langfuse 配了就用 Langfuse；否则用 Jaeger 的 OTLP 端点（dev 自动注入）。想强制走 Jaeger 设
`DIY_DEV_LANGFUSE=0`。主 app 不再有 Langfuse 专属代码、spool/熔断、`diy traces replay` / `sync-models`；
上报失败只由 OTel SDK 自身处理（不写 spool、不在服务处展示状态）。

## 手动启动（不经 dev）时

自己按标准 OTel 变量给（等价于上面 dev 注入的两个变量）：
`OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>/api/public/otel` +
`OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic …,x-langfuse-ingestion-version=4"`。

## 排障

- 确认注入：被 dev 拉起的实例启动日志里会有 `调用链已开 { otlp: … }` / `应用日志外送已开 { otlp: … }`。
- 旧主仓的 `docs/langfuse-export.md` 已迁到本文件；`~/.diy/langfuse.json` 与 `~/.diy/log/trace/spool` 已清理。
