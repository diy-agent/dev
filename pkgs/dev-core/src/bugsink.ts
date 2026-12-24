// bugsink.ts —— 本机崩溃收集（Bugsink，Sentry 兼容）的生命周期管理。
//
// 与 traces.ts / metrics.ts 同一个骨架：启停 + 健康探测 + 自愈 + status.json/supervisor.json。
// 差别只有一处：它不是可下载的二进制，而是一个 Python venv + Django 应用（安装目录固定，
// 由选项给，缺省 ~/.diy2/monitor/bugsink）。**安装目录里的 app/（db.sqlite3 等）别删**。
//
// 2026-12-24：主 app 里的 DSN 注入/前端监控已移出；Bugsink 完全归 dev 本机工具。
//
// 为什么搬来 dev（#101，用户 2026-12-15）：
//   · 它本来就是 dev 机的本地工具（跟 Jaeger、VictoriaMetrics 同一层）；
//   · 留在 diy2 的「受管服务」里时，venv 解释器指针一断（mise 换 python 路径）就每 5s 崩一次，
//     还把「已停止自愈」的通知刷成了长文；
//   · dev 启动即拉起（和 Jaeger / VM 一样），进程是独立会话（dev 退了它照样收崩溃）。
//
// 自愈（照抄 TracesManager）：意外退出 → 指数退避重起（1s → 2s → … 上限 60s），
// 连续失败 MAX_AUTO_RESTARTS 次就停手等人工（`./sha.sh bugsink start` / 界面点启动）；
// 人工 `stop` 记进 supervisor.json 的 intent=stopped，此后自动拉起不违背它。

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { isPidAlive } from "./instances.js";
import type { BugsinkStatus } from "./shared.js";

const execFileAsync = promisify(execFile);

/** 缺省端口（Bugsink 面板 + Sentry 上报端同端口） */
export const DEFAULT_BUGSINK_PORT = 8765;

/** 缺省安装目录（venv + app + db 都在下面；设备级一份） */
export function defaultBugsinkInstallDir(): string {
    return join(homedir(), ".diy2", "monitor", "bugsink");
}

/** 自愈：连续自动重启上限（超过就停手等人工） */
const MAX_AUTO_RESTARTS = 5;
/** 自愈：稳定运行多久后把重启计数归零 */
const STABLE_AFTER_MS = 60_000;
/** 起服务等健康的默认上限（毫秒） */
const DEFAULT_START_TIMEOUT_MS = 30_000;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 第 n 次自动重启前等多久：1s → 2s → 4s → … 上限 60s */
export function bugsinkRestartDelayMs(restarts: number): number {
    const n = Math.max(1, restarts);
    return Math.min(1000 * 2 ** (n - 1), 60_000);
}

/**
 * 从 `bugsink-manage` 的 shebang 里取解释器路径。
 *
 * 为什么需要：venv 里的脚本第一行是 `#!<venv>/bin/python3`，而那个 `python3` 是
 * 创建时指向某个绝对路径的软链。软链一断（升级/清理把那个解释器删了），spawn 报的是
 * **脚本 ENOENT**（看起来像脚本没了，实际是解释器没了）—— 先看 shebang 才定位得到。
 */
export function shebangInterpreter(scriptText: string): string | null {
    const first = scriptText.split("\n", 1)[0] ?? "";
    if (!first.startsWith("#!")) return null;
    const rest = first.slice(2).trim();
    return rest === "" ? null : rest.split(/\s+/)[0] ?? null;
}

/** 面板健康判据：GET `/` 回 2xx/3xx（Django 未登录会 302 去登录页，那也是活的） */
export async function bugsinkHealthy(port: number, timeoutMs = 800): Promise<boolean> {
    try {
        const res = await fetch(`http://127.0.0.1:${String(port)}/`, {
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
        });
        return res.status >= 200 && res.status < 400;
    } catch {
        return false;
    }
}

export interface BugsinkManagerOptions {
    /** 运行状态目录（pid / 日志 / status.json / supervisor.json）：本仓 `build/bugsink` */
    readonly rootDir: string;
    /** 安装目录（venv / app / db）；缺省 `~/.diy2/monitor/bugsink` */
    readonly installDir?: string;
    readonly port?: number;
    /** 重建 venv 解释器链接时用的 python3（缺省 `DIY_BUGSINK_PYTHON` / PATH 里的 python3） */
    readonly python?: string;
    readonly log?: (line: string) => void;
}

/**
 * Bugsink 的生命周期管理。
 *
 * 与 TracesManager 的对应关系：`start` / `stop` / `status` / 自愈 / `status.json` 一模一样，
 * 多的是 `ensureInstall`（修 venv 悬空解释器软链），少的是下载与端口协商（端口固定 8765）。
 */
export class BugsinkManager {
    private readonly rootDir: string;
    private readonly installDir: string;
    private readonly port: number;
    private readonly pythonOverride: string | undefined;
    private readonly log: (line: string) => void;

    private supervisorLoaded = false;
    private startInFlight: Promise<BugsinkStatus> | null = null;
    private child: ChildProcess | undefined;
    private stopping = false;
    private restarts = 0;
    private lastExit: { at: number; reason: string } | null = null;
    private intent: "running" | "stopped" = "running";
    private restartTimer: NodeJS.Timeout | undefined;
    private stableTimer: NodeJS.Timeout | undefined;

    constructor(options: BugsinkManagerOptions) {
        this.rootDir = options.rootDir;
        this.installDir = options.installDir ?? defaultBugsinkInstallDir();
        this.port = options.port ?? DEFAULT_BUGSINK_PORT;
        this.pythonOverride = options.python;
        this.log = options.log ?? ((line) => console.log(line));
    }

    get venvDir(): string {
        return join(this.installDir, "venv");
    }

    get appDir(): string {
        return join(this.installDir, "app");
    }

    get manageBin(): string {
        return join(this.venvDir, "bin", "bugsink-manage");
    }

    private get logFile(): string {
        return join(this.rootDir, "bugsink.log");
    }

    private get pidFile(): string {
        return join(this.rootDir, "bugsink.pid");
    }

    private get supervisorFile(): string {
        return join(this.rootDir, "supervisor.json");
    }

    private async readPid(): Promise<number | null> {
        try {
            const pid = Number((await readFile(this.pidFile, "utf-8")).trim());
            return Number.isInteger(pid) && pid > 0 ? pid : null;
        } catch {
            return null;
        }
    }

    private async persistStatus(status: BugsinkStatus): Promise<BugsinkStatus> {
        try {
            await mkdir(this.rootDir, { recursive: true });
            await writeFile(join(this.rootDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`, "utf-8");
        } catch {
            /* 状态落盘失败不影响主流程 */
        }
        return status;
    }

    async status(): Promise<BugsinkStatus> {
        if (!this.supervisorLoaded) {
            this.supervisorLoaded = true;
            await this.loadSupervisor();
        }
        const pid = await this.readPid();
        const alive = pid !== null && isPidAlive(pid);
        const up = await bugsinkHealthy(this.port);
        const url = `http://127.0.0.1:${String(this.port)}/`;
        let error: string | null = null;
        if (alive && !up) error = "进程在，但端口不通（可能正在启动 / 卡住）";
        if (!alive && pid !== null && !up) error = "pid 文件还在，但进程已经退出";
        if (!alive && !up && this.lastExit !== null) error = `上次异常退出：${this.lastExit.reason}`;
        return {
            // 健康就算在跑：别的实例（或还没搬走的旧 diy2）拉起的那份也算 —— **认领，不重复起**
            running: up,
            pid: alive ? pid : null,
            port: this.port,
            url,
            installDir: this.installDir,
            venvDir: this.venvDir,
            appDir: this.appDir,
            logFile: this.logFile,
            error,
            supervise: {
                intent: this.intent,
                restarts: this.restarts,
                lastExit: this.lastExit,
                maxAutoRestarts: MAX_AUTO_RESTARTS,
            },
            agent: {
                url,
                curlExample: `curl -s -o /dev/null -w '%{http_code}\\n' ${url}`,
            },
        };
    }

    /**
     * 启动前体检：venv 的解释器还通不通；断了就用本机 python3 把链接修回来。
     *
     * 2026-12-15 实测的事故：venv 是 mise 的 python 建的（`bin/python3` 是指向
     * `~/.local/share/mise/installs/python/latest/bin/python3` 的**绝对软链**），
     * mise 换了版本路径后软链悬空 → spawn `bugsink-manage` 报 ENOENT → 每 5s 崩一次。
     * 修法只补解释器链接（`python3 -m venv` 对既有目录会补 bin/python* 与 pyvenv.cfg，
     * 不动 `lib/python3.x/site-packages`；实测同 minor 版本下 import bugsink 正常）。
     */
    async ensureInstall(): Promise<void> {
        if (!existsSync(this.appDir) || !existsSync(join(this.venvDir, "pyvenv.cfg"))) {
            throw new Error(
                `找不到 Bugsink 安装（${this.installDir}）：` +
                    "按 docs/bugsink.md 的「重建」一节建一次（venv + app + db）",
            );
        }
        if (existsSync(this.manageBin) && (await this.interpreterOk())) return;

        const python = this.pythonOverride ?? process.env["DIY_BUGSINK_PYTHON"] ?? "python3";
        try {
            await execFileAsync(python, ["--version"], { timeout: 10_000 });
        } catch (error) {
            throw new Error(
                `Bugsink 的 venv 解释器断了，且找不到 ${python} 来修` +
                    `（${error instanceof Error ? error.message : String(error)}；可用 DIY_BUGSINK_PYTHON 指定）`,
            );
        }
        // 只删**断掉的** python* 软链（指向的解释器已经不存在）；别的文件一个不碰
        const binDir = join(this.venvDir, "bin");
        for (const name of await readdir(binDir)) {
            if (!/^python(?:\d+(?:\.\d+)?)?$/.test(name)) continue;
            const path = join(binDir, name);
            const info = await lstat(path).catch(() => null);
            if (info?.isSymbolicLink() === true && !existsSync(path)) await unlink(path);
        }
        this.log(`[bugsink] venv 解释器断了 → 用 ${python} 重建链接（保留 site-packages）`);
        try {
            await execFileAsync(python, ["-m", "venv", this.venvDir], { timeout: 120_000 });
        } catch (error) {
            throw new Error(
                `用 ${python} 修 venv 失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }
        if (!existsSync(this.manageBin) || !(await this.interpreterOk())) {
            throw new Error(`venv 修完还是起不来（${this.manageBin}）：按 docs/bugsink.md 的「重建」一节重装`);
        }
        this.log(`[bugsink] venv 已修好：${this.venvDir}`);
    }

    /** `bugsink-manage` 的 shebang 解释器在不在（不存在 = venv 的 python 软链悬空） */
    private async interpreterOk(): Promise<boolean> {
        try {
            const text = await readFile(this.manageBin, "utf-8");
            const interpreter = shebangInterpreter(text);
            return interpreter !== null && existsSync(interpreter);
        } catch {
            return false;
        }
    }

    /**
     * 启动 Bugsink。
     *
     * `explicit`：`true` = 人点了「启动」（清掉人工按停意图并清 restarts）；
     * `false` = dev 自动拉起（上次人工停过就不违背）。
     */
    async start(options: { readonly explicit?: boolean } = {}): Promise<BugsinkStatus> {
        if (options.explicit === true) {
            this.intent = "running";
            this.restarts = 0;
            await this.persistSupervisor();
        } else if (this.intent === "stopped") {
            this.log("[bugsink] 上次是人工停止的，这次自动拉起跳过（需要时 `./sha.sh bugsink start`）");
            return this.persistStatus(await this.status());
        }
        if (this.startInFlight !== null) return this.startInFlight;
        this.startInFlight = this.startInner();
        try {
            return await this.startInFlight;
        } finally {
            this.startInFlight = null;
        }
    }

    private async startInner(): Promise<BugsinkStatus> {
        const current = await this.status();
        if (current.running) return this.persistStatus(current);

        await this.ensureInstall();
        await mkdir(this.rootDir, { recursive: true });

        const out = openSync(this.logFile, "a");
        let child: ChildProcess | undefined;
        try {
            child = spawn(
                this.manageBin,
                ["runserver", `127.0.0.1:${String(this.port)}`, "--noreload"],
                {
                    cwd: this.appDir,
                    env: { ...process.env, DJANGO_SETTINGS_MODULE: "bugsink_conf" },
                    detached: true,
                    stdio: ["ignore", out, out],
                },
            );
            child.unref();
        } finally {
            closeSync(out);
        }
        if (child === undefined || child.pid === undefined) throw new Error("Bugsink 没有拿到 pid");

        // spawn 的 ENOENT 是异步的（发在 child 的 'error' 上）：等一拍再认领。
        // ⚠️ 这个定时器**不能 unref**：子进程已 unref，它是此刻唯一的事件源 ——
        // unref 掉会让 node 当场判定「没有待办」退出（顶 await 悬空，实测过）。
        await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 100);
            child?.once("error", () => {
                clearTimeout(t);
                resolve();
            });
        });
        if (child.exitCode !== null) throw new Error(`Bugsink 启动即退出（exit ${String(child.exitCode)}）`);

        await writeFile(this.pidFile, String(child.pid), "utf-8");
        this.child = child;
        child.on("exit", (code, signal) => this.onChildExit(code, signal));
        child.on("error", (error) => {
            this.lastExit = { at: Date.now(), reason: `启动失败: ${error.message}` };
        });

        const deadline = Date.now() + DEFAULT_START_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (await bugsinkHealthy(this.port, 500)) {
                this.markStableLater();
                return this.persistStatus(await this.status());
            }
            await sleep(250);
        }
        try {
            process.kill(child.pid, "SIGTERM");
        } catch {
            /* 已退出 */
        }
        await rm(this.pidFile, { force: true });
        throw new Error(`Bugsink 30s 内没起来；日志：${this.logFile}`);
    }

    private async persistSupervisor(): Promise<void> {
        try {
            await mkdir(this.rootDir, { recursive: true });
            const state = {
                intent: this.intent,
                restarts: this.restarts,
                lastExit: this.lastExit,
                updatedAt: new Date().toISOString(),
            };
            await writeFile(this.supervisorFile, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
        } catch {
            /* 意图落盘失败不影响主流程 */
        }
    }

    private async loadSupervisor(): Promise<void> {
        try {
            const raw = JSON.parse(await readFile(this.supervisorFile, "utf-8")) as {
                intent?: string;
                restarts?: number;
                lastExit?: { at: number; reason: string } | null;
            };
            if (raw.intent === "stopped" || raw.intent === "running") this.intent = raw.intent;
            if (typeof raw.restarts === "number") this.restarts = raw.restarts;
            this.lastExit = raw.lastExit ?? null;
        } catch {
            /* 没有 / 坏了：用缺省 */
        }
    }

    private markStableLater(): void {
        if (this.stableTimer !== undefined) clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => {
            this.restarts = 0;
            this.stableTimer = undefined;
            void this.persistSupervisor();
        }, STABLE_AFTER_MS);
        this.stableTimer.unref?.();
    }

    private onChildExit(code: number | null, signal: NodeJS.Signals | null): void {
        this.child = undefined;
        if (this.stopping) return;
        if (this.intent === "stopped") {
            this.log("[bugsink] Bugsink 已退出（人工按停，不重启）");
            return;
        }
        const reason = signal !== null ? `signal=${signal}` : `exit=${String(code)}`;
        this.lastExit = { at: Date.now(), reason };
        if (this.restartTimer !== undefined) return;
        if (this.restarts >= MAX_AUTO_RESTARTS) {
            this.log(
                `[bugsink] Bugsink 连续失败 ${String(this.restarts)} 次（最后：${reason}），` +
                    "已停止自动重启；`./sha.sh bugsink start` 可手动重试",
            );
            void this.persistSupervisor();
            return;
        }
        this.restarts += 1;
        const delay = bugsinkRestartDelayMs(this.restarts);
        this.log(
            `[bugsink] Bugsink 意外退出（${reason}），${String(Math.round(delay / 1000))}s 后第 ` +
                `${String(this.restarts)} 次自动重启`,
        );
        void this.persistSupervisor();
        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            // 用**非** explicit 的 start：explicit 会清 restarts（那是用户点启动的语义）
            this.start()
                .then(() => this.log("[bugsink] 已自动拉起"))
                .catch((error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error);
                    this.lastExit = { at: Date.now(), reason: `启动失败: ${message}` };
                    this.onChildExit(null, null);
                });
        }, delay);
        this.restartTimer.unref?.();
    }

    async stop(): Promise<BugsinkStatus> {
        // 先落「人工按停」再动进程（顺序反了会让 SIGTERM 触发的 exit 先跑自愈）
        this.intent = "stopped";
        this.stopping = true;
        if (this.restartTimer !== undefined) {
            clearTimeout(this.restartTimer);
            this.restartTimer = undefined;
        }
        if (this.stableTimer !== undefined) {
            clearTimeout(this.stableTimer);
            this.stableTimer = undefined;
        }
        await this.persistSupervisor();
        const pid = await this.readPid();
        if (pid === null || !isPidAlive(pid)) {
            await rm(this.pidFile, { force: true });
            this.stopping = false;
            return this.persistStatus(await this.status());
        }
        // detached 起的：整组收（runserver 可能带子进程）
        try {
            process.kill(-pid, "SIGTERM");
        } catch {
            try {
                process.kill(pid, "SIGTERM");
            } catch {
                /* 已退出 */
            }
        }
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            if (!isPidAlive(pid)) break;
            await sleep(200);
        }
        if (isPidAlive(pid)) {
            try {
                process.kill(pid, "SIGKILL");
            } catch {
                /* 已退出 */
            }
        }
        await rm(this.pidFile, { force: true });
        this.stopping = false;
        this.log(`[bugsink] 已停止 Bugsink（pid ${String(pid)}，不会自动拉起）`);
        return this.persistStatus(await this.status());
    }
}
