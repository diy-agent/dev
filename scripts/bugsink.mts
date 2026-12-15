// bugsink.mts —— CLI 入口：本机崩溃收集（Bugsink）的 status / start / stop / open / url。
//
// 生命周期由 dev 管：启动 dev 就自动拉起 Bugsink（与 Jaeger / VictoriaMetrics 一样）；
// CLI 用来手动查看 / 干预。与 UI 共用 dev-core 的 BugsinkManager（同一份实现，不分叉）。
//
// 给 agent 的约定：`./sha.sh bugsink status --json` 输出稳定 JSON。

import { join } from "node:path";
import { openPath } from "../pkgs/dev-core/src/actions.js";
import { BugsinkManager, defaultBugsinkInstallDir } from "../pkgs/dev-core/src/bugsink.js";
import type { BugsinkStatus } from "../pkgs/dev-core/src/shared.js";

const root = join(import.meta.dirname, "..");
const manager = new BugsinkManager({
    rootDir: join(root, "build", "bugsink"),
    installDir: defaultBugsinkInstallDir(),
    log: (line) => console.log(line),
});

function usage(): void {
    console.log(`用法：./sha.sh bugsink <command> [选项]

  status [--json]   状态（running / pid / 地址 / 自愈），--json 给 agent
  start             启动（人工按停过也能拉起）
  stop              停止（之后 dev 自动拉起不会违背）
  open              打开 Bugsink 面板
  url               只打印面板地址
`);
}

function has(name: string): boolean {
    return process.argv.slice(2).includes(`--${name}`);
}

function printStatus(status: BugsinkStatus): void {
    console.log(`Bugsink：${status.running ? `运行中（pid ${String(status.pid ?? "外部")}）` : "未运行"}`);
    console.log(`  面板 : ${status.url}`);
    console.log(`  安装 : ${status.installDir}（venv + app + db，别删）`);
    console.log(`  日志 : ${status.logFile}`);
    if (status.error !== null) console.log(`  错误 : ${status.error}`);
    const sup = status.supervise;
    console.log(
        `  看护 : intent=${sup.intent} restarts=${String(sup.restarts)}/${String(sup.maxAutoRestarts)}` +
            (sup.lastExit === null ? "" : ` lastExit=${sup.lastExit.reason}`),
    );
    if (!status.running) {
        console.log("提示：`./sha.sh bugsink start` 拉起（或起 dev，它会自动拉起）。");
    }
}

const command = process.argv[2] ?? "status";

try {
    if (command === "status") {
        const status = await manager.status();
        if (has("json")) console.log(JSON.stringify(status));
        else printStatus(status);
    } else if (command === "start") {
        const status = await manager.start({ explicit: true });
        if (has("json")) console.log(JSON.stringify(status));
        else printStatus(status);
    } else if (command === "stop") {
        const status = await manager.stop();
        if (has("json")) console.log(JSON.stringify(status));
        else printStatus(status);
    } else if (command === "open") {
        const status = await manager.status();
        if (!status.running) {
            console.error("Bugsink 没在跑：先 ./sha.sh bugsink start");
            process.exit(1);
        }
        const result = openPath(status.url, "finder");
        console.log(result.ok ? `已打开 ${status.url}` : `打不开：${result.reason}`);
    } else if (command === "url") {
        console.log((await manager.status()).url);
    } else {
        usage();
        process.exit(command === "help" || command === "--help" ? 0 : 1);
    }
} catch (error) {
    console.error(`[bugsink] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}
