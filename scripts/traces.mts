// traces.mts —— CLI 入口：本机调用链库（Jaeger v2）的 status / start / stop / open / url。
//
// 生命周期由 dev 自己管：启动 dev 就自动拉起 Jaeger；CLI 用来手动查看 / 干预。
//
// 为什么 CLI 直接复用 dev-core 的 TracesManager：生命周期与 UI 必须是同一份实现，
// 否则「UI 里在跑、CLI 说没跑」这种分叉只会浪费排查时间。
//
// 给 agent 的约定：`./sha.sh traces status --json` 输出稳定 JSON（含 uiUrl / otlpHttpUrl）。

import { join } from "node:path";
import { openPath } from "../pkgs/dev-core/src/actions.js";
import { TracesManager } from "../pkgs/dev-core/src/traces.js";
import type { TracesStatus } from "../pkgs/dev-core/src/shared.js";

const root = join(import.meta.dirname, "..");
const manager = new TracesManager({
    rootDir: join(root, "build", "traces"),
    log: (line) => console.log(line),
});

function usage(): void {
    console.log(`用法：./sha.sh traces <command> [选项]

  status [--json]   状态（running / pid / UI / OTLP 端口），--json 给 agent
  start             启动（人工按停过也能拉起）
  stop              停止（之后 dev 自动拉起不会违背）
  open              打开 Jaeger UI
  url               只打印 UI URL
  otlp              只打印 OTLP HTTP 地址（给 diy2 的 OTEL_EXPORTER_OTLP_ENDPOINT）
`);
}

function flag(name: string): string | undefined {
    const prefix = `--${name}=`;
    const hit = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
    return hit?.slice(prefix.length);
}

function has(name: string): boolean {
    return process.argv.slice(2).includes(`--${name}`);
}

function printStatus(status: TracesStatus): void {
    console.log(`Jaeger：${status.running ? `运行中（pid ${String(status.pid)}）` : "未运行"}`);
    console.log(`  UI   : ${status.uiUrl}`);
    console.log(`  OTLP : http ${status.otlpHttpUrl} / grpc ${status.otlpGrpcUrl}`);
    console.log(`  版本 : ${status.version ?? "（未下载）"}`);
    console.log(`  数据 : ${status.dataDir}`);
    console.log(`  配置 : ${status.configFile}`);
    console.log(`  日志 : ${status.logFile}`);
    if (status.error !== null) console.log(`  错误 : ${status.error}`);
    const sup = status.supervise;
    console.log(
        `  看护 : intent=${sup.intent} restarts=${String(sup.restarts)}/${String(sup.maxAutoRestarts)}` +
            (sup.lastExit === null ? "" : ` lastExit=${sup.lastExit.reason}`),
    );
    if (!status.running) {
        console.log("提示：diy2 要推 span 时把 OTEL_EXPORTER_OTLP_ENDPOINT 设成上面的 OTLP http 地址。");
    }
}

const command = process.argv[2] ?? "status";

try {
    if (command === "status") {
        const status = await manager.status(has("watch"));
        if (has("json")) console.log(JSON.stringify(status));
        else printStatus(status);
    } else if (command === "start") {
        const status = await manager.start({ explicit: true });
        if (has("json")) console.log(JSON.stringify(status));
        else {
            printStatus(status);
            console.log(`\n提示：diy2 推 span → OTEL_EXPORTER_OTLP_ENDPOINT=${status.otlpHttpUrl}`);
        }
    } else if (command === "stop") {
        const status = await manager.stop();
        if (has("json")) console.log(JSON.stringify(status));
        else printStatus(status);
    } else if (command === "open") {
        const status = await manager.status();
        if (!status.running) {
            console.error("Jaeger 没在跑：先 ./sha.sh traces start");
            process.exit(1);
        }
        const result = openPath(status.uiUrl, "finder");
        console.log(result.ok ? `已打开 ${status.uiUrl}` : `打不开：${result.reason}`);
    } else if (command === "url") {
        console.log((await manager.status()).uiUrl);
    } else if (command === "otlp") {
        const endpoint = await manager.otlpEndpointIfRunning();
        if (endpoint === null) {
            console.error("Jaeger 没在跑：先 ./sha.sh traces start");
            process.exit(1);
        }
        console.log(endpoint);
    } else {
        usage();
        process.exit(command === "help" || command === "--help" ? 0 : 1);
    }
} catch (error) {
    console.error(`[traces] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

/** 未用到的参数占位（保持 lint 安静：当将来加 --since 之类再启） */
void flag;
