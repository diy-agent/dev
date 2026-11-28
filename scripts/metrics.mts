// metrics.mts —— CLI 入口：本机指标库（VictoriaMetrics）的 status / targets / query / open。
//
// 生命周期由 dev 自己管：启动 dev 就自动拉起 VM；CLI 不再需要 `start` / `stop`。
//
// 为什么 CLI 直接复用 dev-core 的 MetricsManager：生命周期与 UI 必须是同一份实现，
// 否则「UI 里在跑、CLI 说没跑」这种分叉只会浪费排查时间。
//
// 给 agent 的约定：`./sha.sh metrics status --json` 输出稳定 JSON（含 apiUrl / vmuiUrl / targets）。

import { join } from "node:path";
import { openPath } from "../pkgs/dev-core/src/actions.js";
import { readRecords, registryDir } from "../pkgs/dev-core/src/instances.js";
import { MetricsManager, targetsOfRecords } from "../pkgs/dev-core/src/metrics.js";
import type { MetricsStatus } from "../pkgs/dev-core/src/shared.js";

const root = join(import.meta.dirname, "..");
const manager = new MetricsManager({
    rootDir: join(root, "build", "metrics"),
    log: (line) => console.log(line),
});

function usage(): void {
    console.log(`用法：./sha.sh metrics <command> [选项]

  status [--json]       状态（running / URLs / 目标），--json 给 agent
  targets [--json]      只列抓取目标
  open                  打开 vmui
  query <PromQL> [--start=...] [--end=...] [--step=15s]
                        查 PromQL（即时查询会自动带 time；VM 不带 time 会返回空）
  url                  只打印 vmui URL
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

function printStatus(status: MetricsStatus): void {
    console.log(`VictoriaMetrics：${status.running ? `运行中（pid ${String(status.pid)}）` : "未运行"}`);
    console.log(`  base : ${status.baseUrl}`);
    console.log(`  vmui : ${status.vmuiUrl}`);
    console.log(`  api  : ${status.apiUrl}`);
    console.log(
        `  版本 : ${status.version ?? "（未下载）"}  retention=${status.retention}  scrape=${status.scrapeInterval}`,
    );
    console.log(`  数据 : ${status.dataDir}`);
    console.log(`  日志 : ${status.logFile}`);
    if (status.error !== null) console.log(`  错误 : ${status.error}`);
    console.log(
        `目标（${String(status.targets.filter((t) => t.available).length)}/${String(status.targets.length)} 可用）：`,
    );
    if (status.targets.length === 0) console.log("  （无 —— 实例需要先暴露 GET /metrics）");
    for (const target of status.targets) {
        console.log(
            `  ${target.available ? "●" : "○"} ${target.name}  127.0.0.1:${String(target.port)}` +
                (target.available ? "" : `  ← ${target.error ?? "不可用"}`),
        );
    }
    console.log("agent：");
    console.log(`  ${status.agent.mcpEnv}`);
    console.log(`  ${status.agent.queryExample}`);
}

async function syncFromRegistry(): Promise<void> {
    await manager.syncTargets(targetsOfRecords(readRecords(registryDir())));
}

async function main(): Promise<void> {
    const [, , command = "status", ...rest] = process.argv;
    const positional = rest.filter((arg) => !arg.startsWith("--"));

    switch (command) {
        case "status": {
            await syncFromRegistry();
            const status = await manager.status();
            if (has("json")) console.log(JSON.stringify(status, null, 2));
            else printStatus(status);
            return;
        }
        case "targets": {
            await syncFromRegistry();
            const status = await manager.status();
            if (has("json")) console.log(JSON.stringify(status.targets, null, 2));
            else {
                for (const target of status.targets) {
                    console.log(
                        `${target.available ? "●" : "○"} ${target.name}  127.0.0.1:${String(target.port)}` +
                            (target.available ? "" : `  ← ${target.error ?? "不可用"}`),
                    );
                }
            }
            return;
        }
        case "open": {
            const status = await manager.status();
            const result = openPath(status.vmuiUrl, "finder");
            console.log(result.ok ? status.vmuiUrl : `打开失败：${result.reason}`);
            return;
        }
        case "url": {
            const status = await manager.status();
            console.log(status.vmuiUrl);
            return;
        }
        case "query": {
            const expr = positional[0];
            if (expr === undefined || expr === "") {
                usage();
                process.exitCode = 2;
                return;
            }
            const result = await manager.query({
                expr,
                start: flag("start"),
                end: flag("end"),
                step: flag("step"),
            });
            console.log(JSON.stringify(result, null, 2));
            return;
        }
        default:
            usage();
            process.exitCode = 2;
    }
}

await main();
